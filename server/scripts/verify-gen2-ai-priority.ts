/**
 * GEN2 (2026-12-23) — priority classes on the generation lane.
 *
 * Two generation slots served everything first come, first served, so a scan
 * that pre-warmed six servers queued six jobs ahead of the player waiting for
 * mission offers. Generation is now served interactive > ambient > background
 * (utils/aiPriority.ts), and a full queue pushes out the least urgent waiter.
 *
 *   P-1  SlotPool order: by rank, FIFO within a rank
 *   P-2  a full queue: the newest least-urgent waiter yields to a more urgent
 *        newcomer; nobody yields to an equal or lower rank
 *   P-3  the class follows the await chain, fire-and-forget and timers; the
 *        default is ambient; an inner class overrides
 *   P-4  through AIService: with both slots busy, a player's request is served
 *        before the ambient and background requests queued ahead of it
 *   P-5  the entry points carry the right class: content jobs (URGENT ->
 *        interactive, else background, whatever the caller's class), retries,
 *        daily missions; the command-side wrappers
 *   P-6  the health metrics: waiters by class, and how many yielded
 *
 * No AI is called (`fetch` is a fake); no database rows are written.
 * Run: npx tsx scripts/verify-gen2-ai-priority.ts
 */
import "reflect-metadata";
import { readFileSync } from "node:fs";
import { stripComments } from "./lib/strip-comments";

let pass = 0, fail = 0;
function check(n: string, ok: boolean, d = "") {
  if (ok) { pass++; console.log(`  [PASS] ${n}${d ? ` — ${d}` : ""}`); }
  else { fail++; console.log(`  [FAIL] ${n}${d ? ` — ${d}` : ""}`); }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const src = (rel: string) => stripComments(readFileSync(new URL(rel, import.meta.url).pathname, "utf8"));

async function main() {
  console.log("\n=== GEN2 — priority classes on the generation lane ===");
  const { SlotPool } = await import("../src/utils/slotPool");
  const { withAiPriority, currentAiPriority, AI_PRIORITY_RANK } = await import("../src/utils/aiPriority");
  const [I, A, B] = [AI_PRIORITY_RANK.interactive, AI_PRIORITY_RANK.ambient, AI_PRIORITY_RANK.background];

  console.log("\nP-1 — order");
  {
    const pool = new SlotPool("t", 1, 10, 5_000);
    await pool.acquire(B); // holds the only slot
    const served: string[] = [];
    const wait = (label: string, rank: number) => pool.acquire(rank).then(() => { served.push(label); });
    const ps = [wait("bg1", B), wait("amb1", A), wait("bg2", B), wait("int1", I), wait("amb2", A), wait("int2", I)];
    await sleep(5);
    for (let i = 0; i < ps.length; i++) { pool.release(); await sleep(2); }
    await Promise.all(ps);
    check("served by rank, first come first served within a rank",
      served.join() === "int1,int2,amb1,amb2,bg1,bg2", served.join());
  }

  console.log("\nP-2 — a full queue");
  {
    const pool = new SlotPool("t", 1, 3, 5_000);
    await pool.acquire(A);
    const outcome: Record<string, string> = {};
    const wait = (label: string, rank: number) =>
      pool.acquire(rank).then(() => { outcome[label] = "served"; }, (e: Error) => { outcome[label] = e.message; });
    const ps = [wait("amb", A), wait("bg-old", B), wait("bg-new", B)];
    await sleep(5);
    ps.push(wait("int", I));
    await sleep(5);
    check("the NEWEST least-urgent waiter yields to a player",
      /yielded to higher-priority/.test(outcome["bg-new"] ?? "") && outcome["bg-old"] === undefined, JSON.stringify(outcome));
    check("and is counted", pool.yielded === 1, String(pool.yielded));
    let threw = "";
    try { await pool.acquire(B); } catch (e) { threw = (e as Error).message; }
    check("background does not push out an equal rank", /queue full/.test(threw), threw);
    ps.push(wait("amb2", A));
    await sleep(5);
    check("ambient pushes out the remaining background", /yielded/.test(outcome["bg-old"] ?? ""), JSON.stringify(outcome));
    threw = "";
    try { await pool.acquire(A); } catch (e) { threw = (e as Error).message; }
    check("nobody yields to an equal rank (ambient vs ambient)", /queue full/.test(threw), threw);
    for (let i = 0; i < 4; i++) { pool.release(); await sleep(2); }
    await Promise.all(ps);
    check("the rest are served", outcome.int === "served" && outcome.amb === "served" && outcome.amb2 === "served",
      JSON.stringify(outcome));
    check("a yielded waiter left nothing behind", pool.queueDepth === 0 && pool.active <= 1, `${pool.queueDepth}/${pool.active}`);

    const short = new SlotPool("t", 1, 3, 30);
    await short.acquire(I);
    let timedOut = "";
    await short.acquire(B).catch((e: Error) => { timedOut = e.message; });
    check("a waiter still times out (and leaves the queue)", /timed out/.test(timedOut) && short.queueDepth === 0, timedOut);
  }

  console.log("\nP-3 — the class follows the work");
  {
    check("the default is ambient", currentAiPriority() === "ambient");
    const seen: string[] = [];
    await withAiPriority("interactive", async () => {
      await sleep(1);
      seen.push(currentAiPriority());
      void (async () => { await sleep(5); seen.push(`ff:${currentAiPriority()}`); })();
      setTimeout(() => seen.push(`timer:${currentAiPriority()}`), 1);
      await withAiPriority("background", async () => { await sleep(1); seen.push(`inner:${currentAiPriority()}`); });
      seen.push(`after:${currentAiPriority()}`);
    });
    await sleep(20);
    // What each step SEES, not the order the timers happen to fire in.
    check("across awaits, fire-and-forget and timers; an inner class overrides and ends",
      [...seen].sort().join() === ["interactive", "inner:background", "after:interactive", "timer:interactive", "ff:interactive"].sort().join(),
      seen.join());
    check("and does not leak out", currentAiPriority() === "ambient");
  }

  // ── AIService with a fake model server ───────────────────────────────
  const loggerMod: any = await import("../src/logger");
  const baseLogger = loggerMod.default ?? loggerMod;
  const quiet: any = { ...baseLogger, info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, child: () => quiet };
  const { CacheService } = await import("../src/services/cacheService");
  const { AIService } = await import("../src/services/aiService");
  const arrived: Array<{ label: string; cls: string }> = [];
  const held: Array<() => void> = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: { body?: string }) => {
    if (!String(url).endsWith("/api/chat") || !init?.body) return { ok: false, statusText: "harness", json: async () => ({}) };
    const body = JSON.parse(init.body);
    const user: string = body.messages.find((m: any) => m.role === "user")?.content ?? "";
    arrived.push({ label: user.split(" ")[0]!, cls: currentAiPriority() });
    await new Promise<void>((r) => held.push(r));
    return { ok: true, statusText: "OK", json: async () => ({ message: { role: "assistant", content: "ok" }, done: true }) };
  }) as any;
  const cache = new CacheService(quiet);
  const ai: any = new AIService(quiet, cache);
  // GEN1: this harness is about lanes, not the world budget — its generation
  // calls carry no kind and would hit the small `unclassified` cap. The budget
  // has its own harness (verify-gen1-generation-budget).
  {
    const { GenerationBudget, GENERATION_KINDS } = await import("../src/utils/generationBudget");
    ai.budget = new GenerationBudget(Object.fromEntries(GENERATION_KINDS.map((k) => [k, 1e9])) as any);
  }
  ai.stopRetryQueue();
  let uniq = 0;
  const gen = (label: string) => ai.generateResponse(`${label} ${++uniq} ${Date.now()}`, "You write files.");
  const releaseOne = async () => { held.shift()?.(); await sleep(10); };

  try {
    console.log("\nP-4 — through AIService");
    {
      const busy = [gen("busy1"), gen("busy2")]; // ambient, take both slots
      await sleep(20);
      const queued = [
        withAiPriority("background", () => gen("prewarm")),
        gen("persona"),
        withAiPriority("background", () => gen("retry")),
        withAiPriority("interactive", () => gen("player")),
      ];
      await sleep(20);
      check("PRECONDITION: both slots busy, four waiting", ai.lanes.generation.active === 2 && ai.lanes.generation.queueDepth === 4,
        `${ai.lanes.generation.active}/${ai.lanes.generation.queueDepth}`);
      const m = ai.getMetrics().generationLane;
      check("P-6: /health shows the waiters by class",
        m.queuedByPriority.interactive === 1 && m.queuedByPriority.ambient === 1 && m.queuedByPriority.background === 2,
        JSON.stringify(m));
      for (let i = 0; i < 6; i++) await releaseOne();
      await Promise.all([...busy, ...queued]);
      const order = arrived.slice(2).map((a) => a.label).join();
      check("the player is served first, then the world, then pre-warm and retries",
        order === "player,persona,prewarm,retry", order);
      check("the class reached the request", arrived.find((a) => a.label === "player")?.cls === "interactive");
    }

    console.log("\nP-5 — entry points");
    {
      // Retries run as background.
      arrived.length = 0;
      ai.retryQueue = [];
      ai.queueForRetry(`retryentry ${Date.now()}`, "You write files.", () => {});
      const loop = withAiPriority("interactive", () => ai.processRetryLane("generation"));
      for (let t = Date.now(); arrived.length === 0 && Date.now() - t < 2_000; ) await sleep(5);
      await releaseOne();
      await loop;
      check("a generation retry runs as background (even from an interactive caller)",
        arrived[0]?.cls === "background", JSON.stringify(arrived[0]));
    }
  } finally {
    while (held.length) held.shift()!();
    globalThis.fetch = realFetch;
    ai.stopRetryQueue();
    clearInterval((cache as any).cleanupInterval);
  }

  {
    // Content jobs: the class comes from the job, not from whoever ticked.
    const { ContentQueueService } = await import("../src/services/contentQueueService");
    const fakePrisma: any = { contentJob: { update: async () => ({}), deleteMany: async () => ({}) } };
    const io: any = { to: () => ({ emit() {} }) };
    const q: any = new ContentQueueService(fakePrisma, quiet, io);
    const seen: Record<string, string> = {};
    q.setServerContentService({ provisionServerContent: async (id: string) => { seen[id] = currentAiPriority(); } });
    q.lastCleanupAt = Date.now();
    const job = (id: string, priority: number) => ({
      id: `job-${id}`, serverId: id, priority, status: "pending", attempts: 0, maxAttempts: 3,
      options: {}, requestedBy: null, createdAt: new Date(0), waiters: [],
    });
    q.queue = [job("urgent", 1)];
    await withAiPriority("background", () => q.tick());
    q.queue = [job("normal", 5)];
    q.lastJobCompletedAt = 0;
    await withAiPriority("interactive", () => q.tick());
    q.queue = [job("low", 10)];
    q.lastJobCompletedAt = 0;
    await q.tick();
    check("an URGENT content job (a player connecting) runs interactive, even ticked from background",
      seen.urgent === "interactive", JSON.stringify(seen));
    check("a NORMAL job (scan pre-warm) runs background, even ticked from an interactive caller",
      seen.normal === "background", JSON.stringify(seen));
    check("a LOW job (boot batch) runs background", seen.low === "background", JSON.stringify(seen));
  }

  {
    const { MissionGeneratorService } = await import("../src/services/missionGenerator");
    const g: any = Object.create(MissionGeneratorService.prototype);
    let cls = "";
    g.logger = quiet;
    g.generateMissionsForPlayer = async () => { cls = currentAiPriority(); return []; };
    const { db } = await import("../src/database/client");
    const realFind = db.client.user.findMany;
    (db.client.user as any).findMany = async () => [{ id: "gen2-fixture" }];
    try {
      await withAiPriority("interactive", () => g.generateDailyMissions());
    } finally {
      (db.client.user as any).findMany = realFind;
    }
    check("daily missions run background", cls === "background", cls);
  }

  {
    const missions = src("../src/services/commandModules/missionCommands.ts");
    const messages = src("../src/services/messageService.ts");
    const fragments = src("../src/services/commandModules/fragmentCommands.ts");
    const refs = src("../src/services/referenceValidationService.ts");
    check("`missions` drafts a player's offers as interactive",
      /withAiPriority\("interactive", \(\) => missionGenerator\.generateMissionsForPlayer\(/.test(missions));
    check("an NPC's reply to a player's mail is interactive",
      /withAiPriority\("interactive", \(\) =>\s*this\.generatePersonaReply\(/.test(messages));
    check("key.contact is interactive", /withAiPriority\("interactive", \(\) =>\s*withAiKind\("dialogue", \(\) =>\s*aiService\.generateResponse\(/.test(fragments));
    check("AI-drafted server names are background",
      /withAiPriority\("background", \(\) => this\.growReferencedServer\(/.test(refs));
  }

  console.log(`\n=== ${pass} PASS / ${fail} FAIL ===`);
  process.stdout.write("", () => process.exit(fail > 0 ? 1 : 0));
}

main().catch((e) => { console.error(e); process.exit(1); });
