/**
 * GEN1 (2026-12-23) — a world-level budget for AI generation, per content kind.
 *
 * Most players share one world; what it generates per hour is a world cost.
 * Each kind of content (utils/generationBudget.ts) has a cap per rolling hour
 * (AI_GENERATION_BUDGET_PER_HOUR); over it, the caller serves static content.
 *
 *   B-1  the budget: cap, rolling hour, refusals counted, snapshot
 *   B-2  the kind follows the work; unset is `unclassified`
 *   B-3  through AIService: over budget -> success:false WITHOUT reaching the
 *        model or taking a slot; other kinds unaffected; a cache hit is free;
 *        moderation is never budgeted; spent when the slot is held, so two
 *        waiters cannot both spend the last unit
 *   B-4  safeAI: over budget serves the fallback (never throws) and its retry
 *        is queued under the same kind
 *   B-5  retries: an exhausted kind's entries wait (attempts untouched)
 *        without blocking other kinds; a retry is charged to its own kind
 *   B-6  generation with no kind is charged to `unclassified` and its call
 *        site named on /health
 *   B-7  every AI call in src/ is classified — parsed, not grepped
 *
 * No AI is called (`fetch` is a fake); no database rows are written.
 * Run: npx tsx scripts/verify-gen1-generation-budget.ts
 */
import "reflect-metadata";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

let pass = 0, fail = 0;
function check(n: string, ok: boolean, d = "") {
  if (ok) { pass++; console.log(`  [PASS] ${n}${d ? ` — ${d}` : ""}`); }
  else { fail++; console.log(`  [FAIL] ${n}${d ? ` — ${d}` : ""}`); }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  console.log("\n=== GEN1 — world generation budget ===");
  const { GenerationBudget, GENERATION_KINDS, withAiKind, currentAiKind } = await import("../src/utils/generationBudget");
  const { AI_GENERATION_BUDGET_PER_HOUR } = await import("../src/config/gameBalance");
  const caps = (over: Partial<Record<string, number>>) => ({ ...AI_GENERATION_BUDGET_PER_HOUR, ...over }) as any;

  console.log("\nB-1 — the budget");
  {
    const H = 3_600_000, t0 = 1_000_000_000;
    const b = new GenerationBudget(caps({ forum: 2 }));
    check("two units spent", b.take("forum", t0) && b.take("forum", t0 + 1));
    check("the third is refused", !b.take("forum", t0 + 2) && !b.allows("forum", t0 + 2));
    check("other kinds are separate", b.allows("dialogue", t0 + 2));
    check("an hour after the FIRST unit, one is back (rolling, not a fixed hour)",
      !b.allows("forum", t0 + H - 1) && b.allows("forum", t0 + H) && b.take("forum", t0 + H) && !b.allows("forum", t0 + H));
    const snap = b.snapshot(t0 + H);
    check("snapshot: used / cap / refusals, for every kind",
      snap.forum.used === 2 && snap.forum.cap === 2 && snap.forum.denied === 1 &&
        GENERATION_KINDS.every((k) => typeof snap[k]?.cap === "number"), JSON.stringify(snap.forum));
    check("every kind has a cap in gameBalance", GENERATION_KINDS.every((k) => (AI_GENERATION_BUDGET_PER_HOUR as any)[k] > 0));
  }

  console.log("\nB-2 — the kind follows the work");
  {
    check("unset is `unclassified`", currentAiKind() === "unclassified");
    const seen: string[] = [];
    await withAiKind("forum", async () => {
      await sleep(1);
      seen.push(currentAiKind());
      await withAiKind("story", async () => { await sleep(1); seen.push(currentAiKind()); });
      seen.push(currentAiKind());
    });
    check("across awaits; inner overrides and ends", seen.join() === "forum,story,forum", seen.join());
  }

  // ── AIService with a fake model server ───────────────────────────────
  const loggerMod: any = await import("../src/logger");
  const baseLogger = loggerMod.default ?? loggerMod;
  const quiet: any = { ...baseLogger, info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, child: () => quiet };
  const { CacheService } = await import("../src/services/cacheService");
  const { AIService } = await import("../src/services/aiService");
  const { safeAI } = await import("../src/utils/safeExecute");
  const arrived: Array<{ label: string; kind: string }> = [];
  let hold = false;
  /** How the fake model fails: refused connection, an HTTP error, or an OK with no content. */
  type FailMode = "refused" | "5xx" | "junk";
  let failMode = null as FailMode | null;
  const held: Array<() => void> = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: { body?: string }) => {
    if (!String(url).endsWith("/api/chat") || !init?.body) return { ok: false, statusText: "harness", json: async () => ({}) };
    const body = JSON.parse(init.body);
    const user: string = body.messages.find((m: any) => m.role === "user")?.content ?? "";
    arrived.push({ label: user.split(" ")[0]!, kind: currentAiKind() });
    if (failMode === "refused") throw new TypeError("fetch failed (harness: connection refused)");
    if (failMode === "5xx") return { ok: false, statusText: "Bad Gateway", json: async () => ({}) };
    if (failMode === "junk") return { ok: true, statusText: "OK", json: async () => ({ message: { role: "assistant", content: "" }, done: true }) };
    if (hold) await new Promise<void>((r) => held.push(r));
    return { ok: true, statusText: "OK", json: async () => ({ message: { role: "assistant", content: '{"ok":true}' }, done: true }) };
  }) as any;
  const cache = new CacheService(quiet);
  const ai: any = new AIService(quiet, cache);
  ai.stopRetryQueue();
  let uniq = 0;
  const gen = (label: string, lane?: string) =>
    ai.generateResponse(`${label} ${++uniq} ${Date.now()}`, "sys", undefined, lane);
  const reached = (label: string) => arrived.filter((a) => a.label === label).length;

  try {
    console.log("\nB-3 — through AIService");
    {
      ai.budget = new GenerationBudget(caps({ forum: 2 }));
      const r1 = await withAiKind("forum", () => gen("forum"));
      const r2 = await withAiKind("forum", () => gen("forum"));
      const r3 = await withAiKind("forum", () => gen("forum"));
      check("within the cap: served", r1.success && r2.success);
      check("over it: success:false naming the budget, never a throw", !r3.success && /budget for forum/.test(r3.error ?? ""), r3.error);
      check("and the model was NOT called", reached("forum") === 2, `${reached("forum")} calls`);
      check("another kind is unaffected", (await withAiKind("dialogue", () => gen("dialogue"))).success);
      ai.budget = new GenerationBudget(caps({ forum: 1 }));
      const fresh = await withAiKind("forum", () => ai.generateResponse("cachedprompt x", "sys"));
      const cached = await withAiKind("forum", () => ai.generateResponse("cachedprompt x", "sys"));
      check("a cache hit is free (served after the last unit is spent)",
        fresh.success && cached.success && reached("cachedprompt") === 1 && !ai.budget.allows("forum"));
      const mod = await withAiKind("forum", () => gen("moderation", "moderation"));
      check("moderation is never budgeted (forum spent, a verdict still goes through)", mod.success && reached("moderation") === 1);
      check("/health shows it", ai.getMetrics().generationBudget.kinds.forum.used === 1 &&
        ai.getMetrics().generationBudget.kinds.forum.denied === 0, JSON.stringify(ai.getMetrics().generationBudget.kinds.forum));

      // Over budget never queues: with both slots busy, it answers at once.
      ai.budget = new GenerationBudget(caps({ forum: 0 }));
      hold = true;
      const busy = [withAiKind("dialogue", () => gen("busy")), withAiKind("dialogue", () => gen("busy"))];
      await sleep(20);
      const t = Date.now();
      const refused = await withAiKind("forum", () => gen("forum"));
      check("over budget is refused at once, without waiting for or taking a slot",
        !refused.success && Date.now() - t < 100 && ai.lanes.generation.queueDepth === 0, `${Date.now() - t}ms, queue ${ai.lanes.generation.queueDepth}`);

      // Spent when the slot is held: two waiters, one unit.
      ai.budget = new GenerationBudget(caps({ forum: 1 }));
      const waiting = [withAiKind("forum", () => gen("lastunit")), withAiKind("forum", () => gen("lastunit"))];
      await sleep(20);
      check("PRECONDITION: both waiters passed the early check and queued", ai.lanes.generation.queueDepth === 2,
        String(ai.lanes.generation.queueDepth));
      hold = false;
      while (held.length) { held.shift()!(); await sleep(10); }
      const res = await Promise.all([...busy, ...waiting]);
      const lu = res.slice(2);
      check("only one of them spends the last unit and reaches the model",
        reached("lastunit") === 1 && lu.filter((r: any) => r.success).length === 1 &&
          lu.some((r: any) => /budget for forum/.test(r.error ?? "")), `${reached("lastunit")} reached`);
      check("and no slot leaked", ai.lanes.generation.active === 0, String(ai.lanes.generation.active));
    }

    console.log("\nB-4 — safeAI");
    {
      ai.budget = new GenerationBudget(caps({ forum: 0 }));
      ai.retryQueue = [];
      let threw = false;
      const out = await safeAI({
        aiService: ai, kind: "forum", prompt: "safeai over budget", validate: (p: any) => p,
        fallback: { canned: true }, context: "harness", logger: quiet, retry: true,
      }).catch(() => { threw = true; return null; });
      check("over budget serves the fallback, no throw", !threw && (out as any)?.canned === true);
      check("its retry is queued under the same kind", ai.retryQueue.length === 1 && ai.retryQueue[0].kind === "forum",
        JSON.stringify(ai.retryQueue.map((r: any) => r.kind)));
      ai.budget = new GenerationBudget(caps({}));
      const n0 = arrived.length;
      await safeAI({
        aiService: ai, kind: "story", prompt: "safeai story", validate: (p: any) => p,
        fallback: {}, context: "harness", logger: quiet,
      });
      check("the call reaches the model as its kind", arrived.slice(n0).some((a) => a.label === "safeai" && a.kind === "story"));
    }

    console.log("\nB-5 — retries");
    {
      ai.budget = new GenerationBudget(caps({ forum: 0 }));
      ai.retryQueue = [];
      const done: string[] = [];
      withAiKind("forum", () => ai.queueForRetry("retryforum p", "sys", () => { done.push("forum"); }));
      withAiKind("dungeon", () => ai.queueForRetry("retrydungeon p", "sys", () => { done.push("dungeon"); }));
      await ai.processRetryLane("generation");
      const forumEntry = ai.retryQueue.find((r: any) => r.kind === "forum");
      check("an exhausted kind does not block the next kind", done.join() === "dungeon", done.join());
      check("the retry ran as its own kind", arrived.some((a) => a.label === "retrydungeon" && a.kind === "dungeon"));
      check("the exhausted kind's entry waits, attempts untouched", !!forumEntry && forumEntry.attempts === 0,
        JSON.stringify(forumEntry && { attempts: forumEntry.attempts }));
      await ai.processRetryLane("generation");
      check("and keeps waiting while the kind is spent", ai.retryQueue.length === 1 && forumEntry.attempts === 0);
      ai.budget = new GenerationBudget(caps({}));
      await ai.processRetryLane("generation");
      check("then runs once the kind has budget again", done.join() === "dungeon,forum" && ai.retryQueue.length === 0, done.join());
    }

    console.log("\nB-8 — a request the model never answered is not spent (Phase 8 review)");
    {
      // It was: take() before the call, no refund on failure, so an outage
      // spent the hour's budget with nothing generated. Each case retries
      // (fast errors back off 1s + 2s), so this block takes ~10s.
      while (held.length) held.shift()!();
      hold = false;
      ai.budget = new GenerationBudget(caps({ forum: 3 }));
      const used = () => ai.budget.snapshot().forum.used;
      const cases: Array<[FailMode, number]> = [["refused", 0], ["5xx", 0], ["junk", 1]];
      for (const [mode, kept] of cases) {
        const before = used();
        failMode = mode;
        let r: any;
        try { r = await withAiKind("forum", () => gen(`fail${mode}`)); } finally { failMode = null; }
        check(mode === "junk"
            ? "the model ANSWERED (HTTP OK, unusable content): the unit stays spent — it did the work"
            : `${mode}: success:false, and the unit is given back`,
          r?.success === false && used() - before === kept && reached(`fail${mode}`) >= 1,
          `${mode}: used ${before} -> ${used()}, ${reached(`fail${mode}`)} attempt(s)`);
      }
      // The refund removes THIS request's unit, not the newest: with another
      // spent after it, the survivor is the other one.
      ai.budget = new GenerationBudget(caps({ forum: 5 }));
      const t0 = 1_000_000, t1 = 1_000_500;
      ai.budget.take("forum", t0);
      ai.budget.take("forum", t1);
      ai.budget.refund("forum", t0);
      const left = ai.budget.spent.get("forum");
      check("refund drops the unit taken at that time, not the newest", JSON.stringify(left) === JSON.stringify([t1]), JSON.stringify(left));
      ai.budget.refund("forum", 42);
      check("…and a refund for a unit not held changes nothing", ai.budget.spent.get("forum").length === 1);
    }

    console.log("\nB-6 — unclassified");
    {
      ai.budget = new GenerationBudget(caps({}));
      await gen("nokind");
      const m = ai.getMetrics().generationBudget;
      check("charged to `unclassified`", m.kinds.unclassified.used === 1, JSON.stringify(m.kinds.unclassified));
      check("its call site is named on /health", m.unclassifiedCallers.some((c: string) => c.includes("verify-gen1-generation-budget")),
        JSON.stringify(m.unclassifiedCallers));
    }
  } finally {
    while (held.length) held.shift()!();
    globalThis.fetch = realFetch;
    ai.stopRetryQueue();
    clearInterval((cache as any).cleanupInterval);
  }

  console.log("\nB-7 — every AI call in src/ is classified");
  {
    // A call that reaches the model, or queues something that will, must sit
    // inside withAiKind(...) — or be safeAI/runAgentLoop, whose `kind` the
    // compiler requires. aiService.ts is the plumbing itself (its retry path
    // is B-5, its moderation lane is never budgeted). So is aiOutputValidator's
    // validateOrRetry: it queues only when its caller hands it an aiService,
    // and every such CALLER is checked here (the third-argument rule below).
    // src/scripts/ are manual CLI tools: a separate process, with its own
    // budget, serving no player.
    const root = new URL("../src", import.meta.url).pathname;
    const files: string[] = [];
    const walk = (d: string) => {
      for (const e of readdirSync(d)) {
        const p = join(d, e);
        if (statSync(p).isDirectory()) { if (e !== "scripts") walk(p); }
        else if (p.endsWith(".ts") && !p.endsWith("/services/aiService.ts") && !p.endsWith("/utils/aiOutputValidator.ts")) files.push(p);
      }
    };
    walk(root);
    const AI = new Set(["generateResponse", "generateOrThrow", "queueForRetry"]);
    const sites: string[] = [];
    const bare: string[] = [];
    for (const file of files) {
      const sf = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
      const visit = (node: ts.Node) => {
        if (ts.isCallExpression(node)) {
          // Unwrap `x.f!(...)` and `(x.f)(...)`: a `!` once hid safeAI's
          // own queueForRetry from this scan.
          let callee: ts.Expression = node.expression;
          while (ts.isNonNullExpression(callee) || ts.isParenthesizedExpression(callee)) callee = callee.expression;
          const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : ts.isIdentifier(callee) ? callee.text : "";
          const viaArg = name === "validateOrRetry" && node.arguments.length >= 3 &&
            !["null", "undefined"].includes(node.arguments[2]!.getText(sf));
          // `ai.generateOrThrow` as a method of an object literal type is not a call;
          // only calls through a receiver count (x.generateResponse(...)).
          if ((AI.has(name) && ts.isPropertyAccessExpression(callee)) || viaArg) {
            const where = `${file.slice(root.length + 1)}:${sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1}`;
            sites.push(where);
            let p: ts.Node | undefined = node.parent;
            let ok = false;
            while (p && !ok) {
              if (ts.isCallExpression(p) && ts.isIdentifier(p.expression) && p.expression.text === "withAiKind") ok = true;
              p = p.parent;
            }
            if (!ok) bare.push(where);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(sf);
    }
    check("PRECONDITION: the scan finds the AI call sites (and the known ones)",
      sites.length >= 14 && sites.filter((s) => s.startsWith("utils/safeExecute.ts")).length === 2 &&
        sites.some((s) => s.startsWith("services/aiAgentTools.ts")) && sites.some((s) => s.startsWith("services/darknetDiscoveryService.ts")),
      `${sites.length} sites: ${sites.join(" ")}`);
    check("every one is inside withAiKind", bare.length === 0, bare.join(", "));
  }

  console.log(`\n=== ${pass} PASS / ${fail} FAIL ===`);
  process.stdout.write("", () => process.exit(fail > 0 ? 1 : 0));
}

main().catch((e) => { console.error(e); process.exit(1); });
