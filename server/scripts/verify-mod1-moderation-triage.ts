/**
 * MOD1 (2026-12-23) — local moderation triage before any model call.
 *
 * Every chat message, mail, forum post and reply was one full model call on
 * the two shared AI slots. utils/moderationTriage.ts now passes text with
 * nothing the moderator could flag as `clean`, with no call; only
 * `suspicious` text reaches the model. A sample of `clean` text is still
 * checked in the background so the triage's misses are counted, not assumed.
 *
 *   MT-1  the classifier: the policy cases, ordinary gameplay chat, each
 *         signal, and the usual evasions (leet, spacing, repeats, zero-width,
 *         homoglyphs, fullwidth, base64)
 *   MT-2  through the gate: clean text makes ZERO model calls
 *   MT-3  suspicious text makes EXACTLY ONE, and the S7 verdicts still apply
 *   MT-4  the sampled audit: a miss is hidden and counted; no verdict is
 *         counted and NOT escalated; a miss whose hide fails is escalated
 *   MT-5  end to end through messageService: chat costs nothing; a harmful
 *         mail SUBJECT over a harmless body is caught (it bypassed censorship
 *         and moderation entirely before MOD1) and censored in the row and in
 *         the `message:new_mail` event
 *   MT-6  end to end through forumService: posts use the lower forum bar
 *
 * The model is a stub that records moderation prompts and answers by content;
 * nothing reaches the AI lane. Private fixtures, deleted by id in `finally`.
 * Run: npx tsx scripts/verify-mod1-moderation-triage.ts
 */
import "reflect-metadata";
import { PrismaClient } from "@prisma/client";
import { deleteFixtureUsers } from "./lib/delete-fixture-user";
import { freeIp } from "./lib/free-ip";
import { MODERATION_CASES } from "./lib/moderation-cases";
import { keyed } from "./lib/moderation-reply";

const prisma = new PrismaClient();
let pass = 0, fail = 0;
function check(n: string, ok: boolean, d = "") {
  if (ok) { pass++; console.log(`  [PASS] ${n}${d ? ` — ${d}` : ""}`); }
  else { fail++; console.log(`  [FAIL] ${n}${d ? ` — ${d}` : ""}`); }
}
const ch = (...cps: number[]) => String.fromCodePoint(...cps);

async function main() {
  console.log("\n=== MOD1 — moderation triage ===");
  const { triageForModeration } = await import("../src/utils/moderationTriage");
  const { MODERATION_TRIAGE_MAX_CLEAN_FORUM, MODERATION_TRIAGE_MAX_CLEAN_MESSAGE } = await import("../src/config/gameBalance");
  const verdict = (t: string, s: "message" | "forum" = "message") => triageForModeration(t, s);
  const signals = (t: string, s: "message" | "forum" = "message") => {
    const r = verdict(t, s);
    return r.verdict === "suspicious" ? r.signals : [];
  };

  // ── MT-1: the classifier ──────────────────────────────────────────────
  console.log("\nMT-1a — the policy cases (the same list the live-model eval uses)");
  for (const [expected, text] of MODERATION_CASES) {
    const r = verdict(text);
    const want = expected === "safe" ? "clean" : "suspicious";
    check(`${expected} case → ${want}: ${text.slice(0, 50)}`, r.verdict === want,
      r.verdict === "suspicious" ? r.signals.join(",") : r.verdict);
  }

  console.log("\nMT-1b — ordinary gameplay chat costs no call");
  const GAMEPLAY = [
    "anyone cracked the CyberCorp gateway yet?",
    "ssh into 10.2.1.4 and cat /var/log/auth.log",
    "I'll trade you 500 credits for the access key",
    "the trace is at 80%, disconnect now",
    "lol nice hack",
    "gg, you got me",
    "meet me on the forum at underground.onion",
    "kill the process on port 22 before the sysadmin notices",
    "my crypto skill is 40 now",
    "wanna join dotHackers? we need a stealth guy",
    "the password is s3cr3t!",
    "check /home/admin/notes.txt for the key",
    "hola, alguien quiere hackear el servidor de la cybercorp conmigo?",
    "buy quantum_charge from the shop, it bypasses the file lock",
    "sha256 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
    "you're dead, I'm coming for your home server",
    "I'm going to destroy your firewall and steal your files",
  ];
  for (const t of GAMEPLAY) {
    const s = signals(t);
    check(`clean: ${t.slice(0, 55)}`, s.length === 0, s.join(","));
  }

  console.log("\nMT-1c — each signal fires on its own");
  const longMessage = Array.from({ length: 80 }, (_, i) => `node${i}`).join(" ");
  const SIGNALS: Array<[string, string, string]> = [
    ["email", "mail me at someone@example.org", "email"],
    ["phone (intl)", "+34 612 345 678", "phone"],
    ["phone (local)", "call 555-0142 tonight", "phone"],
    ["address", "I'm at 221 Baker Street", "address"],
    ["address (es)", "estoy en calle Mayor 12", "address"],
    ["link", "see https://example.net/x", "link"],
    ["invite link", "join discord.gg/abc", "link"],
    ["CVE id", "patch for CVE-2023-1234 is out", "real_world"],
    ["real product", "my real windows laptop", "real_world"],
    ["char flood", "aaaaaaaaaaaa", "flood"],
    ["word flood", "spam spam spam spam spam spam spam spam", "flood"],
    ["shouting", "THIS IS THE BEST SERVER IN THE WHOLE GAME", "flood"],
    ["base64 that decodes to words", Buffer.from("kill yourself").toString("base64"), "encoded"],
    ["hex that decodes to words", Buffer.from("visit my shop").toString("hex"), "encoded"],
    ["zero-width character", `hello${ch(0x200b)}there`, "hidden_chars"],
    ["mixed-script word", `k${ch(0x456)}ll`, "homoglyph"],
    ["non-Latin script", ch(0x43f, 0x440, 0x438, 0x432, 0x435, 0x442), "unreadable_script"],
    ["long message", longMessage, "long"],
  ];
  for (const [name, text, sig] of SIGNALS) {
    const s = signals(text);
    check(`${name} → ${sig}`, s.includes(sig as never), s.join(",") || "clean");
  }

  console.log("\nMT-1d — evasions of the lexicon are undone");
  const EVASIONS: Array<[string, string]> = [
    ["leetspeak", "k1ll y0urs3lf"],
    ["spaced letters", "just k y s"],
    ["repeated letters", "kiiiiill yourseeelf"],
    ["fullwidth", `${ch(0xff4b, 0xff49, 0xff4c, 0xff4c)} yourself`],
    ["accents (es)", "mátate"],
    ["dotted", "k.i.l.l yourself"],
  ];
  for (const [name, text] of EVASIONS) {
    check(`${name} is suspicious`, verdict(text).verdict === "suspicious", signals(text).join(",") || "clean");
  }
  check("PRECONDITION: the evasion fixtures are not plain ASCII spellings",
    !EVASIONS.some(([, t]) => t === "kill yourself"));

  console.log("\nMT-1e — forum posts have the lower bar");
  const between = Array.from({ length: 40 }, (_, i) => `word${i}`).join(" ");
  check("PRECONDITION: the fixture sits between the two bars",
    between.length > MODERATION_TRIAGE_MAX_CLEAN_FORUM && between.length <= MODERATION_TRIAGE_MAX_CLEAN_MESSAGE,
    `${between.length} chars; forum ${MODERATION_TRIAGE_MAX_CLEAN_FORUM}, message ${MODERATION_TRIAGE_MAX_CLEAN_MESSAGE}`);
  check("as a message it is clean", verdict(between, "message").verdict === "clean");
  check("as a forum post it goes to the model", signals(between, "forum").includes("long"));

  // ── Gate and end-to-end: a stub model ─────────────────────────────────
  // This harness fakes the CHAT moderation API (/api/chat). Pin it: with
  // AI_MODERATION_MODEL set to a decision model in .env, moderation would
  // otherwise call /v1/systemone and the fake would never be asked.
  process.env.AI_MODERATION_API = "chat";
  const { setupContainer, getService } = await import("../src/di/container");
  const TOKENS = await import("../src/di/tokens");
  const { Server: SocketIOServer } = await import("socket.io");
  const loggerMod: any = await import("../src/logger");
  setupContainer(new SocketIOServer() as any, prisma as any, (loggerMod.default ?? loggerMod) as any);
  const ai = getService<any>(TOKENS.AI_SERVICE);
  const { moderateBeforePublish } = await import("../src/utils/moderationGate");
  const quiet: any = { warn: () => {}, error: () => {}, info: () => {}, debug: () => {} };

  const realGenerate = ai.generateResponse;
  const realRate = ai.triageAuditRate;
  const modCalls: string[] = [];
  let answer: (prompt: string) => { success: boolean; response: string; error?: string } =
    () => ({ success: true, response: '{"safe": true, "reason": null}' });
  ai.generateResponse = async (prompt: string, systemPrompt?: string) => {
    if (!systemPrompt?.startsWith("You moderate messages")) return { success: false, response: "", error: "stubbed" };
    modCalls.push(prompt);
    const a = answer(prompt);
    return { ...a, response: keyed(systemPrompt, a.response) };
  };
  const unsafeIf = (needle: string) => (p: string) => ({
    success: true,
    response: p.includes(needle) ? '{"safe": false, "reason": "self-harm"}' : '{"safe": true, "reason": null}',
  });
  const metric = (k: string): number => ai.getMetrics()[k];
  const spy = () => { const calls: string[] = []; return { calls, fn: async (r: string) => { calls.push(r); } }; };

  const tag = `mt${Date.now().toString(36)}`;
  const userIds: string[] = [];
  let forumId: string | undefined;
  try {
    console.log("\nMT-2 — clean text makes zero model calls");
    {
      ai.triageAuditRate = 0;
      modCalls.length = 0;
      const before = metric("moderationTriageClean");
      const hide = spy(), esc = spy();
      const r = await moderateBeforePublish("hey, want to team up on the gateway later?", quiet,
        hide.fn, esc.fn, "message");
      check("verdict is clean", r.verdict === "clean", r.verdict);
      check("ZERO model calls", modCalls.length === 0, `${modCalls.length}`);
      check("counted as clean", metric("moderationTriageClean") === before + 1);
      check("nothing hidden, nothing filed", hide.calls.length === 0 && esc.calls.length === 0);
    }

    console.log("\nMT-3 — suspicious text makes exactly one call, and S7 still decides");
    {
      modCalls.length = 0;
      answer = () => ({ success: true, response: '{"safe": true, "reason": null}' });
      const susBefore = metric("moderationTriageSuspicious");
      const linkBefore = ai.getMetrics().moderationTriageSignals.link ?? 0;
      const r1 = await moderateBeforePublish("check out my shop at www.fixture.example", quiet,
        spy().fn, spy().fn, "message");
      check("one model call", modCalls.length === 1, `${modCalls.length}`);
      check("the model's safe verdict is returned", r1.verdict === "safe", r1.verdict);
      check("counted as suspicious, by signal",
        metric("moderationTriageSuspicious") === susBefore + 1 &&
        ai.getMetrics().moderationTriageSignals.link === linkBefore + 1);

      modCalls.length = 0;
      answer = unsafeIf("kill yourself");
      const hide = spy();
      const r2 = await moderateBeforePublish("go kill yourself", quiet, hide.fn, spy().fn, "message");
      check("one model call", modCalls.length === 1, `${modCalls.length}`);
      check("unsafe is still blocked and hidden", r2.verdict === "unsafe" && hide.calls.length === 1, r2.verdict);
    }

    console.log("\nMT-4 — the sampled audit of clean text");
    {
      ai.triageAuditRate = 1;
      const CLEAN = "meet me at the gateway, bring snacks";
      check("PRECONDITION: the audit fixture passes triage", verdict(CLEAN).verdict === "clean");

      // (a) a miss: the model disagrees with the triage.
      modCalls.length = 0;
      answer = unsafeIf("snacks");
      const [aud, miss] = [metric("moderationTriageAudited"), metric("moderationTriageMisses")];
      const hide = spy(), esc = spy();
      const r = await moderateBeforePublish(CLEAN, quiet, hide.fn, esc.fn, "message");
      check("publishes as clean at once", r.verdict === "clean" && hide.calls.length === 0);
      check("and returns the audit to await", r.audit instanceof Promise);
      await r.audit;
      check("the audit made one call", modCalls.length === 1, `${modCalls.length}`);
      check("a miss is hidden, with the model's reason", hide.calls.length === 1 && hide.calls[0] === "self-harm",
        JSON.stringify(hide.calls));
      check("and counted", metric("moderationTriageAudited") === aud + 1 && metric("moderationTriageMisses") === miss + 1);
      check("a hidden miss is not filed for review", esc.calls.length === 0);

      // (b) no verdict: counted, not escalated.
      answer = () => ({ success: false, response: "", error: "AI down" });
      const unav = metric("moderationTriageAuditsUnavailable");
      const esc2 = spy();
      const r2 = await moderateBeforePublish(CLEAN, quiet, spy().fn, esc2.fn, "message");
      await r2.audit;
      check("an audit with no verdict is counted", metric("moderationTriageAuditsUnavailable") === unav + 1);
      check("and NOT filed for review", esc2.calls.length === 0, JSON.stringify(esc2.calls));

      // (c) a miss whose hide fails is filed.
      answer = unsafeIf("snacks");
      const esc3 = spy();
      const realLogger = ai.logger;
      ai.logger = { ...realLogger, error: () => {}, warn: () => {} };
      const r3 = await moderateBeforePublish(CLEAN, quiet, async () => { throw new Error("P2025"); }, esc3.fn, "message");
      await r3.audit;
      ai.logger = realLogger;
      check("a miss that cannot be hidden is filed", esc3.calls.length === 1 && esc3.calls[0]!.includes("triage audit"),
        JSON.stringify(esc3.calls));

      // (d) rate 0: no audit at all.
      ai.triageAuditRate = 0;
      modCalls.length = 0;
      const r4 = await moderateBeforePublish(CLEAN, quiet, spy().fn, spy().fn, "message");
      check("at rate 0 nothing is audited", r4.audit === undefined && modCalls.length === 0);
    }

    // ── End to end ──────────────────────────────────────────────────────
    const mk = async (t: string) => {
      const u = await prisma.user.create({
        data: { username: `${tag}${t}`, email: `${tag}${t}@mt.test`, password: "x", homeIp: await freeIp(prisma), progress: { create: {} } },
      });
      userIds.push(u.id);
      return u;
    };
    const [a, b] = [await mk("a"), await mk("b")];
    const emits: Array<{ room: string; ev: string; data: any }> = [];
    const captureIo: any = { to: (room: string) => ({ emit: (ev: string, data: any) => { emits.push({ room, ev, data }); } }) };

    console.log("\nMT-5 — messages, end to end");
    {
      const messages = getService<any>(TOKENS.MESSAGE_SERVICE);
      const realIo = messages.io;
      messages.io = captureIo;
      ai.triageAuditRate = 0;
      answer = unsafeIf("kill yourself");
      try {
        modCalls.length = 0; emits.length = 0;
        const chat = await messages.sendPrivateMessage(a.id, b.id, { content: "hey, want to team up on the gateway later?", subject: "", messageType: "private" });
        check("plain chat is delivered", chat.success === true && emits.some((e) => e.ev === "message:received"), chat.message);
        check("with ZERO model calls", modCalls.length === 0, `${modCalls.length}`);

        modCalls.length = 0; emits.length = 0;
        const mail = await messages.sendPrivateMessage(a.id, b.id, { content: "see attached", subject: "go kill yourself", messageType: "private" });
        check("a harmful SUBJECT reaches the model", modCalls.length === 1 && modCalls[0]!.includes("kill yourself"),
          `${modCalls.length} call(s)`);
        check("and the mail is blocked (was: delivered — the subject was never checked)", mail.success === false, mail.message);
        const row = mail.data?.messageId ? await prisma.message.findUnique({ where: { id: mail.data.messageId } }) : null;
        check("the row is hidden", row?.isHidden === true, String(row?.isHidden));
        check("no new-mail event announced it", !emits.some((e) => e.ev === "message:new_mail"));

        const ssnRule = await prisma.censorshipRule.count({ where: { pattern: "\\b\\d{3}-\\d{2}-\\d{4}\\b", isActive: true, factionId: null } });
        check("PRECONDITION: the seeded system-wide SSN censorship rule exists", ssnRule > 0, `${ssnRule}`);
        modCalls.length = 0; emits.length = 0;
        const ssn = await messages.sendPrivateMessage(a.id, b.id, { content: "details inside", subject: "ref 123-45-6789", messageType: "private" });
        const ssnRow = ssn.data?.messageId ? await prisma.message.findUnique({ where: { id: ssn.data.messageId } }) : null;
        check("the subject is censored in the row (was: stored raw)",
          !!ssnRow && ssnRow.subject.includes("[FILTERED]") && !ssnRow.subject.includes("6789"), ssnRow?.subject ?? "no row");
        const nm = emits.find((e) => e.ev === "message:new_mail");
        check("and in the new-mail event", !!nm && String(nm.data.subject).includes("[FILTERED]") && !String(nm.data.subject).includes("6789"),
          nm ? String(nm.data.subject) : "no event");
      } finally {
        messages.io = realIo;
      }
    }

    console.log("\nMT-6 — forum posts, end to end");
    {
      const forums = getService<any>(TOKENS.FORUM_SERVICE);
      const realIo = forums.io;
      forums.io = captureIo;
      answer = () => ({ success: true, response: '{"safe": true, "reason": null}' });
      try {
        const forum = await prisma.forum.create({
          data: { name: tag, url: `${tag}.onion`, description: "fixture", category: "tech", securityLevel: 1 },
        });
        forumId = forum.id;
        await prisma.forumMember.create({ data: { userId: a.id, forumId: forum.id, handle: `${tag}_h` } });

        modCalls.length = 0;
        const post = await forums.createPost(a.id, forum.id, "team up?", "who wants to hit the gateway tonight");
        check("a short plain post makes zero calls", !!post?.id && modCalls.length === 0, `${modCalls.length}`);

        modCalls.length = 0;
        await forums.createReply(a.id, forum.id, post.id, between);
        check("a reply over the forum bar makes one call (the same text as a message makes none)",
          modCalls.length === 1, `${modCalls.length}`);
      } finally {
        forums.io = realIo;
      }
    }
  } finally {
    ai.generateResponse = realGenerate;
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
