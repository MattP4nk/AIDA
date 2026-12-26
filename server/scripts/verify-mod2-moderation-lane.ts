/**
 * MOD2 (2026-12-23) — moderation on its own AI lane.
 *
 * Every AI call shared two slots: NPC replies, content generation, mission
 * briefings and the moderation that gates every chat message. A burst of
 * generation held a message send behind the whole queue; past the 10s delivery
 * bound it published unmoderated and queued a second call. Moderation now has
 * its own slot pool and its own model (AI_MODERATION_MODEL), and its re-checks
 * retry on their own loop.
 *
 *   ML-1  routing: moderation calls the moderation model, cold (temperature
 *         0); generation calls AI_MODEL; the cache does not cross models
 *   ML-2  a SATURATED generation lane does not delay a moderation verdict
 *   ML-3  a queued re-check runs on the moderation lane while generation is
 *         saturated AND a generation retry is in flight
 *   ML-4  the MOD1 triage audit runs on the moderation lane
 *   ML-5  a full lane is a failed request (success=false), not a throw past
 *         callers that only check `success`
 *   ML-6  load reporting: getLoad() is the generation lane only (persona mail
 *         defers on it); /health shows the moderation lane on its own
 *
 * No AI is called: `fetch` is replaced by a fake model server. Generation
 * requests are held open until released; moderation answers at once. A
 * private AIService is constructed with its own environment. No database.
 * Run: npx tsx scripts/verify-mod2-moderation-lane.ts
 */
import "reflect-metadata";
import { keyed } from "./lib/moderation-reply";

let pass = 0, fail = 0;
function check(n: string, ok: boolean, d = "") {
  if (ok) { pass++; console.log(`  [PASS] ${n}${d ? ` — ${d}` : ""}`); }
  else { fail++; console.log(`  [FAIL] ${n}${d ? ` — ${d}` : ""}`); }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const MOD_MODEL = "mod2-fixture-model";

type Call = { model: string; temperature: number; system: string; user: string };

async function main() {
  console.log("\n=== MOD2 — moderation on its own lane ===");
  process.env.AI_MODERATION_MODEL = MOD_MODEL;
  delete process.env.AI_MODERATION_CONCURRENCY;
  process.env.AI_MODERATION_API = "chat"; // the fake answers /api/chat only

  const loggerMod: any = await import("../src/logger");
  const baseLogger = loggerMod.default ?? loggerMod;
  const quietLogger: any = { ...baseLogger, info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, child: () => quietLogger };
  const { CacheService } = await import("../src/services/cacheService");
  const { AIService } = await import("../src/services/aiService");

  // ── The fake model server ─────────────────────────────────────────────
  const calls: Call[] = [];
  const held: Array<() => void> = [];
  const realFetch = globalThis.fetch;
  const reply = (content: string) => ({
    ok: true, statusText: "OK",
    json: async () => ({ model: "x", created_at: "", done: true, message: { role: "assistant", content } }),
  });
  globalThis.fetch = (async (url: string, init?: { body?: string }) => {
    if (!String(url).endsWith("/api/chat") || !init?.body) return { ok: false, statusText: "Not Found", json: async () => ({}) };
    const body = JSON.parse(init.body);
    const system = body.messages.find((m: any) => m.role === "system")?.content ?? "";
    const user = body.messages.find((m: any) => m.role === "user")?.content ?? "";
    calls.push({ model: body.model, temperature: body.options?.temperature, system, user });
    // A real moderation prompt names its verdict key; the cache probe below
    // only borrows the prefix, so its reply stays as written.
    if (system.startsWith("You moderate messages")) {
      const verdict = '{"safe": true, "reason": null}';
      return reply(/Use exactly the key/.test(system) ? keyed(system, verdict) : verdict);
    }
    // Generation: held open until the harness releases it.
    await new Promise<void>((resolve) => held.push(resolve));
    return reply("generated text");
  }) as any;
  const releaseAll = () => { while (held.length) held.shift()!(); };
  /** Release held generation until every promise settles (queued ones reach the server as slots free). */
  const drain = async (ps: Array<Promise<unknown>>) => {
    let done = false;
    const all = Promise.allSettled(ps).then((r) => { done = true; return r; });
    for (let t = Date.now(); !done && Date.now() - t < 10_000; ) { releaseAll(); await sleep(5); }
    if (!done) throw new Error("generation requests never settled — the harness's own drain is broken");
    return all;
  };

  const cache = new CacheService(quietLogger);
  const ai: any = new AIService(quietLogger, cache);
  // GEN1: this harness is about lanes, not the world budget — its generation
  // calls carry no kind and would hit the small `unclassified` cap. The budget
  // has its own harness (verify-gen1-generation-budget).
  {
    const { GenerationBudget, GENERATION_KINDS } = await import("../src/utils/generationBudget");
    ai.budget = new GenerationBudget(Object.fromEntries(GENERATION_KINDS.map((k) => [k, 1e9])) as any);
  }
  ai.stopRetryQueue(); // the harness drives the loops by hand
  const genModel: string = ai.laneModel.generation;
  let uniq = 0;
  const u = (s: string) => `${s} #${++uniq} ${Date.now()}`;

  try {
    check("PRECONDITION: the moderation model differs from the generation model",
      ai.laneModel.moderation === MOD_MODEL && genModel !== MOD_MODEL, `${genModel} / ${ai.laneModel.moderation}`);

    console.log("\nML-1 — routing");
    {
      calls.length = 0;
      const r = await ai.moderate(u("is this fine"));
      const mc = calls.at(-1);
      check("moderation calls the moderation model", r.verdict === "safe" && mc?.model === MOD_MODEL, `${mc?.model} → ${r.verdict}`);
      check("cold: temperature 0", mc?.temperature === 0, String(mc?.temperature));

      calls.length = 0;
      const g = ai.generateResponse(u("write a file"), "You write files.");
      await drain([g]);
      const gr = await g;
      const gc = calls.at(-1);
      check("generation calls AI_MODEL", gr.success && gc?.model === genModel, `${gc?.model}`);
      check("at its usual temperature", gc?.temperature === 0.7, String(gc?.temperature));

      // The cache key carries the model: one lane's answer is not the other's.
      calls.length = 0;
      const p = u("same prompt");
      await ai.generateResponse(p, "You moderate messages (cache probe)", undefined, "moderation");
      const pending = ai.generateResponse(p, "You moderate messages (cache probe)", undefined, "generation");
      await drain([pending]);
      check("the same prompt on the other lane is a new call, not a cache hit", calls.length === 2, `${calls.length} calls`);
    }

    console.log("\nML-2 — a saturated generation lane does not delay moderation");
    {
      calls.length = 0;
      const gen = Array.from({ length: 7 }, (_, i) => ai.generateResponse(u(`bulk ${i}`), "You write files."));
      await sleep(30);
      const load = ai.getLoad();
      check("PRECONDITION: generation is saturated (2 running, 5 waiting)",
        load.activeRequests === 2 && load.queueDepth === 5, JSON.stringify(load));

      const t = Date.now();
      const r = await ai.moderateForDelivery(u("hey, team up later?"), 2_000);
      const ms = Date.now() - t;
      check("the verdict arrives", r.verdict === "safe", `${r.verdict}${r.reason ? ` (${r.reason})` : ""}`);
      check("promptly, while generation is still saturated", ms < 500 && ai.getLoad().queueDepth === 5, `${ms}ms`);

      await drain(gen);
      const results = await Promise.all(gen);
      check("the generation backlog still completes", results.every((x: any) => x.success), `${results.filter((x: any) => x.success).length}/7`);
    }

    console.log("\nML-3 — re-checks retry on the moderation lane");
    {
      ai.retryQueue = [];
      const gen = Array.from({ length: 4 }, (_, i) => ai.generateResponse(u(`busy ${i}`), "You write files."));
      // A generation retry entry, in flight and held open.
      ai.queueForRetry(u("generation retry"), "You write files.", () => {});
      const genLoop = ai.processRetryLane("generation");
      await sleep(30);
      check("PRECONDITION: a generation retry is in flight", ai.inFlightRetry !== null);

      let verdict: string | undefined;
      ai.queueModerationRecheck(u("published without a verdict"), (v: any) => { verdict = v.verdict; }, async () => {});
      for (let t = Date.now(); !ai.retryQueue.some((r: any) => r.critical) && Date.now() - t < 2_000; ) await sleep(10);
      check("PRECONDITION: the re-check is queued", ai.retryQueue.some((r: any) => r.critical));

      calls.length = 0;
      const t = Date.now();
      await ai.processRetryLane("moderation");
      check("the re-check got its verdict while generation was busy", verdict === "safe", `${verdict} in ${Date.now() - t}ms`);
      check("from the moderation model", calls.some((c) => c.model === MOD_MODEL && c.system.startsWith("You moderate")));
      check("the generation retry is still in flight (it was not waited for)", ai.inFlightRetry !== null);

      await drain([...gen, genLoop]);
    }

    console.log("\nML-4 — the MOD1 triage audit runs on the moderation lane");
    {
      calls.length = 0;
      await ai.auditTriagedContent(u("meet at the gateway"), async () => {}, async () => {});
      check("one call, to the moderation model", calls.length === 1 && calls[0]!.model === MOD_MODEL,
        calls.map((c) => c.model).join(","));
    }

    console.log("\nML-5 — a full lane fails the request, it does not throw");
    {
      const gen = Array.from({ length: 2 + 30 }, (_, i) => ai.generateResponse(u(`fill ${i}`), "You write files."));
      await sleep(30);
      check("PRECONDITION: the generation lane and its queue are full",
        ai.getLoad().activeRequests === 2 && ai.getLoad().queueDepth === 30, JSON.stringify(ai.getLoad()));
      let threw: unknown = null;
      let r: any;
      try { r = await ai.generateResponse(u("one too many"), "You write files."); } catch (e) { threw = e; }
      check("no throw past the caller (was: \"AI service queue full\" thrown)", threw === null, String(threw));
      check("success=false, naming the full queue", r?.success === false && /queue full/.test(r?.error ?? ""), r?.error);
      check("the failed acquire did not leak a slot", ai.getLoad().activeRequests === 2, JSON.stringify(ai.getLoad()));

      const m = await ai.moderateForDelivery(u("still moderating?"), 2_000);
      check("and moderation is unaffected by the full generation lane", m.verdict === "safe", m.verdict);

      await drain(gen);
      check("every slot is returned afterwards", ai.getLoad().activeRequests === 0 && ai.lanes.moderation.active === 0,
        `${ai.getLoad().activeRequests} / ${ai.lanes.moderation.active}`);
    }

    console.log("\nML-6 — load reporting");
    {
      const metrics = ai.getMetrics();
      check("/health shows the moderation lane on its own",
        metrics.moderationLane?.model === MOD_MODEL && metrics.moderationLane?.slots === 2
        && typeof metrics.moderationLane?.queueDepth === "number", JSON.stringify(metrics.moderationLane));
      // Persona mail defers on getLoad().saturation: moderation must not count.
      ai.lanes.moderation.active = 2; // simulate a busy moderation lane
      check("getLoad() is the generation lane only", ai.getLoad().saturation === 0 && ai.getLoad().activeRequests === 0,
        JSON.stringify(ai.getLoad()));
      ai.lanes.moderation.active = 0;
    }
  } finally {
    releaseAll();
    globalThis.fetch = realFetch;
    ai.stopRetryQueue();
    (cache as any).cleanupInterval && clearInterval((cache as any).cleanupInterval);
  }

  console.log(`\n=== ${pass} PASS / ${fail} FAIL ===`);
  process.stdout.write("", () => process.exit(fail > 0 ? 1 : 0));
}

main().catch((e) => { console.error(e); process.exit(1); });
