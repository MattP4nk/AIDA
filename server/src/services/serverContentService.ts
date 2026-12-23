/**
 * ServerContentService
 *
 * Provisions AI-generated filesystem content for game servers and plants
 * mission-specific infrastructure (target servers, objective files/directories).
 *
 * Two main responsibilities:
 *
 * 1. **Server Provisioning** — When a game server is created, populate it with
 *    thematic directories and files that match the server's type and owning
 *    faction.  The faction leader AI persona (or the Game Master for unowned
 *    servers) writes the content so every server feels alive and unique.
 *
 * 2. **Mission Infrastructure** — When a mission is generated, ensure the
 *    objectives that reference servers/files have real targets.  This means:
 *    - Selecting or creating a target server for the mission
 *    - Planting files, directories, and data the player needs to interact with
 *    - Backfilling objective metadata (serverId, fileId) with real DB IDs
 *
 * Design principles:
 *   - Fire-and-forget from callers (errors are logged, never bubble)
 *   - Idempotent: safe to call multiple times for the same server
 *   - AI is optional: falls back to static templates when AI is unavailable
 */

import { backfillWorldReferences } from "./referenceValidationService";
import {
  CONTENT_CONTEXT_EXCERPT_CHARS,
  CONTENT_CONTEXT_MAX_FILES,
  CONTENT_ENRICHMENT_RETRY_MINUTES,
  CONTENT_MAX_AI_FILES_PER_SERVER,
  CONTENT_REFRESH_HOURS,
  MAX_CONTENT_ENCRYPTION_LEVEL,
  WORLD_GROWTH_NAMED_TARGETS_PER_HOUR,
} from "../config/gameBalance";
import { sanitizeForPrompt } from "../utils/aiPromptSanitizer";
import { withAiPriority } from "../utils/aiPriority";
import { withAiKind } from "../utils/generationBudget";
import { injectable, inject } from "tsyringe";
import { PrismaClient } from "@prisma/client";
import type { Logger } from "pino";
import { AI_SERVICE, FILE_SERVICE, LOGGER, SOCKET_IO, WORLD_GROWTH_SERVICE } from "../di/tokens";
import type { WorldGrowthService } from "./worldGrowthService";
import type { AIService } from "./aiService";
import { validateOrRetry, validateContentPlan } from "../utils/aiOutputValidator";

import type FileService from "./fileService";
import type { GameIO } from "../sockets/types";
import {
  type PlannedFile,
  type ServerContentPlan,
  type NetworkContext,
  getEmployeeRoster,
  generateFactionSecrets,
  STATIC_CONTENT,
  DEFAULT_CONTENT,
  generateRoleContent,
  generateEncodedFiles,
} from "./serverContentTemplates";
import {
  LORE_SYSTEM_PROMPT,
  AMBIENT_SYSTEM_PROMPT,
  MISSION_FILES_SYSTEM_PROMPT,
  resolveFactionKey,
  buildLorePrompt,
  buildAmbientPrompt,
  buildMissionFilesPrompt,
} from "./serverContentPrompts";
import { permanentServerWhere } from "../utils/permanentServers";
import { sanitizeObjectiveFileName } from "./missionDesign";
import { encodedTransmission } from "../utils/decodeTransmission";

/**
 * Encryption of a mission target for a difficulty (1-10): the 0-5 band the
 * seeded world uses (P0-4). Used to CREATE a target and to FIND one to reuse —
 * the two drifted apart once already.
 */
function missionTargetEncryption(difficulty: number): number {
  return Math.max(0, Math.min(MAX_CONTENT_ENCRYPTION_LEVEL, Math.round(difficulty / 2)));
}

/**
 * SEED1a: a created mission target's role — what kind of machine holds what
 * the mission is after. Content is keyed by role, so this decides its files.
 */
export function missionTargetRole(missionType: string): string {
  if (missionType === "steal") return "database";
  if (missionType === "social") return "email";
  return Math.random() < 0.5 ? "workstation" : "database";
}

/** SEED1a: objectives that are about one specific file on the target. */
const FILE_BOUND_OBJECTIVES = new Set(["steal", "delete_file", "download_file", "exfiltrate_data"]);
const OBJECTIVE_FILE_NAMES = ["ledger_export.db", "personnel_extract.csv", "contract_archive.zip", "board_minutes.enc.txt", "audit_trail.log", "client_list.dat"];

/** The planted path IS the requested file name (or its uniquePath variant). */
function isPlantedAs(path: string, name: string): boolean {
  const base = path.slice(path.lastIndexOf("/") + 1);
  if (base === name) return true;
  const dot = name.lastIndexOf(".");
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
  return base.startsWith(`${stem}-`) && base.endsWith(ext) && base.length === stem.length + 5 + ext.length;
}

function pickRandom<T>(items: readonly T[]): T {
  return items[Math.floor(Math.random() * items.length)]!;
}

/** `dir/name.ext` -> `dir/name-<4 chars>.ext`: a free name beside a taken one. */
function uniquePath(path: string): string {
  const slash = path.lastIndexOf("/");
  const dir = path.slice(0, slash + 1);
  const name = path.slice(slash + 1);
  const dot = name.lastIndexOf(".");
  const tag = Math.random().toString(36).slice(2, 6);
  return dot > 0 ? `${dir}${name.slice(0, dot)}-${tag}${name.slice(dot)}` : `${dir}${name}-${tag}`;
}

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Represents a provisioned target for a mission objective. */
interface ProvisionedObjective {
  /** The index of the objective in the mission's objectives array. */
  index: number;
  /** Patched metadata to merge into the objective. */
  metadata: Record<string, unknown>;
}

/** Result of provisioning mission infrastructure. */
export interface MissionProvisionResult {
  /** The server ID that the mission targets. */
  targetServerId: string;
  /** Per-objective metadata patches. */
  objectives: ProvisionedObjective[];
  /** Files that were planted for this mission. */
  plantedFiles: string[];
  /** Their node ids — what `discardProvision` removes if the mission is never saved. */
  plantedFileIds: string[];
  /** SEED1a: the target server was BUILT for this mission (not reused). */
  createdTargetServer: boolean;
}

/**
 * SEED1a: what each world-bound objective must have bound before it can be
 * won — the ids its completion hook compares against. An objective type not
 * listed here can be won without a binding (hack any server, explore N).
 */
export const OBJECTIVE_WORLD_BINDING: Readonly<Record<string, readonly string[]>> = {
  hack_target: ["serverId"],
  gain_access: ["serverId"],
  upload_file: ["serverId"],
  connect_server: ["serverId"],
  trace_connection: ["serverId"],
  steal: ["fileId"],
  delete_file: ["fileId"],
  download_file: ["fileId"],
  exfiltrate_data: ["serverId", "fileId"],
  infiltrate_network: ["networkId"],
  discover_server_type: ["serverType"],
  decode_content: ["decodedHash"],
};

/** SEED1a: every binding the objective needs is a real value (not a "{placeholder}"). */
export function objectiveIsBound(type: string, metadata: Record<string, unknown> | undefined): boolean {
  const keys = OBJECTIVE_WORLD_BINDING[type];
  if (!keys) return true;
  return keys.every((k) => {
    const v = metadata?.[k];
    return typeof v === "string" && v.length > 0 && !v.startsWith("{");
  });
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

/** A file planted for a mission, and (decode targets) what decodes it. */
export interface PlantedMissionFile {
  path: string;
  nodeId: string;
  purpose: string;
  decode?: { encoding: string; plaintextHash: string };
}


/**
 * Objective types for which `provisionMissionInfrastructure` creates a target
 * server / plants files / patches metadata.
 *
 * This is the GATE. The `switch (obj.type)` inside that method is the WORK.
 * They must list the same types — they previously did not, and three types with
 * working `case` arms were unreachable because the gate excluded them.
 *
 * Exported so a check can assert the pairing rather than trusting a comment.
 */
export const PROVISIONED_OBJECTIVE_TYPES: ReadonlySet<string> = new Set([
  // need a target server to exist, even though they bind no id
  "hack",
  "hack_stealth",
  "hack_method",
  "explore",
  // bind metadata.serverId
  "hack_target",
  "gain_access",
  "upload_file",
  "connect_server",
  "discover_server_type",
  "steal_count",
  // bind metadata.fileId
  "steal",
  "delete_file",
  // GEN3 (2026-12-23): its templates bound fileId to the literal
  // "{targetFileId}" — nothing substituted it, so no download ever matched.
  "download_file",
  // GEN3: binds the planted transmission's encoding and plaintext hash.
  "decode_content",
  // previously MISSING from the gate despite having switch arms
  "infiltrate_network",
  "trace_connection",
  "exfiltrate_data",
]);

/**
 * GEN3: content that predates the `staticContentAt` record — the seed writes
 * full file sets directly. Past this many files a server is not re-provisioned.
 * Exported for the content queue, so both agree on what "provisioned" means.
 */
export const SEEDED_CONTENT_FILES = 12;
export async function hasSeededContent(prisma: PrismaClient, serverId: string): Promise<boolean> {
  const files = await prisma.fileSystemNode.count({ where: { serverId, type: "file" } });
  return files > SEEDED_CONTENT_FILES;
}

@injectable()
export class ServerContentService {
  private prisma: PrismaClient;

  constructor(
    @inject("PrismaClient") prisma: PrismaClient,
    @inject(LOGGER) private logger: Logger,
    @inject(AI_SERVICE) private aiService?: AIService,
  ) {
    this.prisma = prisma;
  }

  // ========================================================================
  // Public API
  // ========================================================================

  /**
   * When this process last ATTEMPTED each server's AI enrichment (in flight,
   * done, or handed to the retry queue). Not the record of what is done —
   * that is `GameServer.aiEnrichedAt`, which survives a restart; this only
   * stops a second attempt while one is running, and spaces out attempts
   * that produced nothing (CONTENT_ENRICHMENT_RETRY_MINUTES).
   */
  private enrichmentAttempts = new Map<string, number>();

  /**
   * Does this server want AI content now? GEN3: never enriched, or (GEN3b)
   * enriched longer ago than CONTENT_REFRESH_HOURS — the world keeps writing.
   * And no attempt in this process within the retry window. The content queue
   * asks before enqueueing, so a server with nothing to do costs no job.
   */
  public wantsEnrichment(server: { id: string; aiEnrichedAt: Date | null }, now = Date.now()): boolean {
    const attempted = this.enrichmentAttempts.get(server.id);
    if (attempted !== undefined && now - attempted < CONTENT_ENRICHMENT_RETRY_MINUTES * 60_000) return false;
    return server.aiEnrichedAt === null || now - server.aiEnrichedAt.getTime() >= CONTENT_REFRESH_HOURS * 3_600_000;
  }

  /** GEN3: record that Tier 1 (static) content is on this server. */
  private async markStatic(serverId: string): Promise<void> {
    await this.prisma.gameServer.update({ where: { id: serverId }, data: { staticContentAt: new Date() } });
  }

  /**
   * GEN3b: keep at most CONTENT_MAX_AI_FILES_PER_SERVER generated files in
   * place; the oldest move to /var/archive on the same server, like rotated
   * logs. Nothing is deleted — maintainer decision 2026-12-23: a file a
   * player found, or a mission or post points at, must stay reachable. Static
   * and seeded files, protected files and anything not generated are never
   * touched; files already archived do not count against the cap.
   */
  private async archiveOldGeneratedFiles(serverId: string): Promise<number> {
    const archive = await this.findArchiveDir(serverId);
    const generated = await this.prisma.fileSystemNode.findMany({
      where: {
        serverId, type: "file", aiGeneratedAt: { not: null }, isProtected: false,
        ...(archive ? { NOT: { parentId: archive.id } } : {}),
      },
      orderBy: [{ aiGeneratedAt: "desc" }, { id: "desc" }],
      select: { id: true, name: true, parentId: true, metadata: true },
    });
    const old = generated.slice(CONTENT_MAX_AI_FILES_PER_SERVER);
    if (old.length === 0) return 0;
    const archiveId = archive?.id ?? (await this.ensureArchiveDir(serverId));
    if (!archiveId) return 0;

    // Paths, to name each archived file after where it lived.
    const nodes = await this.prisma.fileSystemNode.findMany({
      where: { serverId, type: "directory" },
      select: { id: true, name: true, parentId: true },
    });
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const dirPath = (id: string | null): string => {
      const parts: string[] = [];
      for (let cur = id ? byId.get(id) : undefined; cur && cur.parentId; cur = cur.parentId ? byId.get(cur.parentId) : undefined) {
        parts.unshift(cur.name);
      }
      return "/" + parts.join("/");
    };

    let moved = 0;
    const archivedAt = new Date().toISOString();
    for (const file of old) {
      const from = `${dirPath(file.parentId).replace(/\/$/, "")}/${file.name}`;
      // "/data/logs/ops.log" -> "data_logs_ops.log": the name says where it was.
      const base = from.slice(1).replace(/\//g, "_");
      const meta = file.metadata && typeof file.metadata === "object" && !Array.isArray(file.metadata) ? file.metadata : {};
      for (let n = 0; n < 50; n++) {
        const name = n === 0 ? base : `${base}.${n}`;
        try {
          await this.prisma.fileSystemNode.update({
            where: { id: file.id },
            data: { parentId: archiveId, name, metadata: { ...meta, archivedFrom: from, archivedAt } },
          });
          moved++;
          break;
        } catch (err) {
          // A file of that name is already archived: try the next suffix.
          if ((err as { code?: string }).code === "P2002") continue;
          this.logger.warn({ err, serverId, fileId: file.id }, "Tier 2: archiving a generated file failed");
          break;
        }
      }
    }
    this.logger.info({ serverId, archived: moved }, "Tier 2: oldest generated files moved to /var/archive");
    return moved;
  }

  private async findArchiveDir(serverId: string): Promise<{ id: string } | null> {
    const root = await this.prisma.fileSystemNode.findFirst({ where: { serverId, parentId: null, type: "directory" } });
    if (!root) return null;
    const v = await this.prisma.fileSystemNode.findFirst({ where: { serverId, parentId: root.id, name: "var", type: "directory" } });
    if (!v) return null;
    return this.prisma.fileSystemNode.findFirst({
      where: { serverId, parentId: v.id, name: "archive", type: "directory" },
      select: { id: true },
    });
  }

  /** /var/archive, created if missing (upserts: concurrent rounds agree on one). */
  private async ensureArchiveDir(serverId: string): Promise<string | null> {
    const root = await this.prisma.fileSystemNode.findFirst({ where: { serverId, parentId: null, type: "directory" } });
    if (!root) return null;
    let parentId = root.id;
    for (const name of ["var", "archive"]) {
      const dir = await this.prisma.fileSystemNode.upsert({
        where: { serverId_parentId_name: { serverId, parentId, name } },
        update: {},
        create: {
          serverId, parentId, name, type: "directory", content: null,
          permissions: { owner: 15, faction: 5, others: 5 }, size: 0,
        },
      });
      if (dir.type !== "directory") return null; // a FILE named var/archive: leave it be
      parentId = dir.id;
    }
    return parentId;
  }

  /** GEN3: record when AI content last landed on this server. */
  private async markEnriched(serverId: string): Promise<void> {
    await this.prisma.gameServer.update({ where: { id: serverId }, data: { aiEnrichedAt: new Date() } });
  }

  /**
   * Provision server content using the 4-tier approach:
   *   Tier 1 (instant): Static role-based content — ALWAYS applied, never empty
   *   Tier 2 (background): AI enrichment — unique files appear 5-30s later
   *
   * Tiers 3 (pre-warm) and 4 (event-driven) are triggered externally.
   */
  public async provisionServerContent(
    serverId: string,
    options: {
      /** Skip AI generation and use static templates only */
      skipAI?: boolean;
      /** Force re-provision even if content exists */
      force?: boolean;
    } = {},
  ): Promise<void> {
    try {
      const server = await this.prisma.gameServer.findUnique({
        where: { id: serverId },
        include: { faction: { include: { aiPersona: true } }, network: true },
      });

      if (!server) {
        this.logger.warn({ serverId }, "Server not found for provisioning");
        return;
      }

      // Skip player homes — they have their own initialization
      if (server.isPlayerHome || server.type === "player_home") {
        return;
      }

      // GEN3: Tier 1 is done when it is RECORDED. It used to be inferred from
      // "more than 12 files" (an estimate of scaffold + static content), which
      // 35 of 45 servers never reach: they were re-provisioned on every visit.
      // A server seeded with more than that (no record) counts, and is recorded.
      const provisioned =
        server.staticContentAt !== null || (await hasSeededContent(this.prisma, serverId));
      if (provisioned && server.staticContentAt === null) await this.markStatic(serverId);

      if (!options.force && provisioned) {
        // Only try Tier 2 AI enrichment if not already done (GEN3: ever, not
        // just in this process)
        if (!options.skipAI && this.wantsEnrichment(server)) {
          this.provisionAIContent(serverId, server).catch((err) => {
            this.logger.debug({ err, serverId }, "Tier 2 AI enrichment failed (non-critical)");
          });
        }
        return;
      }

      // ═══ TIER 1: Instant Static Content ═══
      // ALWAYS applied. Server is never empty after this step.

      // Ensure base filesystem exists
      await this.ensureBaseFilesystem(serverId, server.ownerId || "system");

      // Build network context for content generation
      const networkCtx = await this.buildNetworkContext(server);

      // Generate static content plan (role-based with real employee names, IPs)
      const staticPlan: ServerContentPlan = networkCtx
        ? generateRoleContent(networkCtx)
        : this.getStaticContentPlan(server.type);

      // Plant faction secrets on the appropriate server role
      if (networkCtx) {
        const matchingSecrets = networkCtx.secrets.filter(
          (s) =>
            s.targetRole === (server as any).role || s.targetRole === "general",
        );
        for (const secret of matchingSecrets) {
          staticPlan.files.push({
            path: `/data/${secret.fileName}`,
            content: secret.content,
            isHidden: secret.isHidden,
            isEncrypted: secret.isEncrypted,
          });
        }

        // Add encoded content files (decodable by players using `decode` command)
        const encodedFiles = generateEncodedFiles(networkCtx);
        staticPlan.files.push(...encodedFiles);
      }

      // Apply Tier 1 content immediately (awaited — player sees files right away)
      await this.applyContentPlan(serverId, server.ownerId || "system", staticPlan);
      await this.markStatic(serverId);

      this.logger.info(
        {
          serverId,
          serverName: server.name,
          tier: 1,
          dirs: staticPlan.directories.length,
          files: staticPlan.files.length,
        },
        "Tier 1 static content applied",
      );

      // ═══ TIER 2: AI Enrichment (fire-and-forget) ═══
      // Adds unique AI-generated files in the background — once per server,
      // even when Tier 1 is re-applied with `force`.
      if (!options.skipAI && this.wantsEnrichment(server)) {
        this.provisionAIContent(serverId, server).catch((err) => {
          this.logger.debug({ err, serverId }, "Tier 2 AI enrichment failed (non-critical)");
        });
      }
    } catch (error) {
      this.logger.error(
        { err: error, serverId },
        "Failed to provision server content",
      );
    }
  }

  /**
   * Tier 2: AI Content Enrichment (background).
   * Generates 3-5 unique files via AI and applies them on top of Tier 1 content.
   * Non-blocking, safe to fail.
   */
  private async provisionAIContent(
    serverId: string,
    server: any,
  ): Promise<void> {
    // Deduplicate: once per CONTENT_REFRESH_HOURS (aiEnrichedAt), one attempt
    // at a time in this process.
    if (!this.wantsEnrichment(server)) return;
    this.enrichmentAttempts.set(serverId, Date.now());
    // GEN3b: a REFRESH is never what a player is waiting for — the server
    // already has content — so it yields to everything else.
    const refresh = server.aiEnrichedAt !== null;
    if (refresh) {
      await withAiPriority("background", () => this.generateAIContent(serverId, server, true));
    } else {
      await this.generateAIContent(serverId, server, false);
    }
  }

  private async generateAIContent(serverId: string, server: any, refresh: boolean): Promise<void> {
    const networkCtx = await this.buildNetworkContext(server, { withFiles: true, refresh });
    const factionKey = resolveFactionKey(networkCtx);

    // Lore content (faction servers only)
    let lorePlan: ServerContentPlan = { directories: [], files: [] };
    if (factionKey && networkCtx) {
      try {
        const loreResult = await this.generatePlanFromAI(
          LORE_SYSTEM_PROMPT,
          buildLorePrompt(networkCtx),
          server.faction?.aiPersona?.systemPrompt ?? undefined,
        );
        if (loreResult) lorePlan = loreResult;
      } catch (err) {
        this.logger.debug({ err }, "Tier 2 lore generation failed");
      }
    }

    // Ambient content (all servers)
    let ambientPlan: ServerContentPlan = { directories: [], files: [] };
    if (networkCtx) {
      try {
        const ambientResult = await this.generatePlanFromAI(
          AMBIENT_SYSTEM_PROMPT,
          buildAmbientPrompt(networkCtx),
        );
        if (ambientResult) ambientPlan = ambientResult;
      } catch (err) {
        this.logger.debug({ err }, "Tier 2 ambient generation failed");
      }
    }

    const aiPlan: ServerContentPlan = {
      directories: [...lorePlan.directories, ...ambientPlan.directories],
      files: [...lorePlan.files, ...ambientPlan.files],
    };

    if (aiPlan.files.length === 0 && aiPlan.directories.length === 0) {
      this.logger.debug({ serverId }, "Tier 2: AI produced no content — queueing for retry");

      // Queue ambient prompt for retry if AI is temporarily down
      if (networkCtx && this.aiService) {
        const ambientPrompt = buildAmbientPrompt(networkCtx);
        const sId = serverId;
        const ownerId = server.ownerId || "system";
        withAiKind("server_content", () => this.aiService!.queueForRetry(ambientPrompt, AMBIENT_SYSTEM_PROMPT, async (response: string) => {
          try {
            const retryPlan = validateOrRetry(response, validateContentPlan);
            if (retryPlan) {
              await this.applyContentPlan(sId, ownerId, retryPlan, { aiGenerated: true });
              await this.archiveOldGeneratedFiles(sId);
              await this.markEnriched(sId);
              this.logger.info({ serverId: sId, files: retryPlan.files.length }, "Tier 2 retry: AI content applied from queue");
            }
          } catch (err) {
            this.logger.warn({ err, serverId: sId }, "Tier 2 retry: applying the queued AI content failed");
          }
        }));
      }
      return;
    }

    // Apply AI-generated content on top of existing Tier 1 content
    await this.applyContentPlan(serverId, server.ownerId || "system", aiPlan, { aiGenerated: true });
    await this.archiveOldGeneratedFiles(serverId);
    await this.markEnriched(serverId);

    this.logger.info(
      {
        serverId,
        serverName: server.name,
        tier: 2,
        loreFiles: lorePlan.files.length,
        ambientFiles: ambientPlan.files.length,
      },
      "Tier 2 AI content applied",
    );

    // Notify connected players that new files appeared
    try {
      const { getService } = await import("../di/container");
      const io = getService<GameIO>(SOCKET_IO);
      io.to(`server:${serverId}`).emit("command:result", {
        success: true,
        output: `[${server.name}] New files detected.`,
        timestamp: new Date(),
      });
    } catch {
      // Socket.IO not available — no notification
    }
  }

  // D9/D10 — `provisionAllUnpopulatedServers()` lived here and was the "boot
  // provisioning N+1" the audit flagged (one `count()` per server inside the
  // loop). It is DELETED rather than optimised, because it had ZERO callers:
  // `ContentQueueService.enqueueAllUnpopulated()` replaced it — that is what
  // `index.ts:507` actually calls on boot — and it already batches the counts
  // into a single `groupBy(["serverId"])`. The N+1 was fixed by the queue
  // rewrite; only this orphan still contained the pattern.
  //
  // Deleting beats leaving it: the method was `public`, invitingly named, and
  // carried the exact anti-pattern. This codebase has already been bitten by
  // dead methods that looked live (`setSocketIO()` had no callers and stranded
  // 21 socket emits, `player:levelup` among them).

  /**
   * Build network context for a server — linked servers, employee roster, faction secrets.
   */
  private async buildNetworkContext(
    server: any,
    opts: { withFiles?: boolean; refresh?: boolean } = {},
  ): Promise<NetworkContext | null> {
    try {
      const role = server.role || "general";
      const networkId = server.networkId;
      const factionShortName = server.faction?.shortName || null;

      // Get linked servers via topology
      const linkedServers: Array<{ name: string; ip: string; role: string }> = [];
      let allNetworkServers: Array<{ name: string; ip: string; role: string }> =
        [];

      if (networkId) {
        const networkServers = await this.prisma.gameServer.findMany({
          where: { networkId },
          select: { id: true, name: true, ipAddress: true, role: true },
        });
        allNetworkServers = networkServers
          .filter((s) => s.id !== server.id)
          .map((s) => ({ name: s.name, ip: s.ipAddress, role: s.role }));
      }

      // Get directly linked servers
      const links = await this.prisma.serverLink.findMany({
        where: {
          OR: [{ sourceId: server.id }, { targetId: server.id }],
          isActive: true,
        },
        include: { source: true, target: true },
      });

      const seenIds = new Set<string>();
      for (const link of links) {
        const other = link.sourceId === server.id ? link.target : link.source;
        if (!seenIds.has(other.id)) {
          seenIds.add(other.id);
          linkedServers.push({
            name: other.name,
            ip: other.ipAddress,
            role: other.role,
          });
        }
      }

      // Get network info
      let networkInfo: NetworkContext["network"] = null;
      if (networkId) {
        const net = await this.prisma.network.findUnique({
          where: { id: networkId },
          select: { name: true, zone: true },
        });
        if (net) {
          networkInfo = {
            name: net.name,
            zone: net.zone,
            factionName: server.faction?.name || null,
            factionShortName,
          };
        }
      }

      const employeeRoster = getEmployeeRoster(factionShortName);
      const secrets = generateFactionSecrets(
        factionShortName,
        allNetworkServers,
      );

      // Get existing directory structure so AI can nest files properly
      const existingNodes = await this.prisma.fileSystemNode.findMany({
        where: { serverId: server.id, type: "directory" },
        select: { id: true, name: true, parentId: true },
      });
      const nameMap = new Map(existingNodes.map(n => [n.id, n.name]));
      const parentMap = new Map(existingNodes.map(n => [n.id, n.parentId]));
      const getPath = (id: string): string => {
        const parts: string[] = [];
        let cur: string | null | undefined = id;
        while (cur && nameMap.has(cur)) {
          const name = nameMap.get(cur)!;
          if (name !== "/") parts.unshift(name);
          cur = parentMap.get(cur);
        }
        return "/" + parts.join("/");
      };
      const existingDirs = existingNodes
        .map(n => getPath(n.id))
        .filter(p => p !== "/")
        .sort();

      // GEN3b: the files themselves, newest first, for Tier 2 generation —
      // so new content continues what is there. Excerpts are sanitized:
      // players can write files on servers they reach.
      let existingFiles: NetworkContext["existingFiles"];
      if (opts.withFiles) {
        const files = await this.prisma.fileSystemNode.findMany({
          where: { serverId: server.id, type: "file", generatedForUserId: null },
          orderBy: [{ createdAt: "desc" }, { id: "desc" }],
          take: CONTENT_CONTEXT_MAX_FILES,
          select: { name: true, parentId: true, content: true, isEncrypted: true, aiGeneratedAt: true },
        });
        existingFiles = files.map((f) => {
          const dir = f.parentId ? getPath(f.parentId) : "/";
          const text = f.isEncrypted ? "[encrypted]" : (f.content ?? "").slice(0, CONTENT_CONTEXT_EXCERPT_CHARS);
          return {
            path: `${dir === "/" ? "" : dir}/${f.name}`,
            excerpt: sanitizeForPrompt(text, CONTENT_CONTEXT_EXCERPT_CHARS),
            generated: f.aiGeneratedAt !== null,
          };
        });
      }

      return {
        server: {
          name: server.name,
          ip: server.ipAddress,
          type: server.type,
          role,
          securityLevel: server.securityLevel,
        },
        network: networkInfo,
        linkedServers,
        allNetworkServers,
        employeeRoster,
        secrets,
        existingDirs,
        ...(existingFiles ? { existingFiles } : {}),
        ...(opts.refresh ? { refresh: true } : {}),
      };
    } catch (error) {
      this.logger.debug(
        { err: error, serverId: server.id },
        "Failed to build network context",
      );
      return null;
    }
  }

  // D9/D10 — `provisionAllNetworkServers()` lived here and held the second
  // copy of the boot-provisioning N+1 (a `count()` per server inside the
  // loop). DELETED, not optimised: like its sibling above it had ZERO callers
  // anywhere in the repo, including routes and scripts. Content provisioning
  // goes through ContentQueueService now.
  /**
   * Provision infrastructure for a mission.
   *
   * Given a generated mission (before or after DB insertion), this will:
   *   1. Select or create a target server appropriate for the mission
   *   2. Ensure the target server has a filesystem with content
   *   3. Plant mission-specific files (steal targets, evidence, etc.)
   *   4. Return metadata patches for objectives that need real IDs
   *
   * @param mission  - The mission data (title, description, objectives, etc.)
   * @param userId   - The player the mission is for (used for level-appropriate targeting)
   * @returns Provisioned target info, or null if provisioning fails
   */
  public async provisionMissionInfrastructure(
    mission: {
      title: string;
      description: string;
      type: string;
      difficulty: number;
      objectives: Array<{
        id: string;
        type: string;
        target: number | string | boolean;
        metadata?: Record<string, unknown>;
      }>;
      factionId?: string;
      /** SEED1a: an AI-designed mission's own target — reused by name, else built. */
      targetName?: string;
      targetRole?: string;
    },
    /** null: a faction-wide mission (persona-issued), made for nobody in particular. */
    userId: string | null,
    /**
     * SEED1a: `keepBound` — bind ONLY the objectives that need a binding and
     * lack one (OBJECTIVE_WORLD_BINDING). For missions that already bound what
     * they could from the world (persona missions, from faction knowledge).
     */
    opts: { keepBound?: boolean } = {},
  ): Promise<MissionProvisionResult | null> {
    try {
      // Nobody to provision for. Background generation outlived its player
      // (a test account deleted while `missions` was still drafting) and
      // planted files for an account that no longer existed (2026-10-09).
      if (userId !== null && !(await this.prisma.user.findUnique({ where: { id: userId }, select: { id: true } }))) return null;

      const needsWork = (obj: { type: string; metadata?: Record<string, unknown> }): boolean =>
        !opts.keepBound || (OBJECTIVE_WORLD_BINDING[obj.type] !== undefined && !objectiveIsBound(obj.type, obj.metadata));
      // What the target is chosen and planted for: with keepBound, only the
      // objectives still to bind (indices below still address the full list).
      const scope = opts.keepBound ? { ...mission, objectives: mission.objectives.filter(needsWork) } : mission;

      // Objective types that need server/file infrastructure.
      //
      // MUST stay in sync with the `switch (obj.type)` patch block below — this
      // set is the gate, that switch does the work, and they had silently
      // drifted: the switch already had `case` arms for `infiltrate_network`,
      // `trace_connection` and `exfiltrate_data`, but the gate omitted all
      // three. Any mission built only from those types returned early with no
      // server, no planted file and no metadata, so its objectives could never
      // be satisfied. `deep_extraction` is exactly that shape and was
      // impossible to complete.
      //
      // Kept as one named constant next to the switch so the pairing is visible;
      // `PROVISIONED_OBJECTIVE_TYPES` is asserted against the switch's coverage
      // by scripts/verify-mission-provisioning.ts.
      const serverObjectiveTypes = PROVISIONED_OBJECTIVE_TYPES;

      const needsServer = scope.objectives.some((obj) =>
        serverObjectiveTypes.has(obj.type),
      );

      if (!needsServer) {
        // Mission doesn't need server infrastructure (social, progression, etc.)
        return null;
      }

      // 1. Select or create target server
      const targetServer = await this.selectOrCreateTargetServer(
        scope,
        userId,
      );

      if (!targetServer) {
        this.logger.warn(
          { missionTitle: mission.title },
          "Could not select/create target server for mission",
        );
        return null;
      }

      // 2. Ensure the server has content
      await this.provisionServerContent(targetServer.id);

      // 3. Plant mission-specific files
      const plantedFiles = await this.plantMissionFiles(
        targetServer.id,
        targetServer.ownerId || "system",
        scope,
        userId,
      );

      // 4. Build objective metadata patches
      const objectivePatches: ProvisionedObjective[] = [];

      for (let i = 0; i < mission.objectives.length; i++) {
        const obj = mission.objectives[i]!;
        const patch: Record<string, unknown> = {};
        if (!needsWork(obj)) continue;

        switch (obj.type) {
          case "hack_target":
          case "connect_server":
          case "gain_access":
          case "upload_file":
            patch.serverId = targetServer.id;
            patch.serverIp = targetServer.ipAddress;
            patch.serverName = targetServer.name;
            break;

          case "steal":
          case "delete_file":
          case "download_file": {
            // Point to the first "objective_target" file we planted
            const targetFile = plantedFiles.find(
              (f) => f.purpose === "objective_target",
            );
            if (targetFile) {
              patch.fileId = targetFile.nodeId;
              patch.filePath = targetFile.path;
              patch.serverId = targetServer.id;
              patch.serverIp = targetServer.ipAddress;
            }
            break;
          }

          case "steal_count":
          case "hack":
          case "hack_stealth":
          case "hack_method":
          case "explore":
            patch.serverId = targetServer.id;
            patch.serverIp = targetServer.ipAddress;
            break;

          case "discover_server_type":
            patch.serverType = targetServer.type;
            break;

          case "decode_content": {
            // GEN3: decode THIS transmission. The template bound encoding to
            // the literal "{encoding}", and the hook credited any decode at
            // all; now the method and the plaintext (by hash) must match.
            const transmission = plantedFiles.find((f) => f.purpose === "decode_target");
            if (transmission?.decode) {
              patch.encoding = transmission.decode.encoding;
              patch.decodedHash = transmission.decode.plaintextHash;
              patch.fileId = transmission.nodeId;
              patch.filePath = transmission.path;
              patch.serverId = targetServer.id;
              patch.serverIp = targetServer.ipAddress;
            }
            break;
          }

          case "infiltrate_network":
            patch.networkId = targetServer.networkId || null;
            patch.serverId = targetServer.id;
            patch.serverIp = targetServer.ipAddress;
            break;

          case "trace_connection":
            patch.serverId = targetServer.id;
            patch.serverIp = targetServer.ipAddress;
            patch.serverName = targetServer.name;
            break;

          case "exfiltrate_data": {
            const exfilFile = plantedFiles.find(
              (f) => f.purpose === "objective_target",
            );
            if (exfilFile) {
              patch.fileId = exfilFile.nodeId;
              patch.filePath = exfilFile.path;
            }
            patch.serverId = targetServer.id;
            patch.serverIp = targetServer.ipAddress;
            break;
          }

          default:
            continue; // No patch needed
        }

        if (Object.keys(patch).length > 0) {
          objectivePatches.push({ index: i, metadata: patch });
        }
      }

      // 5. SEED1a control — maintainer direction: "when an objective needs a
      //    file or server that does not exist we need to create that file and
      //    server, and connect it to the network." Whatever the planting above
      //    did not produce is created now and bound; an objective is left
      //    unbound only if creating its thing failed (and a designed mission
      //    is then rejected — missionGenerator.createMission requireProvisioned).
      await this.ensureObjectiveTargets(mission, targetServer, plantedFiles, objectivePatches, userId, needsWork);

      this.logger.info(
        {
          missionTitle: mission.title,
          targetServerId: targetServer.id,
          targetServerIp: targetServer.ipAddress,
          plantedFiles: plantedFiles.length,
          patchedObjectives: objectivePatches.length,
        },
        "Mission infrastructure provisioned",
      );

      return {
        targetServerId: targetServer.id,
        objectives: objectivePatches,
        plantedFiles: plantedFiles.map((f) => f.path),
        plantedFileIds: plantedFiles.map((f) => f.nodeId),
        createdTargetServer: targetServer.created === true,
      };
    } catch (error) {
      this.logger.error(
        { err: error, missionTitle: mission.title },
        "Failed to provision mission infrastructure",
      );
      return null;
    }
  }

  /**
   * SEED1a: every objective that needs something in the world gets it. Runs
   * after the planting and binding above, and creates what they did not:
   *   - a file objective (steal/delete/download/exfiltrate) with no file ->
   *     plant one (named as the designer asked, when it did) and bind it;
   *   - a decode objective with no transmission -> plant one and bind it;
   *   - infiltrate_network with no network (the target stands alone) -> bind
   *     a visible network of the target's zone, entered at its gateway.
   */
  private async ensureObjectiveTargets(
    mission: { title: string; objectives: Array<{ type: string; metadata?: Record<string, unknown> }> },
    targetServer: { id: string; ipAddress: string; name: string; type: string; ownerId: string | null; networkId?: string | null },
    planted: PlantedMissionFile[],
    patches: ProvisionedObjective[],
    userId: string | null,
    needsWork: (obj: { type: string; metadata?: Record<string, unknown> }) => boolean,
  ): Promise<void> {
    const patchFor = (index: number): Record<string, unknown> => {
      let p = patches.find((x) => x.index === index);
      if (!p) { p = { index, metadata: {} }; patches.push(p); }
      return p.metadata;
    };
    const createdBy = targetServer.ownerId;
    for (let i = 0; i < mission.objectives.length; i++) {
      const obj = mission.objectives[i]!;
      if (!needsWork(obj)) continue;
      // What the objective will hold once the patches are applied.
      const bound = { ...(obj.metadata ?? {}), ...(patches.find((x) => x.index === i)?.metadata ?? {}) };
      const isReal = (v: unknown): boolean => typeof v === "string" && v.length > 0 && !v.startsWith("{");

      if (OBJECTIVE_WORLD_BINDING[obj.type]?.includes("serverId") && !isReal(bound.serverId)) {
        Object.assign(patchFor(i), { serverId: targetServer.id, serverIp: targetServer.ipAddress, serverName: targetServer.name });
      }

      const wanted = FILE_BOUND_OBJECTIVES.has(obj.type) ? sanitizeObjectiveFileName(obj.metadata?.fileName) : null;
      // A file the designer NAMED is that file — the generic one the planting
      // above bound does not stand in for it.
      const namedMismatch = !!wanted && typeof bound.filePath === "string" && !isPlantedAs(bound.filePath, wanted);
      if (FILE_BOUND_OBJECTIVES.has(obj.type) && (!isReal(bound.fileId) || namedMismatch)) {
        // One target file serves every file objective of a mission, as above.
        let file = planted.find((f) => f.purpose === "objective_target" && (!wanted || isPlantedAs(f.path, wanted)));
        if (!file) {
          file = (await this.plantObjectiveFile(targetServer.id, createdBy, userId, mission.title, wanted)) ?? undefined;
          if (file) planted.push(file);
        }
        if (file) Object.assign(patchFor(i), { fileId: file.nodeId, filePath: file.path, serverId: targetServer.id, serverIp: targetServer.ipAddress });
      }

      if (obj.type === "decode_content" && !isReal(bound.decodedHash)) {
        let t = planted.find((f) => f.purpose === "decode_target" && f.decode);
        if (!t) {
          t = (await this.plantTransmission(targetServer.id, createdBy, userId)) ?? undefined;
          if (t) planted.push(t);
        }
        if (t?.decode) {
          Object.assign(patchFor(i), {
            encoding: t.decode.encoding, decodedHash: t.decode.plaintextHash,
            fileId: t.nodeId, filePath: t.path, serverId: targetServer.id, serverIp: targetServer.ipAddress,
          });
        }
      }

      if (obj.type === "infiltrate_network" && !isReal(bound.networkId)) {
        const network = await this.prisma.network.findFirst({
          where: { zone: targetServer.type, isHidden: false, darknetInstance: null, servers: { some: { role: "gateway" } } },
          select: { id: true, servers: { where: { role: "gateway" }, select: { id: true, ipAddress: true }, take: 1 } },
        });
        const gateway = network?.servers[0];
        if (network && gateway) Object.assign(patchFor(i), { networkId: network.id, serverId: gateway.id, serverIp: gateway.ipAddress });
      }
    }
  }

  /** SEED1a: plant the file a file objective is about, on the target. */
  private async plantObjectiveFile(
    serverId: string, createdBy: string | null, userId: string | null, missionTitle: string, name: string | null,
  ): Promise<PlantedMissionFile | null> {
    const { getService } = await import("../di/container");
    const fileService = getService<FileService>(FILE_SERVICE);
    const base = `/data/${name ?? pickRandom(OBJECTIVE_FILE_NAMES)}`;
    const content = [
      `# ${name ?? "classified record"}`,
      `# retention: restricted   ref: ${Math.random().toString(36).slice(2, 10).toUpperCase()}`,
      "",
      `Subject: ${missionTitle}`,
      `Records: ${200 + Math.floor(Math.random() * 4800)}`,
      `Checksum: ${Math.random().toString(16).slice(2, 18)}`,
      "",
      "-- do not copy off this host --",
    ].join("\n");
    let path = base;
    const opts = { createdBy, encrypt: false, generatedForUserId: userId };
    let result = await fileService.createFileSystem(serverId, path, content, opts);
    for (let attempt = 0; !result.created && result.reason === "exists" && attempt < 3; attempt++) {
      path = uniquePath(base);
      result = await fileService.createFileSystem(serverId, path, content, opts);
    }
    if (!result.created) {
      this.logger.warn({ serverId, path, reason: result.reason }, "Objective file not planted");
      return null;
    }
    return { path, nodeId: result.id, purpose: "objective_target" };
  }

  /** GEN3: plant an intercepted transmission for a decode objective. */
  private async plantTransmission(serverId: string, createdBy: string | null, userId: string | null): Promise<PlantedMissionFile | null> {
    const { getService } = await import("../di/container");
    const fileService = getService<FileService>(FILE_SERVICE);
    const t = encodedTransmission();
    try {
      let path = "/data/intercepted_transmission.txt";
      const opts = { createdBy, encrypt: false, generatedForUserId: userId };
      let result = await fileService.createFileSystem(serverId, path, t.content, opts);
      for (let attempt = 0; !result.created && result.reason === "exists" && attempt < 3; attempt++) {
        path = uniquePath("/data/intercepted_transmission.txt");
        result = await fileService.createFileSystem(serverId, path, t.content, opts);
      }
      if (result.created) {
        return { path, nodeId: result.id, purpose: "decode_target", decode: { encoding: t.encoding, plaintextHash: t.plaintextHash } };
      }
      this.logger.warn({ reason: result.reason }, "Mission transmission not planted");
    } catch (err) {
      this.logger.warn({ err }, "Failed to plant mission transmission");
    }
    return null;
  }

  // ========================================================================
  // Internal — Server Content
  // ========================================================================

  /**
   * Ensure a server has the base filesystem scaffold (root + common dirs).
   */
  private async ensureBaseFilesystem(
    serverId: string,
    ownerId: string,
  ): Promise<void> {
    const hasRoot = await this.prisma.fileSystemNode.findFirst({
      where: { serverId, parentId: null, type: "directory" },
    });

    if (hasRoot) return;

    // ── Try FileService first (works when the full DI container is active) ──
    //
    // The catch here used to be bare, and that is almost certainly how a server
    // ended up with TWO root trees. It was written to mean "FileService is not
    // registered", but it swallowed EVERY failure — so an
    // `initializeFileSystem` that got part-way and then threw was misread as
    // "DI unavailable", and execution fell through to the standalone path
    // below, which built a SECOND root. The unique constraint cannot catch
    // that, because roots have a null `parentId`.
    //
    // So the two cases are now told apart: a resolution failure falls through
    // (that is what the fallback is for), and a real initialisation failure
    // propagates instead of being papered over with a duplicate filesystem.
    let fileService: { initializeFileSystem: (s: string, o: string) => Promise<void> } | null = null;
    try {
      const { getService } = await import("../di/container");
      fileService = getService(FILE_SERVICE);
    } catch {
      // FileService genuinely unavailable — fall through to the Prisma path.
      fileService = null;
    }

    if (fileService) {
      await fileService.initializeFileSystem(serverId, ownerId);
      return;
    }

    // Standalone fallback: create root + standard directories via Prisma
    // System filesystems have NO owner — see the OWNERSHIP note in
    // applyContentPlan. This was the second copy of the same `findFirst()`
    // pick, justified as "a valid user ID for createdBy FK"; the column is
    // nullable (`onDelete: SetNull`), so null IS valid, and it is what every
    // existing system node carries.
    const createdBy = ownerId && ownerId !== "system" ? ownerId : null;

    // ── D7: this is the function that produced the observed duplicate ───────
    // The `hasRoot` check above is a check-then-create with an await between
    // it and the writes, so two concurrent provisioning calls both saw no root
    // and both ran this. That is how the AI-provisioned "Phantom Probe Node"
    // ended up with TWO `/home` directories created in the same second, each
    // holding a different child — the violation that motivated the constraint.
    //
    // ROOT: `@@unique([serverId, parentId, name])` does NOT cover roots —
    // `parentId` is null and Postgres treats NULLs as distinct — so an upsert
    // on that key is impossible (Prisma types the compound's `parentId` as
    // non-nullable). Instead the root gets a DETERMINISTIC id, which makes the
    // PRIMARY KEY do the work: a concurrent creator collides there and the
    // upsert resolves to the existing row. No schema change needed.
    // The `hasRoot` early-return above still covers servers whose root predates
    // this and therefore has a cuid.
    const root = await this.prisma.fileSystemNode.upsert({
      where: { id: `root_${serverId}` },
      create: {
        id: `root_${serverId}`,
        serverId,
        name: "/",
        type: "directory",
        content: null,
        permissions: { owner: 15, faction: 5, others: 5 },
        size: 0,
        createdBy,
      },
      update: {},
    });

    const baseDirs = ["etc", "home", "var", "tmp", "logs", "data"];
    for (const dir of baseDirs) {
      // CHILDREN are covered by the unique, so this is a real upsert.
      await this.prisma.fileSystemNode.upsert({
        where: {
          serverId_parentId_name: { serverId, parentId: root.id, name: dir },
        },
        create: {
          serverId,
          parentId: root.id,
          name: dir,
          type: "directory",
          content: null,
          permissions: { owner: 15, faction: 5, others: 5 },
          size: 0,
          createdBy,
        },
        update: {},
      });
    }
  }

  /**
   * Generate content plan from AI using the given prompts.
   * Used by both lore and ambient content generation processes.
   */
  private async generatePlanFromAI(
    systemPrompt: string,
    userPrompt: string,
    factionSystemPrompt?: string,
  ): Promise<ServerContentPlan | null> {
    try {
      if (!this.aiService) {
        this.logger.warn(
          "AIService not available, skipping AI content plan generation",
        );
        return null;
      }
      const aiService = this.aiService;

      // Build system prompt with faction context
      const fullSystemPrompt = factionSystemPrompt
        ? `${factionSystemPrompt}\n\n${systemPrompt}`
        : systemPrompt;

      // Use agent loop so AI can query DB for real server data and create new entities
      const { runAgentLoop } = await import("./aiAgentTools");
      const agentPrompt = userPrompt + '\n\nYour final response MUST be JSON: { "directories": [{"path": "/..."}], "files": [{"path": "/...", "content": "string (100-3000 chars)", "isHidden": false}] }';

      let responseText: string | null = null;
      try {
        responseText = await runAgentLoop(
          "server_content", aiService, this.prisma, fullSystemPrompt, agentPrompt, this.logger, 6,
        );
      } catch { /* fall through */ }

      // Fallback: direct call without agent loop if agent fails
      if (!responseText) {
        const directResult = await withAiKind("server_content", () => aiService.generateResponse(
          userPrompt,
          fullSystemPrompt,
          '{ "directories": [{"path": "/..."}], "files": [{"path": "/...", "content": "string (100-3000 chars)", "isHidden": false}] }',
        ));
        if (!directResult.success) {
          this.logger.debug({ error: directResult.error }, "AI content plan generation returned error");
          return null;
        }
        responseText = directResult.response;
      }

      // Extract and validate content plan from AI response
      const validated = validateOrRetry(responseText, validateContentPlan);
      if (!validated) {
        this.logger.debug("AI content plan validation failed");
        return null;
      }

      // Auto-backfill: addresses the generated files name are built (SEED1a:
      // the world grows; capped). Not awaited — the files are written either
      // way; failures are logged inside (this was `.catch(() => {})`).
      void backfillWorldReferences(validated.files.map((f: any) => f.content || "").join("\n"), "ai_content", this.logger);

      return validated;
    } catch (error) {
      this.logger.debug({ err: error }, "AI content plan generation failed");
      return null;
    }
  }

  /**
   * Get the static content plan for a server type.
   */
  private getStaticContentPlan(serverType: string): ServerContentPlan {
    return STATIC_CONTENT[serverType] || DEFAULT_CONTENT;
  }

  /**
   * Apply a content plan to a server's filesystem, Prisma-direct.
   *
   * A9: this was a dispatcher over two implementations, one of them a
   * zero-caller FileService variant kept compilable with @ts-expect-error.
   * Deleted rather than "collapsed" because it was superseded, not bypassed:
   *  - its real encryption is not what the game uses — provisioned files are
   *    deliberately keyless LOCKED files that only the crack flow opens (R9;
   *    see fileService.readFile), which is the shape this path writes;
   *  - its other side effects are wrong for provisioning: createFile credits
   *    mission "upload" objectives and writes an access log as the owner.
   */
  private async applyContentPlan(
    serverId: string,
    ownerId: string,
    plan: ServerContentPlan,
    /** GEN3b: Tier 2 output — stamped aiGeneratedAt, so it can be rotated. */
    opts: { aiGenerated?: boolean } = {},
  ): Promise<void> {
    const aiGeneratedAt = opts.aiGenerated ? new Date() : null;
    // OWNERSHIP. System content has NO owner: `createdBy` is what fileService
    // grants owner-level access on (canRead returns before the hack-depth
    // `requiredAccessLevel` gate; canWrite bypasses isProtected at root).
    // This used to resolve "system" to `user.findFirst()` with no orderBy —
    // whichever row Postgres returned first, which shifts as rows are
    // updated — making that user owner of every new system file it wrote.
    // In the dev DB it happened to be the NPC `sysadmin`; nothing guaranteed
    // it. null is also what all existing system content already carries.
    const createdBy = ownerId === "system" ? null : ownerId;

    // Get or find root
    const root = await this.prisma.fileSystemNode.findFirst({
      where: { serverId, parentId: null, type: "directory" },
    });
    if (!root) return;

    // Build a path→node cache
    const pathCache = new Map<string, string>();
    pathCache.set("/", root.id);

    // Load existing nodes
    const existing = await this.prisma.fileSystemNode.findMany({
      where: { serverId },
      select: { id: true, name: true, parentId: true },
    });

    // Build path map from existing nodes
    const parentMap = new Map<string, string>();
    for (const node of existing) {
      if (node.parentId) parentMap.set(node.id, node.parentId);
    }
    const nameMap = new Map<string, string>();
    for (const node of existing) {
      nameMap.set(node.id, node.name);
    }

    const getPath = (nodeId: string): string => {
      const parts: string[] = [];
      let current: string | undefined = nodeId;
      while (current && nameMap.has(current)) {
        const name = nameMap.get(current)!;
        if (name !== "/") parts.unshift(name);
        current = parentMap.get(current);
      }
      return "/" + parts.join("/");
    };

    for (const node of existing) {
      pathCache.set(getPath(node.id), node.id);
    }

    // Helper: ensure directory path exists, return its node ID
    const ensureDir = async (dirPath: string): Promise<string | null> => {
      if (pathCache.has(dirPath)) return pathCache.get(dirPath)!;

      const parts = dirPath.split("/").filter(Boolean);
      let currentParentId = root.id;
      let currentPath = "";

      for (const part of parts) {
        currentPath += "/" + part;
        if (pathCache.has(currentPath)) {
          currentParentId = pathCache.get(currentPath)!;
          continue;
        }

        try {
          // D7: upsert — content provisioning is re-entrant by design
          // (ContentQueueService retries, and `ensureReady` can be driven by
          // two players connecting at once), so an intermediate directory that
          // another run just created is expected, not an error.
          const node = await this.prisma.fileSystemNode.upsert({
            where: {
              serverId_parentId_name: {
                serverId,
                parentId: currentParentId,
                name: part,
              },
            },
            update: {},
            create: {
              serverId,
              parentId: currentParentId,
              name: part,
              type: "directory",
              content: null,
              permissions: { owner: 15, faction: 5, others: 5 },
              size: 0,
              createdBy,
            },
          });
          pathCache.set(currentPath, node.id);
          currentParentId = node.id;
        } catch {
          // Already exists — find it
          const found = await this.prisma.fileSystemNode.findFirst({
            where: { serverId, parentId: currentParentId, name: part },
          });
          if (found) {
            pathCache.set(currentPath, found.id);
            currentParentId = found.id;
          } else {
            return null;
          }
        }
      }
      return currentParentId;
    };

    // Create directories
    for (const dir of plan.directories) {
      await ensureDir(dir.path);
    }

    // Create files
    for (const file of plan.files) {
      try {
        const fileName = file.path.split("/").pop()!;
        const dirPath =
          file.path.substring(0, file.path.length - fileName.length - 1) || "/";
        const parentId = await ensureDir(dirPath);
        if (!parentId) continue;

        // D7: the `findFirst` guard this replaces had an await before the
        // write, so a concurrent provisioning run could slip a file in between.
        // Provisioned content is authored, not player-owned, so re-running must
        // leave the existing file alone rather than fail the whole plan.
        await this.prisma.fileSystemNode.upsert({
          where: {
            serverId_parentId_name: { serverId, parentId, name: fileName },
          },
          update: {},
          create: {
            serverId,
            parentId,
            name: fileName,
            type: "file",
            content: file.content,
            permissions: { owner: 15, faction: 5, others: 1 },
            size: file.content.length,
            createdBy,
            isHidden: file.isHidden || false,
            isEncrypted: file.isEncrypted || false,
            isProtected: file.isProtected || false,
            aiGeneratedAt,
          },
        });
      } catch (err) {
        this.logger.debug(
          { err, path: file.path },
          "Error creating file via Prisma",
        );
      }
    }

    // Apply directory flags
    await this.applyFileFlags(serverId, plan);
  }

  /**
   * Apply isHidden/isProtected flags to directories after creation.
   */
  private async applyFileFlags(
    serverId: string,
    plan: ServerContentPlan,
  ): Promise<void> {
    for (const dir of plan.directories) {
      if (dir.isHidden || dir.isProtected) {
        const dirName = dir.path.split("/").pop()!;
        const node = await this.prisma.fileSystemNode.findFirst({
          where: { serverId, name: dirName, type: "directory" },
        });
        if (node) {
          await this.prisma.fileSystemNode.update({
            where: { id: node.id },
            data: {
              ...(dir.isHidden ? { isHidden: true } : {}),
              ...(dir.isProtected ? { isProtected: true } : {}),
            },
          });
        }
      }
    }
  }

  // ========================================================================
  // Internal — Mission Infrastructure
  // ========================================================================

  /**
   * Select an existing server or create a new one as the mission target.
   *
   * Preference order:
   *   1. An existing NPC server matching the mission difficulty & type
   *   2. A faction-owned server (if mission has a factionId)
   *   3. Create a new server on the appropriate network
   */
  private async selectOrCreateTargetServer(
    mission: {
      type: string;
      difficulty: number;
      factionId?: string;
      objectives: Array<{ type: string; metadata?: Record<string, unknown> }>;
      targetName?: string;
      targetRole?: string;
    },
    userId: string | null,
  ): Promise<{
    id: string;
    ipAddress: string;
    name: string;
    type: string;
    ownerId: string | null;
    networkId?: string | null;
    /** SEED1a: built for this mission, not reused. */
    created?: true;
  } | null> {
    // Determine what kind of server we need
    const targetType = this.inferTargetServerType(mission);

    // 0. SEED1a: a designed mission that NAMED its target. The world server of
    //    that name if there is one (and it can hold a mission); else it is
    //    built — the network grows — within WORLD_GROWTH_NAMED_TARGETS_PER_HOUR.
    if (mission.targetName) {
      const named = await this.prisma.gameServer.findFirst({
        where: { AND: [await permanentServerWhere(this.prisma), { name: { equals: mission.targetName, mode: "insensitive" } }] },
        select: { id: true, ipAddress: true, name: true, type: true, ownerId: true, networkId: true, generatedForUserId: true },
      });
      if (named) {
        if (named.generatedForUserId && named.generatedForUserId !== userId) {
          await this.prisma.gameServer.update({ where: { id: named.id }, data: { generatedForUserId: null } });
        }
        return { id: named.id, ipAddress: named.ipAddress, name: named.name, type: named.type, ownerId: named.ownerId, networkId: named.networkId };
      }
      const since = new Date(Date.now() - 60 * 60 * 1000);
      const builtThisHour = await this.prisma.gameServer.count({ where: { origin: "mission_target", createdAt: { gte: since } } });
      if (builtThisHour < WORLD_GROWTH_NAMED_TARGETS_PER_HOUR) {
        const built = await this.createMissionTargetServer(mission, targetType, userId);
        if (built) return built;
      } else {
        this.logger.info({ targetName: mission.targetName }, "Named target not built: growth cap reached — reusing the world");
      }
    }
    // The SAME band a new target is created in (P0-4 moved creation to 0-5;
    // this lookup still used the old 0-100 scale, so from difficulty 3 up its
    // range started above anything that exists). One level either side.
    const created = missionTargetEncryption(mission.difficulty);
    const maxEncryption = Math.min(MAX_CONTENT_ENCRYPTION_LEVEL, created + 1);
    const minEncryption = Math.max(0, created - 1);

    // 1. REUSE an existing NPC server that matches. This looked for
    //    `ownerId: null` — but P0-3 gave every server an NPC owner, so nothing
    //    matched again and EVERY server-objective mission created a new
    //    server: 559 corporate servers by 2026-10-09, for real players too.
    //    NPC-OWNED now, and permanent (a dungeon server is deleted when the
    //    dungeon expires, leaving the mission impossible). Random among the
    //    matches, so missions spread over the world instead of all landing on
    //    the lowest-encryption one.
    const permanent = await permanentServerWhere(this.prisma);
    const pick = <T>(rows: T[]): T | undefined => rows[Math.floor(Math.random() * rows.length)];
    const matches = await this.prisma.gameServer.findMany({
      where: {
        AND: [
          permanent,
          {
            type: targetType,
            owner: { role: "npc" },
            encryptionLevel: { gte: minEncryption, lte: maxEncryption },
            ...(mission.factionId ? { factionId: mission.factionId } : {}),
          },
        ],
      },
      orderBy: { encryptionLevel: "asc" },
      take: 25,
    });
    const existingServer = pick(matches);

    if (existingServer) {
      // Made for someone else's mission and now shared: it is world content,
      // no longer one player's to clean up.
      if (existingServer.generatedForUserId && existingServer.generatedForUserId !== userId) {
        await this.prisma.gameServer.update({ where: { id: existingServer.id }, data: { generatedForUserId: null } });
      }
      return {
        id: existingServer.id,
        ipAddress: existingServer.ipAddress,
        name: existingServer.name,
        type: existingServer.type,
        ownerId: existingServer.ownerId,
        networkId: existingServer.networkId,
      };
    }

    // 2. Try a faction server if applicable (permanent ones only)
    if (mission.factionId) {
      const factionServer = await this.prisma.gameServer.findFirst({
        where: { AND: [permanent, { factionId: mission.factionId }] },
        orderBy: { encryptionLevel: "asc" },
      });

      if (factionServer) {
        if (factionServer.generatedForUserId && factionServer.generatedForUserId !== userId) {
          await this.prisma.gameServer.update({ where: { id: factionServer.id }, data: { generatedForUserId: null } });
        }
        return {
          id: factionServer.id,
          ipAddress: factionServer.ipAddress,
          name: factionServer.name,
          type: factionServer.type,
          ownerId: factionServer.ownerId,
          networkId: factionServer.networkId,
        };
      }
    }

    // 3. Create a new server — recorded as made for this player
    return this.createMissionTargetServer(mission, targetType, userId);
  }

  /**
   * Remove everything generated for a player who no longer exists: planted
   * files, and target servers made for them that nothing else uses (another
   * mission targets it, or a key fragment sits on it: kept, attribution
   * cleared). For generation that outlived its player.
   */
  public async discardAllGeneratedFor(userId: string): Promise<void> {
    await this.prisma.fileSystemNode.deleteMany({ where: { generatedForUserId: userId } });
    const servers = await this.prisma.gameServer.findMany({
      where: { generatedForUserId: userId, isPlayerHome: false },
      select: { id: true },
    });
    for (const { id } of servers) {
      const [targeted, fragments] = await Promise.all([
        this.prisma.mission.count({ where: { targetServerId: id } }),
        this.prisma.keyFragment.count({ where: { sourceId: id } }),
      ]);
      if (targeted > 0 || fragments > 0) {
        await this.prisma.gameServer.update({ where: { id }, data: { generatedForUserId: null } });
        continue;
      }
      await this.prisma.hackLog.deleteMany({ where: { targetServerId: id } });
      await this.prisma.gameServer.delete({ where: { id } });
    }
  }

  /**
   * Undo a provisioning whose mission was never saved.
   *
   * Provisioning runs BEFORE the mission row is written, so a failed write
   * stranded what it made: the planted files, and a server created for the
   * mission. Removes only what was made for this player: a reused world
   * server, one another mission targets, or one a key fragment sits on stays.
   */
  public async discardProvision(result: MissionProvisionResult, userId: string | null): Promise<void> {
    await this.prisma.fileSystemNode.deleteMany({
      where: { id: { in: result.plantedFileIds }, generatedForUserId: userId },
    });
    // SEED1a: a faction-wide mission's target carries no player id, like every
    // shared server — only one BUILT for this mission may go.
    if (!result.createdTargetServer) return;
    const server = await this.prisma.gameServer.findUnique({
      where: { id: result.targetServerId },
      select: { generatedForUserId: true },
    });
    if (server?.generatedForUserId !== userId) return;
    const [targeted, fragments] = await Promise.all([
      this.prisma.mission.count({ where: { targetServerId: result.targetServerId } }),
      this.prisma.keyFragment.count({ where: { sourceId: result.targetServerId } }),
    ]);
    if (targeted > 0 || fragments > 0) return;
    await this.prisma.hackLog.deleteMany({ where: { targetServerId: result.targetServerId } });
    await this.prisma.gameServer.delete({ where: { id: result.targetServerId } });
  }

  /**
   * Infer what server type a mission should target based on its type and objectives.
   */
  private inferTargetServerType(mission: {
    type: string;
    difficulty: number;
    objectives: Array<{ type: string; metadata?: Record<string, unknown> }>;
  }): string {
    // Check if any objective specifies a serverType
    for (const obj of mission.objectives) {
      const meta = obj.metadata as Record<string, unknown> | undefined;
      if (meta?.serverType && typeof meta.serverType === "string") {
        return meta.serverType;
      }
    }

    // Infer from mission difficulty
    if (mission.difficulty >= 8) return "government";
    if (mission.difficulty >= 5) return "corporate";
    if (mission.difficulty >= 3) return "underground";
    return "corporate"; // Default
  }

  /**
   * Create a brand new server as a mission target.
   */
  private async createMissionTargetServer(
    mission: { type: string; difficulty: number; factionId?: string; targetName?: string; targetRole?: string },
    serverTypeIn: string,
    userId: string | null,
  ): Promise<{
    id: string;
    ipAddress: string;
    name: string;
    type: string;
    ownerId: string | null;
    networkId?: string | null;
    created: true;
  } | null> {
    try {
      const { getService } = await import("../di/container");
      const growth = getService<WorldGrowthService>(WORLD_GROWTH_SERVICE);

      // P0-4: `difficulty * 10` produced encryptionLevel 10-100, but G4 made
      // `requiredLevel = encryptionLevel * LEVEL_PER_ENCRYPTION` (=2), so a
      // DIFFICULTY-1 mission provisioned a target needing player level 20 —
      // 36,100 XP — and answered "Insufficient level" forever. G4 was calibrated
      // against seed.ts, where nothing exceeds 5, and never against this writer.
      //
      // Map difficulty 1-10 onto the 0-5 band the seeded world actually uses, so
      // the hardest generated target needs level 10 rather than level 200.
      const encryptionLevel = missionTargetEncryption(mission.difficulty);

      // SEED1a: through WorldGrowthService — the target is placed IN the world
      // (a network of its zone, an address in its range, a role, a link to the
      // gateway). It used to get none of these: `connect` requires a direct
      // link, so a created target could not be reached at all. The owner
      // (P0-3: `hack` refuses ownerless targets) is resolved there too.
      const result = await growth.materializeServer({
        origin: "mission_target",
        reason: `${mission.type} mission (difficulty ${mission.difficulty})`,
        ...(mission.targetName ? { name: mission.targetName } : { name: this.generateServerName(serverTypeIn, mission.factionId) }),
        type: serverTypeIn,
        role: mission.targetRole ?? missionTargetRole(mission.type),
        factionId: mission.factionId ?? null,
        encryptionLevel,
        maxConnections: 10 + mission.difficulty * 2,
        // Who it was made for (provenance: a test account's cleanup removes
        // what was made for it).
        generatedForUserId: userId,
      });
      if (!result.created) throw new Error(`mission target not created: ${result.reason}`);
      const server = result.server;

      this.logger.info(
        {
          serverId: server.id,
          serverIp: server.ipAddress,
          serverName: server.name,
          serverType: server.type,
          forMissionType: mission.type,
        },
        "Created mission target server",
      );

      return {
        id: server.id,
        ipAddress: server.ipAddress,
        name: server.name,
        type: server.type,
        ownerId: server.ownerId,
        networkId: server.networkId,
        created: true as const,
      };
    } catch (error) {
      this.logger.error(
        { err: error },
        "Failed to create mission target server",
      );
      return null;
    }
  }

  /**
   * Generate a thematic server name based on type.
   */
  private generateServerName(serverType: string, _factionId?: string): string {
    const names: Record<string, string[]> = {
      corporate: [
        "DataVault Systems",
        "NexGen Analytics",
        "Pinnacle Financial",
        "Helix Biotech",
        "Quantum Dynamics R&D",
        "Sterling Capital",
        "Apex Logistics",
        "Meridian Consulting",
        "Obsidian Technologies",
        "Prism Data Solutions",
      ],
      government: [
        "GOV-RELAY-ALPHA",
        "CENTCOM-NODE-7",
        "Federal Records Archive",
        "Cyber Defense Station",
        "Intelligence Hub BRAVO",
        "DOD-SIGINT-3",
        "Homeland Security Portal",
        "Joint Operations Center",
        "NSA Listening Post",
        "CERT Response Server",
      ],
      underground: [
        "Shadow Relay",
        "Ghost Market",
        "Dead Drop Station",
        "Null Router",
        "Zero Day Hub",
        "Dark Pool Exchange",
        "Phantom Node",
        "Whisper Network",
        "The Crypt",
        "Black Market Terminal",
      ],
    };

    const pool = names[serverType] || names.corporate!;
    return pool[Math.floor(Math.random() * pool.length)]!;
  }

  /**
   * Plant mission-specific files on the target server.
   */
  private async plantMissionFiles(
    serverId: string,
    ownerId: string,
    mission: {
      title: string;
      description: string;
      objectives: Array<{ type: string }>;
    },
    userId: string | null,
  ): Promise<PlantedMissionFile[]> {
    const planted: PlantedMissionFile[] = [];

    // Determine which objective types need files
    const fileObjectiveTypes = new Set([
      "steal",
      "steal_count",
      "delete_file",
      "download_file",
      "upload_file",
      // SEED1a: exfiltration needs a file to exfiltrate; it was left out, so
      // the static fallback planted none and the objective bound no file.
      "exfiltrate_data",
    ]);
    const hasFileObjectives = mission.objectives.some((o) =>
      fileObjectiveTypes.has(o.type),
    );

    // Get the server info for AI prompt context
    const server = await this.prisma.gameServer.findUnique({
      where: { id: serverId },
    });
    if (!server) return planted;

    // Try AI generation for mission files
    let missionFiles: Array<PlannedFile & { purpose: string }> = [];
    try {
      missionFiles = await this.generateMissionFilesWithAI(
        mission,
        server.type,
        server.name,
      );
    } catch {
      // AI failed, use static fallback
    }

    // Fallback: generate static mission files if AI didn't produce any
    if (missionFiles.length === 0) {
      missionFiles = this.generateStaticMissionFiles(
        mission,
        hasFileObjectives,
      );
    }

    // Plant the files
    const { getService } = await import("../di/container");
    const fileService = getService<FileService>(FILE_SERVICE);

    // SYSTEM writes (fileService.createFileSystem): planting is the game
    // writing onto its own NPC servers, not a player creating a file.
    const createdBy = ownerId === "system" ? null : ownerId;
    for (const file of missionFiles) {
      try {
        // Target servers are SHARED (reused across players' missions), so a
        // planted path can already exist — another player's target. Plant
        // under a unique name then. This used to look the name up instead,
        // on ANY failure, and adopt whatever file had it: two players'
        // missions on one file, or a mission on a file nobody planted.
        let path = file.path;
        // isHidden only when set: unset, a dot-file is hidden by name, as before.
        const opts = { createdBy, encrypt: file.isEncrypted || false, generatedForUserId: userId, ...(file.isHidden ? { isHidden: true } : {}) };
        let result = await fileService.createFileSystem(serverId, path, file.content, opts);
        for (let attempt = 0; !result.created && result.reason === "exists" && attempt < 3; attempt++) {
          path = uniquePath(file.path);
          result = await fileService.createFileSystem(serverId, path, file.content, opts);
        }
        if (!result.created) {
          this.logger.warn({ path: file.path, reason: result.reason }, "Mission file not planted");
          continue;
        }
        planted.push({ path, nodeId: result.id, purpose: file.purpose });
      } catch (err) {
        this.logger.debug(
          { err, path: file.path },
          "Failed to plant mission file",
        );
      }
    }

    // GEN3: a decode objective decodes something that exists — an intercepted
    // transmission planted for this player.
    if (mission.objectives.some((o) => o.type === "decode_content")) {
      const t = await this.plantTransmission(serverId, createdBy, userId);
      if (t) planted.push(t);
    }

    return planted;
  }

  /**
   * Try generating mission files via AI.
   */
  private async generateMissionFilesWithAI(
    mission: {
      title: string;
      description: string;
      objectives: Array<{ type: string }>;
    },
    serverType: string,
    serverName: string,
  ): Promise<Array<PlannedFile & { purpose: string }>> {
    if (!this.aiService) {
      this.logger.warn(
        "AIService not available, skipping AI mission file generation",
      );
      return [];
    }
    const aiService = this.aiService;

    const objectiveTypes = mission.objectives.map((o) => o.type);
    const prompt = buildMissionFilesPrompt(
      mission.title,
      mission.description,
      objectiveTypes,
      serverType,
      serverName,
    );

    // GEN1: files planted for a mission are the mission's cost.
    const result = await withAiKind("missions", () => aiService.generateResponse(
      prompt,
      MISSION_FILES_SYSTEM_PROMPT,
    ));

    if (!result.success) return [];

    const validateMissionFiles = (parsed: any): Array<PlannedFile & { purpose: string }> | null => {
      if (!parsed || typeof parsed !== "object") return null;
      if (!Array.isArray(parsed.files) || parsed.files.length === 0) return null;
      const files = parsed.files
        .filter(
          (f: any) =>
            typeof f.path === "string" &&
            f.path.startsWith("/") &&
            typeof f.content === "string" &&
            typeof f.purpose === "string",
        )
        .map((f: any) => ({
          path: f.path,
          content: String(f.content).slice(0, 2000),
          isHidden: Boolean(f.isHidden),
          isEncrypted: Boolean(f.isEncrypted),
          isProtected: false,
          purpose: f.purpose,
        }));
      return files.length > 0 ? files : null;
    };

    const validated = validateOrRetry(result.response, validateMissionFiles);
    return validated ?? [];
  }

  /**
   * Generate static mission files as a fallback.
   */
  private generateStaticMissionFiles(
    mission: { title: string; objectives: Array<{ type: string }> },
    hasFileObjectives: boolean,
  ): Array<PlannedFile & { purpose: string }> {
    const files: Array<PlannedFile & { purpose: string }> = [];
    const timestamp = new Date().toISOString().split("T")[0];

    if (hasFileObjectives) {
      // Create an objective target file
      files.push({
        path: "/data/.classified_intel.dat",
        content: [
          `CLASSIFIED DOCUMENT — ${timestamp}`,
          `Reference: ${mission.title}`,
          "",
          "CONTENTS: [ENCRYPTED PAYLOAD]",
          "AUTH: Level 4 clearance required",
          "STATUS: Active — do not distribute",
          "",
          ">> This file contains sensitive intelligence.",
          ">> Unauthorized access will trigger security protocols.",
        ].join("\n"),
        isHidden: true,
        purpose: "objective_target",
      });
    }

    // Always add evidence / breadcrumb files
    files.push({
      path: "/logs/security/recent_activity.log",
      content: [
        `[${timestamp} 03:14:22] AUTH admin — SUCCESS`,
        `[${timestamp} 03:15:01] FILE_ACCESS /data/.classified_intel.dat — admin`,
        `[${timestamp} 04:22:17] ANOMALY — unexpected outbound connection`,
        `[${timestamp} 04:22:19] ALERT — data exfiltration signature detected`,
        `[${timestamp} 04:23:00] LOCKDOWN — automated response engaged`,
      ].join("\n"),
      purpose: "breadcrumb",
    });

    files.push({
      path: "/tmp/.mission_notes.txt",
      content: [
        ">> Intercepted communication fragment <<",
        "",
        `Operation: ${mission.title}`,
        "Status: In progress",
        "Priority: HIGH",
        "",
        "Note: Check /data for the target files.",
        "The security logs may have useful timestamps.",
      ].join("\n"),
      isHidden: true,
      purpose: "objective_evidence",
    });

    return files;
  }
}

export default ServerContentService;
