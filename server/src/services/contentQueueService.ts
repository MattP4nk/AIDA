/**
 * ContentQueueService — Reliable content generation pipeline.
 *
 * Replaces all fire-and-forget `provisionServerContent()` calls with a
 * persistent, event-driven queue that:
 *   - Persists jobs to DB (survives restarts)
 *   - Processes sequentially (one job at a time, respects AI concurrency)
 *   - Retries with exponential backoff (up to 3 attempts)
 *   - Deduplicates by serverId (upgrades priority if more urgent)
 *   - Notifies players via Socket.IO when content is ready
 *   - Supports `ensureReady()` for blocking connect flow with timeout
 */

import "reflect-metadata";
import { injectable, inject } from "tsyringe";
import type { PrismaClient } from "@prisma/client";
import type { Logger } from "pino";
import type { GameIO } from "../sockets/types";
import { PRISMA_CLIENT, LOGGER, SOCKET_IO } from "../di/tokens";
import type { ServerContentService } from "./serverContentService";
import { hasSeededContent, SEEDED_CONTENT_FILES } from "./serverContentService";
import { withAiPriority } from "../utils/aiPriority";

// ═══════════════════════════════════════════════════════════════════
// Types
// ═══════════════════════════════════════════════════════════════════

export enum ContentJobPriority {
  URGENT = 1,  // Player actively connecting — needs content NOW
  NORMAL = 5,  // Pre-warm from scan, server creation, draft approval
  LOW    = 10, // Background enrichment, startup batch
}

interface ContentJobOptions {
  skipAI?: boolean;
  force?: boolean;
}

interface QueuedJob {
  id: string;
  serverId: string;
  priority: number;
  status: "pending" | "processing" | "completed" | "failed";
  attempts: number;
  maxAttempts: number;
  options: ContentJobOptions;
  requestedBy: string | null;
  createdAt: Date;
  /** Resolve functions for callers awaiting this job via ensureReady(). */
  waiters: Array<{ resolve: (ready: boolean) => void; timer: NodeJS.Timeout }>;
}

// ═══════════════════════════════════════════════════════════════════
// Service
// ═══════════════════════════════════════════════════════════════════

@injectable()
export class ContentQueueService {
  // In-memory state
  private queue: QueuedJob[] = [];
  private processing: QueuedJob | null = null;
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private completedCount = 0;
  private failedCount = 0;
  /** The enqueue in progress per server — enqueue() runs them one at a time. */
  private enqueuing = new Map<string, Promise<string | null>>();
  /** GEN3: enqueue calls that needed no job (the server was finished). */
  private skippedFinished = 0;

  // Configuration
  private readonly POLL_INTERVAL_MS = 10_000;       // 10s between polls (was 5s)
  private readonly MAX_ATTEMPTS = 3;
  private readonly URGENT_TIMEOUT_MS = 30_000;
  private readonly BACKOFF_BASE_MS = 10_000;
  private readonly CLEANUP_AGE_MS = 24 * 60 * 60 * 1000; // 24h
  private readonly COOLDOWN_MS = 15_000;             // 15s cooldown between jobs to avoid flooding AI
  private lastJobCompletedAt = 0;
  private lastCleanupAt = 0;

  // Late-bound to avoid circular DI
  private serverContentService: ServerContentService | null = null;

  constructor(
    @inject(PRISMA_CLIENT) private prisma: PrismaClient,
    @inject(LOGGER) private logger: Logger,
    @inject(SOCKET_IO) private io: GameIO,
  ) {}

  /** Late-bind ServerContentService (called from index.ts after DI setup). */
  setServerContentService(svc: ServerContentService): void {
    this.serverContentService = svc;
  }

  // ═══════════════════════════════════════════════════════════════════
  // Lifecycle
  // ═══════════════════════════════════════════════════════════════════

  async start(): Promise<void> {
    if (this.pollTimer) return;

    // Rehydrate pending/processing jobs from DB
    const pendingJobs = await this.prisma.contentJob.findMany({
      where: { status: { in: ["pending", "processing"] } },
      orderBy: [{ priority: "asc" }, { createdAt: "asc" }],
    });

    for (const dbJob of pendingJobs) {
      // Reset crashed "processing" jobs back to pending
      if (dbJob.status === "processing") {
        await this.prisma.contentJob.update({
          where: { id: dbJob.id },
          data: { status: "pending" },
        });
      }

      this.queue.push({
        id: dbJob.id,
        serverId: dbJob.serverId,
        priority: dbJob.priority,
        status: "pending",
        attempts: dbJob.attempts,
        maxAttempts: dbJob.maxAttempts,
        options: (dbJob.options as ContentJobOptions) || {},
        requestedBy: dbJob.requestedBy,
        createdAt: dbJob.createdAt,
        waiters: [],
      });
    }

    if (pendingJobs.length > 0) {
      this.logger.info({ rehydrated: pendingJobs.length }, "Content queue: rehydrated jobs from DB");
    }

    // Start polling
    this.pollTimer = setInterval(() => {
      this.tick().catch(err =>
        this.logger.error({ err }, "Content queue: tick failed"),
      );
    }, this.POLL_INTERVAL_MS);
    (this.pollTimer as NodeJS.Timeout & { unref?: () => void }).unref?.();

    this.logger.info("Content queue started");
  }

  async stop(): Promise<void> {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }

    // Re-mark in-progress job as pending for next boot
    if (this.processing) {
      await this.prisma.contentJob.update({
        where: { id: this.processing.id },
        data: { status: "pending" },
      }).catch(() => {});
    }

    // Resolve all waiters with false (shutting down)
    for (const job of this.queue) {
      this.resolveWaiters(job, false);
    }

    this.queue = [];
    this.processing = null;
    this.logger.info("Content queue stopped");
  }

  // ═══════════════════════════════════════════════════════════════════
  // Enqueue
  // ═══════════════════════════════════════════════════════════════════

  /**
   * Enqueue a server for content generation.
   * Deduplicates: if a job for this serverId is already pending/processing,
   * upgrades priority if the new one is more urgent.
   *
   * GEN3: returns null — and creates no job — when the server has nothing
   * left to generate: its static content is in and its AI enrichment is done
   * (or not wanted). Every scan and every player's first visit used to queue
   * a job here, and each no-op job still started the 15s cooldown that holds
   * back the next real one.
   *
   * Serialized per server. The duplicate check below is in memory, but awaits
   * (the finished check, the DB insert) sit between it and the push, so
   * players connecting to one server at the same moment all passed it and
   * each created a job (found 2026-12-23 by the GEN3 harness: 2 jobs for 5
   * concurrent connects).
   */
  async enqueue(
    serverId: string,
    priority: ContentJobPriority | number = ContentJobPriority.NORMAL,
    options: ContentJobOptions = {},
    requestedBy?: string,
  ): Promise<string | null> {
    const previous = this.enqueuing.get(serverId) ?? Promise.resolve(null);
    const mine = previous
      .catch(() => null) // a failed earlier enqueue must not fail this one
      .then(() => this.enqueueNow(serverId, priority, options, requestedBy));
    this.enqueuing.set(serverId, mine);
    try {
      return await mine;
    } finally {
      if (this.enqueuing.get(serverId) === mine) this.enqueuing.delete(serverId);
    }
  }

  private async enqueueNow(
    serverId: string,
    priority: ContentJobPriority | number,
    options: ContentJobOptions,
    requestedBy?: string,
  ): Promise<string | null> {
    // Deduplication
    const existing = this.queue.find(
      j => j.serverId === serverId && (j.status === "pending" || j.status === "processing"),
    );

    if (existing) {
      if (priority < existing.priority) {
        existing.priority = priority;
        await this.prisma.contentJob.update({
          where: { id: existing.id },
          data: { priority },
        });
        this.logger.debug({ jobId: existing.id, serverId, newPriority: priority }, "Content queue: upgraded priority");
      }
      return existing.id;
    }

    if (!options.force && (await this.isFinished(serverId, options))) {
      this.skippedFinished++;
      return null;
    }

    const dbJob = await this.prisma.contentJob.create({
      data: {
        serverId,
        priority,
        status: "pending",
        options: options as any,
        requestedBy: requestedBy ?? null,
        maxAttempts: this.MAX_ATTEMPTS,
      },
    });

    this.queue.push({
      id: dbJob.id,
      serverId,
      priority,
      status: "pending",
      attempts: 0,
      maxAttempts: this.MAX_ATTEMPTS,
      options,
      requestedBy: requestedBy ?? null,
      createdAt: dbJob.createdAt,
      waiters: [],
    });

    this.logger.debug({ jobId: dbJob.id, serverId, priority, queueLength: this.queue.length }, "Content queue: enqueued");
    return dbJob.id;
  }

  /**
   * Batch-enqueue all unpopulated servers (startup).
   * Replaces ServerContentService.provisionAllUnpopulatedServers().
   */
  async enqueueAllUnpopulated(): Promise<number> {
    const servers = await this.prisma.gameServer.findMany({
      where: { isPlayerHome: false, type: { notIn: ["player_home"] } },
      select: { id: true, staticContentAt: true },
    });

    const fileCounts = await this.prisma.fileSystemNode.groupBy({
      by: ["serverId"],
      where: { type: "file" },
      _count: { _all: true },
    });
    const fileCountMap = new Map(fileCounts.map(fc => [fc.serverId, fc._count._all]));

    let enqueued = 0;
    for (const server of servers) {
      const fileCount = fileCountMap.get(server.id) ?? 0;
      // GEN3: everything not yet provisioned — recorded, or seeded with a
      // full file set. This was `<= 8 files`, while readiness was `> 12`: a
      // server with 9-12 files was skipped here and re-queued on every visit.
      if (server.staticContentAt === null && fileCount <= SEEDED_CONTENT_FILES) {
        await this.enqueue(server.id, ContentJobPriority.LOW, { skipAI: true });
        enqueued++;
      }
    }

    if (enqueued > 0) {
      this.logger.info({ enqueued, total: servers.length }, "Content queue: batch enqueued unpopulated servers");
    }

    return enqueued;
  }

  // ═══════════════════════════════════════════════════════════════════
  // Connect Flow
  // ═══════════════════════════════════════════════════════════════════

  /**
   * Ensure server content is ready. Returns immediately if content exists.
   * Otherwise enqueues as urgent and waits up to 30s for completion.
   */
  async ensureReady(serverId: string, userId: string): Promise<boolean> {
    // Fast path
    const ready = await this.checkReady(serverId);
    if (ready) {
      // GEN3b: a revisit is what keeps a server's content moving. Ask for a
      // refresh WITHOUT waiting on it: enqueue creates no job unless this
      // server's AI content is older than CONTENT_REFRESH_HOURS, and a LOW
      // job runs at background priority. Only first visits and scans used to
      // enqueue anything, so a server's regulars would never see it change.
      this.enqueue(serverId, ContentJobPriority.LOW, {}, undefined).catch((err) =>
        this.logger.warn({ err, serverId }, "Content queue: refresh check failed"),
      );
      return true;
    }

    const jobId = await this.enqueue(serverId, ContentJobPriority.URGENT, {}, userId);
    if (jobId === null) return true; // finished since the fast path looked
    const job = this.queue.find(j => j.id === jobId);
    if (!job) return false;
    if (job.status === "completed") return true;

    // Wait for completion with timeout
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        const idx = job.waiters.findIndex(w => w.resolve === resolve);
        if (idx >= 0) job.waiters.splice(idx, 1);
        this.logger.warn({ serverId, jobId, timeoutMs: this.URGENT_TIMEOUT_MS }, "Content queue: ensureReady timed out");
        resolve(false);
      }, this.URGENT_TIMEOUT_MS);

      job.waiters.push({ resolve, timer });

      // Trigger immediate tick if idle
      if (!this.processing) {
        this.tick().catch(err =>
          this.logger.error({ err }, "Content queue: immediate tick failed"),
        );
      }
    });
  }

  /**
   * GEN3: nothing for a job to do — the static tier is in and either AI is
   * not wanted or enrichment is done (persisted) or already attempted in this
   * process. A server that does not exist is finished too: its job would only
   * log "not found".
   */
  private async isFinished(serverId: string, options: ContentJobOptions): Promise<boolean> {
    const server = await this.prisma.gameServer.findUnique({
      where: { id: serverId },
      select: { id: true, aiEnrichedAt: true },
    });
    if (!server) return true;
    if (!(await this.checkReady(serverId))) return false;
    if (options.skipAI) return true;
    return this.serverContentService
      ? !this.serverContentService.wantsEnrichment(server)
      : server.aiEnrichedAt !== null;
  }

  /**
   * Has the server's static content been applied? GEN3: recorded in
   * `staticContentAt`, or (before the record existed) a seeded full file set.
   * It was "more than 12 files", which 35 of 45 servers never reach.
   */
  async checkReady(serverId: string): Promise<boolean> {
    const server = await this.prisma.gameServer.findUnique({
      where: { id: serverId },
      select: { staticContentAt: true },
    });
    if (!server) return false;
    return server.staticContentAt !== null || hasSeededContent(this.prisma, serverId);
  }

  // ═══════════════════════════════════════════════════════════════════
  // Status
  // ═══════════════════════════════════════════════════════════════════

  getStatus(): { queueLength: number; processing: string | null; completed: number; failed: number; skippedFinished: number } {
    return {
      queueLength: this.queue.filter(j => j.status === "pending").length,
      processing: this.processing?.serverId ?? null,
      completed: this.completedCount,
      failed: this.failedCount,
      skippedFinished: this.skippedFinished,
    };
  }

  // ═══════════════════════════════════════════════════════════════════
  // Processing Loop
  // ═══════════════════════════════════════════════════════════════════

  private async tick(): Promise<void> {
    if (this.processing) return;

    // Cooldown between jobs to avoid flooding AI (skip for URGENT)
    const now = Date.now();
    const timeSinceLastJob = now - this.lastJobCompletedAt;

    // Periodic cleanup of old completed/failed jobs (throttled to once per hour)
    if (now - this.lastCleanupAt > 3_600_000) {
      await this.cleanup();
      this.lastCleanupAt = now;
    }

    // Pick highest-priority pending job (FIFO within same priority)
    const nextJob = this.queue
      .filter(j => j.status === "pending" && j.createdAt.getTime() <= now)
      .sort((a, b) => a.priority - b.priority || a.createdAt.getTime() - b.createdAt.getTime())[0];

    if (!nextJob) return;

    // Enforce cooldown for non-urgent jobs
    if (nextJob.priority > 1 && timeSinceLastJob < this.COOLDOWN_MS) return;

    this.processing = nextJob;
    nextJob.status = "processing";
    nextJob.attempts++;

    await this.prisma.contentJob.update({
      where: { id: nextJob.id },
      data: { status: "processing", attempts: nextJob.attempts },
    });

    this.logger.info(
      { jobId: nextJob.id, serverId: nextJob.serverId, priority: nextJob.priority, attempt: nextJob.attempts },
      "Content queue: processing",
    );

    try {
      if (!this.serverContentService) {
        throw new Error("ServerContentService not available");
      }

      // GEN2: a player connecting (URGENT) gets interactive AI; pre-warm
      // from scans, new servers and the boot batch is background. Tier 2
      // runs fire-and-forget inside this call and inherits the class. Set
      // explicitly: a tick started from ensureReady would otherwise inherit
      // its CALLER's class whatever job it picked.
      const service = this.serverContentService;
      await withAiPriority(nextJob.priority <= ContentJobPriority.URGENT ? "interactive" : "background", () =>
        service.provisionServerContent(nextJob.serverId, {
          ...(nextJob.options.force !== undefined ? { force: nextJob.options.force } : {}),
          ...(nextJob.options.skipAI !== undefined ? { skipAI: nextJob.options.skipAI } : {}),
        }),
      );

      // Success
      nextJob.status = "completed";
      this.completedCount++;

      await this.prisma.contentJob.update({
        where: { id: nextJob.id },
        data: { status: "completed", completedAt: new Date(), error: null },
      });

      this.logger.info({ jobId: nextJob.id, serverId: nextJob.serverId }, "Content queue: completed");
      this.lastJobCompletedAt = Date.now();
      this.resolveWaiters(nextJob, true);

      // Notify requesting player
      if (nextJob.requestedBy) {
        this.io.to(`user:${nextJob.requestedBy}`).emit("command:result", {
          success: true,
          output: "[System] Server filesystem loaded.",
          timestamp: new Date(),
        });
      }

      this.removeFromQueue(nextJob.id);

    } catch (err) {
      const errorMsg = err instanceof Error ? err.message : String(err);

      if (nextJob.attempts >= nextJob.maxAttempts) {
        // Exhausted retries
        nextJob.status = "failed";
        this.failedCount++;

        await this.prisma.contentJob.update({
          where: { id: nextJob.id },
          data: { status: "failed", error: errorMsg },
        });

        this.logger.error(
          { jobId: nextJob.id, serverId: nextJob.serverId, attempts: nextJob.attempts, err },
          "Content queue: job failed permanently",
        );

        this.lastJobCompletedAt = Date.now();
        this.resolveWaiters(nextJob, false);
        this.removeFromQueue(nextJob.id);

      } else {
        // Re-queue with backoff
        nextJob.status = "pending";
        const backoffMs = this.BACKOFF_BASE_MS * Math.pow(2, nextJob.attempts - 1);

        // Push createdAt forward for backoff delay
        nextJob.createdAt = new Date(Date.now() + backoffMs);

        await this.prisma.contentJob.update({
          where: { id: nextJob.id },
          data: { status: "pending", error: errorMsg },
        });

        this.logger.warn(
          { jobId: nextJob.id, serverId: nextJob.serverId, attempt: nextJob.attempts, nextRetryMs: backoffMs },
          "Content queue: will retry",
        );
      }
    } finally {
      this.processing = null;
    }
  }

  // ═══════════════════════════════════════════════════════════════════
  // Helpers
  // ═══════════════════════════════════════════════════════════════════

  private resolveWaiters(job: QueuedJob, ready: boolean): void {
    for (const waiter of job.waiters) {
      clearTimeout(waiter.timer);
      waiter.resolve(ready);
    }
    job.waiters = [];
  }

  private removeFromQueue(jobId: string): void {
    const idx = this.queue.findIndex(j => j.id === jobId);
    if (idx >= 0) this.queue.splice(idx, 1);
  }

  /** Delete completed/failed jobs older than 24 hours. */
  private async cleanup(): Promise<void> {
    const cutoff = new Date(Date.now() - this.CLEANUP_AGE_MS);
    await this.prisma.contentJob.deleteMany({
      where: {
        status: { in: ["completed", "failed"] },
        updatedAt: { lt: cutoff },
      },
    }).catch(() => {}); // Best-effort
  }
}
