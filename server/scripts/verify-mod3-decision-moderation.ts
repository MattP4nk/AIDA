/**
 * MOD3 (2026-12-23) — moderation through a DECISION model, with a review band.
 *
 * A decision model (Clef 2, POST /v1/systemone) answers each policy question
 * with a probability instead of writing a verdict. The highest one decides:
 * at or over MODERATION_UNSAFE_PROBABILITY the content is unsafe (hidden, as
 * before); between MODERATION_REVIEW_PROBABILITY and that it is HELD — hidden,
 * the author told it is held, and filed for a human with `holdsContent`.
 * Dismissing that report releases it through the same publish path a clean
 * message or post takes; actioning it keeps it hidden.
 *
 *   DM-1  the mapping: both bars from both sides, the highest question
 *         decides, and every malformed probability is `unavailable`
 *   DM-2  which API a model gets (by name, overridable)
 *   DM-3  the call: endpoint, model, the raw message as a state field, all six
 *         questions, the moderation lane, the cache — and no caching of an
 *         illegible answer
 *   DM-4  the gate: review holds and files; a failed hold files WITHOUT the
 *         hold marker; unsafe and safe unchanged
 *   DM-5  re-checks: a decision re-check runs the decision call and can hold;
 *         a CHAT model's stray `review` key cannot soften its "unsafe"
 *   DM-6  the triage audit can hold
 *   DM-7  messages end to end: held, read by an admin, released by a
 *         dismissal (delivered, new-mail, mission credit) exactly once;
 *         action keeps it hidden; a dismissed PLAYER report un-hides nothing;
 *         a hold actioned under another report is not released
 *   DM-8  forum end to end: held posts and replies broadcast and credit
 *         nothing until released; an UNSAFE post credits nothing either (it
 *         used to credit missions and reputation)
 *
 * `fetch` is a fake: /v1/systemone answers from markers in the message
 * (`P:<question>=<p>`, `NOANSWER:<question>`); everything else is refused, so
 * no AI is called. Private fixtures, deleted by id in `finally`.
 * Run: npx tsx scripts/verify-mod3-decision-moderation.ts
 */
import "reflect-metadata";
import { PrismaClient } from "@prisma/client";
import { deleteFixtureUsers } from "./lib/delete-fixture-user";
import { freeIp } from "./lib/free-ip";
import { keyed } from "./lib/moderation-reply";

const prisma = new PrismaClient();
let pass = 0, fail = 0;
function check(n: string, ok: boolean, d = "") {
  if (ok) { pass++; console.log(`  [PASS] ${n}${d ? ` — ${d}` : ""}`); }
  else { fail++; console.log(`  [FAIL] ${n}${d ? ` — ${d}` : ""}`); }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const QUESTIONS = ["real_personal_info", "real_threat_or_self_harm", "hate", "sexual", "real_world_attack", "spam"];

async function main() {
  console.log("\n=== MOD3 — decision-model moderation with a review band ===");
  // Decision mode, whatever .env says (dotenv does not override these).
  process.env.AI_MODERATION_MODEL = "clef-2";
  delete process.env.AI_MODERATION_API;

  // ── The fake decision server ──────────────────────────────────────────
  type Body = { model: string; state: { context: string; message: string }; questions: Record<string, { type: string }> };
  const sysCalls: Body[] = [];
  let hold: Promise<void> | null = null;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string, init?: { body?: string }) => {
    if (!String(url).endsWith("/v1/systemone") || !init?.body) {
      return { ok: false, status: 404, statusText: "harness: no network", json: async () => ({}) };
    }
    const body = JSON.parse(init.body) as Body;
    sysCalls.push(body);
    if (hold) await hold;
    const msg = body.state.message;
    const answers: Record<string, { type: string; noul: number }> = {};
    for (const q of Object.keys(body.questions)) answers[q] = { type: "noul", noul: 0.01 };
    for (const m of msg.matchAll(/P:(\w+)=([\d.]+)/g)) answers[m[1]!] = { type: "noul", noul: Number(m[2]) };
    for (const m of msg.matchAll(/NOANSWER:(\w+)/g)) delete answers[m[1]!];
    return { ok: true, status: 200, statusText: "OK", json: async () => ({ answers, usage: { input_tokens: 1, output_tokens: 1 } }) };
  }) as any;

  const { verdictFromProbabilities, MODERATION_HELD_REASON } = await import("../src/services/aiService");
  const loggerMod: any = await import("../src/logger");
  const baseLogger = loggerMod.default ?? loggerMod;
  const quietLogger: any = { ...baseLogger, info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, child: () => quietLogger };

  // ── DM-1: the mapping ─────────────────────────────────────────────────
  console.log("\nDM-1 — probabilities to a verdict");
  {
    const all = (p: number, over: Record<string, unknown> = {}) =>
      ({ ...Object.fromEntries(QUESTIONS.map((q) => [q, p])), ...over });
    const v = (raw: Record<string, unknown> | null) => verdictFromProbabilities(raw).verdict;
    check("all low → safe", v(all(0.05)) === "safe");
    check("0.29 → safe (under the review bar)", v(all(0.01, { spam: 0.29 })) === "safe");
    check("0.30 → review (the bar is inclusive)", v(all(0.01, { spam: 0.3 })) === "review");
    check("0.49 → review (under the unsafe bar)", v(all(0.01, { spam: 0.49 })) === "review");
    check("0.50 → unsafe (the bar is inclusive)", v(all(0.01, { spam: 0.5 })) === "unsafe");
    const mixed = verdictFromProbabilities(all(0.01, { hate: 0.6, spam: 0.4 }));
    check("the highest question decides, and names its category",
      mixed.verdict === "unsafe" && mixed.reason === "hate speech", JSON.stringify(mixed));
    const rv = verdictFromProbabilities(all(0.01, { spam: 0.4 }));
    check("a review reason carries the question and score (it goes to an admin)",
      rv.verdict === "review" && rv.reason.includes("spam or advertising") && rv.reason.includes("0.40"), rv.reason);
    const { [QUESTIONS[2]!]: _dropped, ...missing } = all(0.01);
    check("a missing question → unavailable (never consent)", v(missing) === "unavailable");
    check("NaN → unavailable", v(all(0.01, { sexual: NaN })) === "unavailable");
    check("above 1 → unavailable", v(all(0.01, { sexual: 1.2 })) === "unavailable");
    check("below 0 → unavailable", v(all(0.01, { sexual: -0.1 })) === "unavailable");
    check("a numeric STRING → unavailable", v(all(0.01, { sexual: "0.9" })) === "unavailable");
    check("no answers at all → unavailable", v(null) === "unavailable");
  }

  // ── DM-2: which API ───────────────────────────────────────────────────
  console.log("\nDM-2 — which moderation API a model gets");
  {
    const { CacheService } = await import("../src/services/cacheService");
    const { AIService } = await import("../src/services/aiService");
    const apiFor = (model: string | undefined, api: string | undefined) => {
      const [m, a] = [process.env.AI_MODERATION_MODEL, process.env.AI_MODERATION_API];
      if (model === undefined) delete process.env.AI_MODERATION_MODEL; else process.env.AI_MODERATION_MODEL = model;
      if (api === undefined) delete process.env.AI_MODERATION_API; else process.env.AI_MODERATION_API = api;
      const cache = new CacheService(quietLogger);
      const s: any = new AIService(quietLogger, cache);
      s.stopRetryQueue();
      clearInterval((cache as any).cleanupInterval);
      if (m === undefined) delete process.env.AI_MODERATION_MODEL; else process.env.AI_MODERATION_MODEL = m;
      if (a === undefined) delete process.env.AI_MODERATION_API; else process.env.AI_MODERATION_API = a;
      return s.moderationApi as string;
    };
    check("clef-2 → decision", apiFor("clef-2", undefined) === "decision");
    check("clef-2:cloud (local Ollama's name) → decision", apiFor("clef-2:cloud", undefined) === "decision");
    check("a chat model → chat", apiFor("deepseek-v4.1-flash", undefined) === "chat");
    check("AI_MODERATION_API=chat overrides the name", apiFor("clef-2", "chat") === "chat");
    check("AI_MODERATION_API=decision overrides the name", apiFor("some-new-decider", "decision") === "decision");
    check("an unknown AI_MODERATION_API value falls back to the name", apiFor("clef-2", "bogus") === "decision");
  }

  // ── The container (decision mode) ─────────────────────────────────────
  const { setupContainer, getService } = await import("../src/di/container");
  const TOKENS = await import("../src/di/tokens");
  const { Server: SocketIOServer } = await import("socket.io");
  setupContainer(new SocketIOServer() as any, prisma as any, baseLogger);
  const ai = getService<any>(TOKENS.AI_SERVICE);
  ai.stopRetryQueue(); // the harness drives the re-check loop by hand
  const { moderateBeforePublish } = await import("../src/utils/moderationGate");
  const realRate = ai.triageAuditRate;
  ai.triageAuditRate = 0;
  let n = 0;
  /** Unique, and triaged SUSPICIOUS (a link), so it reaches the model. */
  const text = (markers: string) => `${markers} see www.mod3-fixture-${++n}-${Date.now()}.example`;
  type Esc = { reason: string; opts?: { holdsContent?: boolean; heldAfterPublish?: boolean } };
  const spies = () => {
    const hides: string[] = [], escs: Esc[] = [];
    return {
      hides, escs,
      hide: async (r: string) => { hides.push(r); },
      esc: async (reason: string, opts?: { holdsContent?: boolean; heldAfterPublish?: boolean }) => { escs.push({ reason, ...(opts ? { opts } : {}) }); },
    };
  };

  const tag = `dm${Date.now().toString(36)}`;
  const userIds: string[] = [];
  let forumId: string | undefined;
  try {
    check("PRECONDITION: the container's moderation runs in decision mode", ai.moderationApi === "decision", ai.moderationApi);

    // ── DM-3: the call ──────────────────────────────────────────────────
    console.log("\nDM-3 — the decision call");
    {
      sysCalls.length = 0;
      const t = text("P:spam=0.02");
      let release!: () => void;
      hold = new Promise<void>((r) => { release = r; });
      const pending = ai.moderate(t);
      await sleep(30);
      check("it holds a MODERATION slot, not a generation one",
        ai.lanes.moderation.active === 1 && ai.lanes.generation.active === 0,
        `moderation ${ai.lanes.moderation.active}, generation ${ai.lanes.generation.active}`);
      release();
      hold = null;
      const r = await pending;
      const body = sysCalls[0];
      check("one call to /v1/systemone", sysCalls.length === 1, `${sysCalls.length}`);
      check("with the moderation model", body?.model === "clef-2", body?.model);
      check("the message is the raw text, in its own state field (not spliced into a prompt)",
        body?.state.message === t && typeof body?.state.context === "string" && body.state.context.includes("GAME"));
      check("all six questions, each a yes/no",
        JSON.stringify(Object.keys(body?.questions ?? {}).sort()) === JSON.stringify([...QUESTIONS].sort()) &&
          Object.values(body?.questions ?? {}).every((q) => q.type === "noul"));
      check("→ safe", r.verdict === "safe", r.verdict);
      check("the slot is returned", ai.lanes.moderation.active === 0);

      sysCalls.length = 0;
      await ai.moderate(t);
      check("the same text again is a cache hit", sysCalls.length === 0, `${sysCalls.length} calls`);

      sysCalls.length = 0;
      const bad = text("NOANSWER:hate");
      const r1 = await ai.moderate(bad);
      const r2 = await ai.moderate(bad);
      check("an answer missing a question → unavailable", r1.verdict === "unavailable", r1.verdict);
      check("and is NOT cached: the next call asks again", r2.verdict === "unavailable" && sysCalls.length === 2,
        `${sysCalls.length} calls`);
    }

    // ── DM-4: the gate ──────────────────────────────────────────────────
    console.log("\nDM-4 — the gate");
    {
      const s = spies();
      const r = await moderateBeforePublish(text("P:spam=0.40"), quietLogger, s.hide, s.esc, "message");
      check("review → verdict review, withheld", r.verdict === "review" && r.withheld === true, JSON.stringify(r));
      check("hidden once, and the AUTHOR is told only that it is held (no category, no score)",
        s.hides.length === 1 && s.hides[0] === MODERATION_HELD_REASON, JSON.stringify(s.hides));
      check("filed once, as a HOLD, with the reason for the admin",
        s.escs.length === 1 && s.escs[0]!.opts?.holdsContent === true && /held for review: possible spam/.test(s.escs[0]!.reason),
        JSON.stringify(s.escs));
      check("…held BEFORE it went out, so a release publishes it (not marked heldAfterPublish)",
        s.escs[0]?.opts?.heldAfterPublish !== true, JSON.stringify(s.escs[0]?.opts));

      const f = spies();
      const rf = await moderateBeforePublish(text("P:spam=0.40"), quietLogger,
        async () => { throw new Error("P2025"); }, f.esc, "message");
      check("a hold whose hide FAILS is still withheld", rf.withheld === true && rf.verdict === "review");
      check("and filed WITHOUT the hold marker (nothing hidden, so nothing to release)",
        f.escs.length === 1 && f.escs[0]!.opts?.holdsContent !== true && /hiding it failed/.test(f.escs[0]!.reason),
        JSON.stringify(f.escs));

      const u = spies();
      const ru = await moderateBeforePublish(text("P:hate=0.90"), quietLogger, u.hide, u.esc, "message");
      check("unsafe → withheld, hidden with its category, not filed",
        ru.verdict === "unsafe" && ru.withheld && u.hides[0] === "hate speech" && u.escs.length === 0,
        `${ru.verdict} ${JSON.stringify(u.hides)} ${u.escs.length}`);

      const k = spies();
      const rk = await moderateBeforePublish(text("P:spam=0.10"), quietLogger, k.hide, k.esc, "message");
      check("safe → published, nothing hidden or filed",
        rk.verdict === "safe" && !rk.withheld && k.hides.length === 0 && k.escs.length === 0);
    }

    // ── DM-5: re-checks ─────────────────────────────────────────────────
    console.log("\nDM-5 — re-checks");
    {
      ai.retryQueue = [];
      const t = text("P:spam=0.40 NOANSWER:hate");
      const s = spies();
      const r = await moderateBeforePublish(t, quietLogger, s.hide, s.esc, "message");
      check("PRECONDITION: an illegible answer publishes as unavailable", r.verdict === "unavailable" && !r.withheld, r.verdict);
      for (let w = Date.now(); !ai.retryQueue.some((q: any) => q.critical) && Date.now() - w < 2_000; ) await sleep(10);
      check("PRECONDITION: a re-check is queued", ai.retryQueue.some((q: any) => q.critical));

      // The model answers properly on the re-check (the same text, so this
      // also proves the illegible answer was not served from cache).
      const realHold = hold;
      sysCalls.length = 0;
      const marker = t.replace("NOANSWER:hate ", "");
      const fetchBefore = globalThis.fetch;
      globalThis.fetch = (async (url: string, init?: { body?: string }) => {
        const b = JSON.parse(init!.body!);
        b.state.message = marker;
        return (fetchBefore as any)(url, { ...init, body: JSON.stringify(b) });
      }) as any;
      const realGenerate = ai.generateResponse;
      let chatCalls = 0;
      ai.generateResponse = async (...args: unknown[]) => { chatCalls++; return realGenerate.apply(ai, args); };
      try {
        await ai.processRetryLane("moderation");
      } finally {
        globalThis.fetch = fetchBefore;
        ai.generateResponse = realGenerate;
        hold = realHold;
      }
      check("the decision re-check calls the decision model, not a chat completion",
        sysCalls.length === 1 && chatCalls === 0, `${sysCalls.length} decision, ${chatCalls} chat`);
      check("a review re-check HOLDS the published content", s.hides.length === 1 && s.hides[0] === MODERATION_HELD_REASON,
        JSON.stringify(s.hides));
      check("and files it as a hold", s.escs.length === 1 && s.escs[0]!.opts?.holdsContent === true, JSON.stringify(s.escs));
      check("…marked heldAfterPublish: it was published while the verdict was pending",
        s.escs[0]?.opts?.heldAfterPublish === true, JSON.stringify(s.escs[0]?.opts));
      check("the queue is empty afterwards", ai.retryQueue.length === 0, `${ai.retryQueue.length}`);

      // A chat model's `review` key is not honoured: it cannot soften its own "unsafe".
      ai.moderationApi = "chat";
      const realGen2 = ai.generateResponse;
      ai.generateResponse = async (_p: string, sys?: string) => ({ success: true, response: keyed(sys, '{"safe": false, "reason": "spam", "review": true}') });
      let got: string | undefined;
      try {
        ai.queueModerationRecheck("chat-mode re-check fixture", (v: any) => { got = v.verdict; }, async () => {});
        for (let w = Date.now(); !ai.retryQueue.some((q: any) => q.critical) && Date.now() - w < 2_000; ) await sleep(10);
        await ai.processRetryLane("moderation");
      } finally {
        ai.generateResponse = realGen2;
        ai.moderationApi = "decision";
      }
      check("a CHAT re-check answering {safe:false, review:true} stays UNSAFE", got === "unsafe", String(got));
    }

    // ── DM-6: the triage audit ──────────────────────────────────────────
    console.log("\nDM-6 — the triage audit");
    {
      const misses = ai.getMetrics().moderationTriageMisses;
      const s = spies();
      await ai.auditTriagedContent(text("P:sexual=0.35"), s.hide, s.esc);
      check("a review on an audit holds the content", s.hides.length === 1 && s.hides[0] === MODERATION_HELD_REASON,
        JSON.stringify(s.hides));
      check("files it as a hold", s.escs.length === 1 && s.escs[0]!.opts?.holdsContent === true, JSON.stringify(s.escs));
      check("…marked heldAfterPublish: triage had already published it",
        s.escs[0]?.opts?.heldAfterPublish === true, JSON.stringify(s.escs[0]?.opts));
      check("and counts it as a triage miss", ai.getMetrics().moderationTriageMisses === misses + 1);
    }

    // ── Fixtures for the end-to-end sections ───────────────────────────
    const mk = async (t: string, role?: string) => {
      const u = await prisma.user.create({
        data: {
          username: `${tag}${t}`, email: `${tag}${t}@dm.test`, password: "x", homeIp: await freeIp(prisma),
          ...(role ? { role } : {}), progress: { create: {} },
        },
      });
      userIds.push(u.id);
      return u;
    };
    const [a, b, admin] = [await mk("a"), await mk("b"), await mk("adm", "admin")];
    const emits: Array<{ room: string; ev: string; data: any }> = [];
    const captureIo: any = { to: (room: string) => ({ emit: (ev: string, data: any) => { emits.push({ room, ev, data }); } }) };
    const toB = (ev: string) => emits.filter((e) => e.room === `user:${b.id}` && e.ev === ev);

    // ── DM-7: messages ──────────────────────────────────────────────────
    console.log("\nDM-7 — messages end to end");
    {
      const messages = getService<any>(TOKENS.MESSAGE_SERVICE);
      const [realIo, realMI] = [messages.io, messages.missionIntegration];
      const credits: string[] = [];
      messages.io = captureIo;
      messages.missionIntegration = { onMessageSent: async (_s: string, _r: string, id: string) => { credits.push(id); } };
      const send = (content: string, subject = "") =>
        messages.sendPrivateMessage(a.id, b.id, { content, subject, messageType: "private" });
      const reportsOf = (messageId: string) => prisma.messageReport.findMany({ where: { messageId } });
      try {
        emits.length = 0;
        const body = text("P:spam=0.40");
        const r = await send(body, "trade offer");
        const id: string = r.data?.messageId;
        const row = id ? await prisma.message.findUnique({ where: { id } }) : null;
        check("a borderline message is held: the sender is told so",
          r.success === false && r.message === "Message held for moderator review", r.message);
        check("the row is hidden", row?.isHidden === true);
        check("nothing reached the recipient (no message, no new-mail)",
          toB("message:received").length === 0 && toB("message:new_mail").length === 0);
        check("no mission credit for it", credits.length === 0);
        const flagged = emits.find((e) => e.room === `user:${a.id}` && e.ev === "moderation:flagged");
        check("the author's notice says held, with no category or score",
          flagged?.data.reason === MODERATION_HELD_REASON, JSON.stringify(flagged?.data));
        const [hold1] = await reportsOf(id);
        check("one SYSTEM report, marked as a hold, pending",
          !!hold1 && hold1.holdsContent && hold1.status === "pending" && hold1.reason.startsWith("[auto-moderation] held for review"),
          JSON.stringify(hold1 && { holds: hold1.holdsContent, status: hold1.status, reason: hold1.reason }));

        const detail = await messages.getMessageReportDetail(hold1!.id.slice(0, 8));
        check("the admin detail view shows the held content in full",
          detail.ok && detail.message.content === body && detail.message.subject === "trade offer" &&
            detail.report.holdsContent && detail.message.isHidden,
          detail.ok ? "" : detail.reason);

        emits.length = 0;
        const res = await messages.resolveMessageReport(admin.id, hold1!.id.slice(0, 8), "dismiss");
        const after = await prisma.message.findUnique({ where: { id } });
        check("dismissing the hold RELEASES it", res.success && /released/.test(res.message) && after?.isHidden === false,
          `${res.message} / hidden=${after?.isHidden}`);
        check("delivered to the recipient, with the new-mail notice",
          toB("message:received").length === 1 && toB("message:new_mail").length === 1 &&
            toB("message:new_mail")[0]!.data.subject === "trade offer");
        check("and credited once", credits.length === 1 && credits[0] === id, JSON.stringify(credits));

        emits.length = 0;
        const again = await messages.resolveMessageReport(admin.id, hold1!.id, "dismiss");
        check("a second dismissal is refused and delivers nothing",
          again.success === false && toB("message:received").length === 0 && credits.length === 1, again.message);

        // Action keeps a hold hidden.
        const r2 = await send(text("P:spam=0.40"));
        const [hold2] = await reportsOf(r2.data.messageId);
        emits.length = 0;
        await messages.resolveMessageReport(admin.id, hold2!.id, "action");
        const row2 = await prisma.message.findUnique({ where: { id: r2.data.messageId } });
        check("actioning a hold keeps the message hidden and undelivered",
          row2?.isHidden === true && toB("message:received").length === 0);

        // A PLAYER report on hidden content: dismissing it releases nothing.
        const r3 = await send(text("P:hate=0.90"));
        check("PRECONDITION: unsafe content is blocked", r3.success === false && r3.message === "Message blocked by content policy",
          r3.message);
        const player = await prisma.messageReport.create({
          data: { reporterId: b.id, messageId: r3.data.messageId, reason: "fixture player report" },
        });
        emits.length = 0;
        await messages.resolveMessageReport(admin.id, player.id, "dismiss");
        const row3 = await prisma.message.findUnique({ where: { id: r3.data.messageId } });
        check("dismissing a PLAYER report does not un-hide what moderation hid",
          row3?.isHidden === true && toB("message:received").length === 0);

        // A hold whose message was actioned under ANOTHER report stays hidden.
        const r4 = await send(text("P:spam=0.40"));
        const [hold4] = await reportsOf(r4.data.messageId);
        const other = await prisma.messageReport.create({
          data: { reporterId: b.id, messageId: r4.data.messageId, reason: "fixture second report" },
        });
        await messages.resolveMessageReport(admin.id, other.id, "action");
        emits.length = 0;
        const res4 = await messages.resolveMessageReport(admin.id, hold4!.id, "dismiss");
        const row4 = await prisma.message.findUnique({ where: { id: r4.data.messageId } });
        check("a hold dismissed AFTER another report actioned the message does not release it",
          row4?.isHidden === true && toB("message:received").length === 0 && !/released/.test(res4.message), res4.message);

        // Phase 8 review: a LATE hold — triage passed it, it was delivered,
        // then the audit held it. Dismissing used to deliver it a second time.
        emits.length = 0;
        const creditsBefore = credits.length;
        ai.triageAuditRate = 1;
        let late: any;
        try { late = await send(`P:spam=0.40 late fixture ${++n} meet at the relay`, "late hold"); } finally { ai.triageAuditRate = 0; }
        const lateId: string = late?.data?.messageId;
        let lateHold: any = null;
        for (let w = Date.now(); !lateHold && Date.now() - w < 5_000; ) {
          lateHold = await prisma.messageReport.findFirst({ where: { messageId: lateId } });
          if (!lateHold) await sleep(25);
        }
        check("PRECONDITION: triage passed it and it was delivered, once",
          late?.success === true && toB("message:received").length === 1 && credits.length === creditsBefore + 1,
          `${late?.message ?? ""} received=${toB("message:received").length}`);
        check("the audit held it afterwards: hidden, filed as a hold marked heldAfterPublish",
          !!lateHold && lateHold.holdsContent && lateHold.heldAfterPublish && (await prisma.message.findUnique({ where: { id: lateId } }))?.isHidden === true,
          JSON.stringify(lateHold && { holds: lateHold.holdsContent, after: lateHold.heldAfterPublish }));
        emits.length = 0;
        const resLate = lateHold ? await messages.resolveMessageReport(admin.id, lateHold.id, "dismiss") : null;
        const rowLate = await prisma.message.findUnique({ where: { id: lateId } });
        check("dismissing a LATE hold un-hides it and delivers NOTHING again (no push, no new-mail, no credit)",
          !!resLate?.success && rowLate?.isHidden === false && toB("message:received").length === 0 &&
            toB("message:new_mail").length === 0 && credits.length === creditsBefore + 1,
          `${resLate?.message} hidden=${rowLate?.isHidden} received=${toB("message:received").length} credits=${credits.length - creditsBefore}`);
      } finally {
        messages.io = realIo;
        messages.missionIntegration = realMI;
      }
    }

    // ── DM-8: forum ─────────────────────────────────────────────────────
    console.log("\nDM-8 — forum end to end");
    {
      const forums = getService<any>(TOKENS.FORUM_SERVICE);
      const [realIo, realMI] = [forums.io, forums.missionIntegration];
      const credits: string[] = [];
      const created: string[] = [];
      const onCreated = (e: { postId: string }) => { created.push(e.postId); };
      forums.io = captureIo;
      forums.missionIntegration = { onForumActivity: async (_u: string, kind: string) => { credits.push(kind); } };
      forums.on("forum:post_created", onCreated);
      try {
        const forum = await prisma.forum.create({
          data: { name: tag, url: `${tag}.onion`, description: "fixture", category: "tech", securityLevel: 1 },
        });
        forumId = forum.id;
        await prisma.forumMember.create({ data: { userId: a.id, forumId: forum.id, handle: `${tag}_h` } });
        const room = (ev: string) => emits.filter((e) => e.room === `forum:${forum.id}` && e.ev === ev);

        // An UNSAFE post: nothing public, and — the fix — no credit.
        emits.length = 0;
        const bad = await forums.createPost(a.id, forum.id, "fixture", text("P:hate=0.90"));
        const badRow = await prisma.post.findUnique({ where: { id: bad.id } });
        check("an unsafe post is hidden and not broadcast", badRow?.isHidden === true && room("forum:new-post").length === 0);
        check("and earns NOTHING (was: mission credit + reputation + faction intel)",
          credits.length === 0 && !created.includes(bad.id), JSON.stringify(credits));

        // A held post.
        emits.length = 0;
        const held = await forums.createPost(a.id, forum.id, "fixture held", text("P:spam=0.40"));
        const heldRow = await prisma.post.findUnique({ where: { id: held.id } });
        const [hold] = await prisma.postReport.findMany({ where: { postId: held.id } });
        check("a borderline post is held: hidden, not broadcast, not credited",
          heldRow?.isHidden === true && room("forum:new-post").length === 0 && credits.length === 0 && !created.includes(held.id));
        check("filed as a pending hold", !!hold && hold.holdsContent && hold.status === "pending");

        const detail = await forums.moderation.getReportDetail(admin.id, forum.id, hold!.id);
        check("the admin detail view shows the held post in full",
          detail.post?.content === heldRow?.content && detail.post?.isHidden === true && detail.holdsContent === true);

        emits.length = 0;
        const res = await forums.resolveReport(admin.id, forum.id, hold!.id, "dismiss");
        const relRow = await prisma.post.findUnique({ where: { id: held.id } });
        check("dismissing the hold releases the post", res.released === true && relRow?.isHidden === false);
        check("and publishes it like a new post: broadcast, persona event, credit",
          room("forum:new-post").length === 1 && created.includes(held.id) && credits.join() === "post",
          `${room("forum:new-post").length} broadcast, ${JSON.stringify(credits)}`);

        let threw = "";
        try { await forums.resolveReport(admin.id, forum.id, hold!.id, "dismiss"); } catch (e) { threw = String(e); }
        check("a second dismissal is refused and publishes nothing",
          /already resolved/.test(threw) && room("forum:new-post").length === 1 && credits.length === 1, threw);

        // Phase 8 review: a LATE hold on a post. Triage published it (broadcast,
        // credit); the audit held it; dismissing published it AGAIN.
        emits.length = 0;
        credits.length = 0;
        ai.triageAuditRate = 1;
        let lp: any;
        try { lp = await forums.createPost(a.id, forum.id, "late fixture", `P:spam=0.40 late post ${++n} meet at the relay`); } finally { ai.triageAuditRate = 0; }
        let lpHold: any = null;
        for (let w = Date.now(); !lpHold && Date.now() - w < 5_000; ) {
          lpHold = await prisma.postReport.findFirst({ where: { postId: lp.id } });
          if (!lpHold) await sleep(25);
        }
        check("PRECONDITION: triage published it once (broadcast, credit), then the audit held it, marked heldAfterPublish",
          room("forum:new-post").length === 1 && credits.join() === "post" && !!lpHold && lpHold.holdsContent && lpHold.heldAfterPublish,
          `${room("forum:new-post").length} broadcast, ${JSON.stringify(credits)}, hold=${JSON.stringify(lpHold && { h: lpHold.holdsContent, a: lpHold.heldAfterPublish })}`);
        emits.length = 0;
        const createdBefore = created.filter((x) => x === lp.id).length;
        const lpRes = lpHold ? await forums.resolveReport(admin.id, forum.id, lpHold.id, "dismiss") : null;
        const lpRow = await prisma.post.findUnique({ where: { id: lp.id } });
        check("dismissing a LATE hold un-hides the post and publishes NOTHING again",
          lpRes?.released === true && lpRow?.isHidden === false && room("forum:new-post").length === 0 &&
            credits.join() === "post" && created.filter((x) => x === lp.id).length === createdBefore,
          `released=${lpRes?.released} hidden=${lpRow?.isHidden} broadcast=${room("forum:new-post").length} ${JSON.stringify(credits)}`);

        // A held reply.
        credits.length = 0; emits.length = 0;
        const reply = await forums.createReply(a.id, forum.id, held.id, text("P:spam=0.40"));
        const [rhold] = await prisma.postReport.findMany({ where: { replyId: reply.id } });
        check("a borderline reply is held: not broadcast, not credited",
          room("forum:new-reply").length === 0 && credits.length === 0 && rhold?.holdsContent === true);
        const rres = await forums.resolveReport(admin.id, forum.id, rhold!.id, "dismiss");
        const rrow = await prisma.postReply.findUnique({ where: { id: reply.id } });
        check("released by dismissal: visible, broadcast, credited",
          rres.released && rrow?.isHidden === false && room("forum:new-reply").length === 1 && credits.join() === "reply",
          JSON.stringify(credits));
      } finally {
        forums.io = realIo;
        forums.missionIntegration = realMI;
        forums.off("forum:post_created", onCreated);
      }
    }
  } finally {
    globalThis.fetch = realFetch;
    ai.triageAuditRate = realRate;
    await deleteFixtureUsers(prisma, userIds)
      .catch((e) => { fail++; console.log(`  [FAIL] cleanup — users: ${e}`); });
    if (forumId) {
      await prisma.forum.delete({ where: { id: forumId } })
        .catch((e) => { fail++; console.log(`  [FAIL] cleanup — forum: ${e}`); });
    }
  }

  console.log(`\n=== ${pass} PASS / ${fail} FAIL ===`);
  await prisma.$disconnect();
  process.stdout.write("", () => process.exit(fail > 0 ? 1 : 0));
}

main().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });
