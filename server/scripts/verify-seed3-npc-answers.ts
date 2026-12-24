/**
 * SEED3 part 1 (2026-12-23) — NPCs answer players on the forums.
 *
 * `handleNPCReply` had zero callers, so no NPC ever answered anyone, and it
 * only knew replies to an NPC's own thread; a player's new thread met silence.
 * Now ForumContentService.answerPlayer runs (deferred, from index.ts) on
 * every post and reply that cleared moderation.
 *
 *   N1  "PASS" — the prompt's own way to decline — is valid output (the
 *       5-character minimum made every decline a retry until the fallback)
 *   N2  a new thread is ALWAYS answered, by one of the forum's NPC regulars:
 *       by the AI, or — AI declining or down — the forum's answer pool,
 *       addressed to the player's handle
 *   N3  a reply is answered by the thread's NPC; in the player's own thread by
 *       the NPC who last spoke; the AI may decline; the pool answers a player
 *       once per thread, never on a loop
 *   N4  never: NPC authors, hidden posts, threads with no NPC; and at most
 *       NPC_FORUM_ANSWERS_PER_PLAYER_PER_HOUR answers per player
 *   N5  wiring: replies emit forum:reply_created from publishReply (after
 *       moderation), index.ts defers answerPlayer on both events
 *   N6  end to end on the dev server: a new player's thread on The Junction
 *       gets an NPC answer
 *
 * The AI is stubbed in-process (aiService.generateOrThrow) so every branch is
 * deterministic; N6 uses whatever the dev server's AI does. Needs the dev
 * server (N6). Fixtures are private (an inactive forum) and deleted by id.
 */
import "reflect-metadata";
import { io as ioClient } from "../../client/node_modules/socket.io-client/build/esm/index.js";
import { PrismaClient } from "@prisma/client";
import { readFileSync } from "node:fs";
import { deleteFixtureUsers } from "./lib/delete-fixture-user";
import { deleteNewIdleNpcs, snapshotNpcIds } from "./lib/npc-handles";
import { deleteRegisteredUsers } from "./lib/fixture-users";
import { freeIp } from "./lib/free-ip";
import { runSocketCommandText } from "./lib/socket-command";
import { stripComments } from "./lib/strip-comments";

const BASE = "http://localhost:3001";
const prisma = new PrismaClient();
let pass = 0, fail = 0;
function check(n: string, ok: boolean, d = "") {
  if (ok) { pass++; console.log(`  [PASS] ${n}${d ? ` — ${d}` : ""}`); }
  else { fail++; console.log(`  [FAIL] ${n}${d ? ` — ${d}` : ""}`); }
}

async function main() {
  console.log("\n=== SEED3: NPCs answer players ===");
  const { validateForumReply } = await import("../src/utils/aiOutputValidator");
  const { NPC_ANSWER_POOL } = await import("../src/content/npcAnswers");
  const { NPC_FORUM_ANSWERS_PER_PLAYER_PER_HOUR } = await import("../src/config/gameBalance");
  const { setupContainer, getService } = await import("../src/di/container");
  const TOKENS = await import("../src/di/tokens");
  const { Server: SocketIOServer } = await import("socket.io");
  const loggerMod: any = await import("../src/logger");
  setupContainer(new SocketIOServer() as any, prisma as any, (loggerMod.default ?? loggerMod) as any);
  getService<any>(TOKENS.MISSION_GENERATOR_SERVICE).stopMidnightScheduler?.();
  const content: any = getService<any>(TOKENS.FORUM_SERVICE).content;
  const ai: any = getService<any>(TOKENS.AI_SERVICE);

  // The AI, scripted: "answer" with text, "pass", or "down".
  let mode: "answer" | "pass" | "down" = "answer";
  let calls = 0;
  let lastSystem = "";
  let delayMs = 0; // a slow model, for the concurrency check
  ai.generateOrThrow = async (_p: string, system: string) => {
    calls++;
    lastSystem = system;
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    if (mode === "down") throw new Error("stub: AI down");
    return { response: JSON.stringify(mode === "pass"
      ? { reply: "PASS", memoryEntry: null }
      : { reply: `stub answer ${calls}: the gateway has a back door, look around first.`, memoryEntry: { summary: "asked about the gateway", topic: "training" } }) };
  };

  const npcsBefore = await snapshotNpcIds(prisma);
  const tag = `s3${Date.now().toString(36)}`;
  const forumIds: string[] = [], userIds: string[] = [];
  let socket: any = null;
  // N6 answers on the live hub: the NPC's postCount and memory change. Put
  // back exactly what was there, by id.
  let hubNpcs: Array<{ id: string; postCount: number; memory: any }> = [];
  try {
    // ── N1 ──
    console.log("\nN1 — PASS is a valid answer");
    check("\"PASS\" validates (any case, padded)", validateForumReply({ reply: "PASS" })?.reply === "PASS" && validateForumReply({ reply: " pass " }) !== null);
    check("other short replies are still rejected", validateForumReply({ reply: "ok" }) === null && validateForumReply({ reply: "PAS" }) === null);

    // ── fixtures ──
    const forum = await prisma.forum.create({ data: { name: `${tag} hub`, url: `${tag}.pub`, description: "fixture", category: "public", securityLevel: 1, isActive: false } });
    forumIds.push(forum.id);
    await content.stockForum({ ...forum, faction: null });
    const regulars = await prisma.forumMember.findMany({ where: { forumId: forum.id, user: { role: "npc" } }, select: { userId: true, handle: true } });
    const regularIds = new Set(regulars.map((r) => r.userId));
    const mkPlayer = async (s: string) => {
      const u = await prisma.user.create({ data: { username: `${tag}${s}`, email: `${tag}${s}@s3.test`, password: "x", homeIp: await freeIp(prisma), progress: { create: {} } } });
      userIds.push(u.id);
      await prisma.forumMember.create({ data: { userId: u.id, forumId: forum.id, handle: `${tag}${s}_h` } });
      return u;
    };
    const a = await mkPlayer("a");
    const mkThread = (authorId: string, title: string, extra: Record<string, unknown> = {}) =>
      prisma.post.create({ data: { forumId: forum.id, authorId, authorHandle: "x", title, content: "how do I get past the training firewall?", ...extra } });
    const mkReply = (postId: string, authorId: string) =>
      prisma.postReply.create({ data: { postId, authorId, authorHandle: "x", content: "thanks, where exactly?" } });
    const answersOn = (postId: string) => prisma.postReply.findMany({ where: { postId, author: { role: "npc" } }, orderBy: { createdAt: "asc" } });
    const answer = (postId: string, playerId: string, replyId?: string) =>
      content.answerPlayer({ postId, playerId, content: "how do I get past the training firewall?", ...(replyId ? { replyId } : {}) });
    const reset = () => content.answeredAt.clear();

    // ── N2 ──
    console.log("\nN2 — a new thread is always answered");
    check("the fixture forum has NPC regulars to answer", regulars.length >= 3, `${regulars.length}`);
    mode = "answer";
    const t1 = await mkThread(a.id, `${tag} t1`);
    const r1 = await answer(t1.id, a.id);
    const n1 = await answersOn(t1.id);
    const who = await prisma.forumMember.findFirst({ where: { forumId: forum.id, userId: n1[0]?.authorId ?? "" }, select: { memory: true } });
    check("the AI's answer is posted by one of the forum's NPC regulars",
      r1.source === "ai" && n1.length === 1 && regularIds.has(n1[0]!.authorId) && /^stub answer/.test(n1[0]!.content), JSON.stringify(r1));
    check("the answer's prompt names only real places (no invented forums or channels)",
      lastSystem.includes("forum access junction") && lastSystem.includes("never invent"), "facts block present");
    check("…the thread's reply count and the NPC's memory are updated",
      (await prisma.post.findUniqueOrThrow({ where: { id: t1.id } })).replyCount === 1
      && Array.isArray(who?.memory) && (who!.memory as any[]).some((m) => m.userId === a.id && m.summary === "asked about the gateway"));
    mode = "pass";
    const t2 = await mkThread(a.id, `${tag} t2`);
    const r2 = await answer(t2.id, a.id);
    const n2 = await answersOn(t2.id);
    check("the AI may not decline a new thread: a PASS is answered from the pool",
      r2.source === "pool" && n2.length === 1 && NPC_ANSWER_POOL.hub.some((l) => l.replace(/\{player\}/g, `${tag}a_h`) === n2[0]!.content), n2[0]?.content);
    mode = "down";
    const t3 = await mkThread(a.id, `${tag} t3`);
    const r3 = await answer(t3.id, a.id);
    const n3 = await answersOn(t3.id);
    check("AI down: the pool answers, addressed to the player's forum handle",
      r3.source === "pool" && n3.length === 1 && n3[0]!.content.includes(`${tag}a_h`) && !n3[0]!.content.includes("{player}"), n3[0]?.content);

    // ── N3 ──
    console.log("\nN3 — replies");
    reset();
    const npcThread = await prisma.post.findFirstOrThrow({ where: { forumId: forum.id, author: { role: "npc" } } });
    mode = "answer";
    const pr1 = await mkReply(npcThread.id, a.id);
    const before = (await answersOn(npcThread.id)).length;
    const q1 = await answer(npcThread.id, a.id, pr1.id);
    const after1 = await answersOn(npcThread.id);
    check("a reply on an NPC's thread is answered by that NPC",
      q1.source === "ai" && after1.length === before + 1 && after1.at(-1)!.authorId === npcThread.authorId, JSON.stringify(q1));
    mode = "pass";
    const q2 = await answer(npcThread.id, a.id, (await mkReply(npcThread.id, a.id)).id);
    check("the AI may decline a reply (PASS) — nothing is posted", q2.skipped === "NPC passed" && (await answersOn(npcThread.id)).length === after1.length, JSON.stringify(q2));
    const other = await prisma.post.findFirstOrThrow({ where: { forumId: forum.id, author: { role: "npc" }, id: { not: npcThread.id } } });
    mode = "down";
    const q3 = await answer(other.id, a.id, (await mkReply(other.id, a.id)).id);
    const q4 = await answer(other.id, a.id, (await mkReply(other.id, a.id)).id);
    check("AI down: the pool answers a reply once per thread, then stays quiet (no canned loop)",
      q3.source === "pool" && q4.skipped === "pool already answered this player here", `${JSON.stringify(q3)} · ${JSON.stringify(q4)}`);
    mode = "down";
    const q4b = await answer(npcThread.id, a.id, (await mkReply(npcThread.id, a.id)).id);
    check("…but after an AI answer, the AI going down still gets one pool line (an AI answer is not a canned loop)", q4b.source === "pool", JSON.stringify(q4b));
    mode = "answer";
    const q5 = await answer(t1.id, a.id, (await mkReply(t1.id, a.id)).id);
    const last = (await answersOn(t1.id)).at(-1)!;
    check("in the player's own thread, the NPC who last spoke there answers",
      q5.source === "ai" && last.authorId === n1.at(-1)!.authorId && (await answersOn(t1.id)).length === 2, JSON.stringify(q5));

    // ── N4 ──
    console.log("\nN4 — never");
    reset();
    const lonely = await mkThread(a.id, `${tag} lonely`);
    const s1 = await answer(lonely.id, a.id, (await mkReply(lonely.id, a.id)).id);
    check("a reply in a thread no NPC has spoken in is not answered", s1.skipped === "no NPC in this thread", JSON.stringify(s1));
    const npcUser = regulars[0]!;
    const s2 = await answer(t1.id, npcUser.userId);
    check("an NPC's own post is not answered (NPCs do not answer each other)", s2.skipped === "author is an NPC", JSON.stringify(s2));
    const hidden = await mkThread(a.id, `${tag} hidden`, { isHidden: true });
    const s3 = await answer(hidden.id, a.id);
    check("a hidden (moderation-blocked) post is not answered", s3.skipped === "no visible post" && (await answersOn(hidden.id)).length === 0, JSON.stringify(s3));
    const b = await mkPlayer("b");
    const capped: any[] = [];
    for (let i = 0; i <= NPC_FORUM_ANSWERS_PER_PLAYER_PER_HOUR; i++) capped.push(await answer((await mkThread(b.id, `${tag} cap${i}`)).id, b.id));
    const answered = capped.filter((r) => r.replyId).length;
    check(`a player gets at most ${NPC_FORUM_ANSWERS_PER_PLAYER_PER_HOUR} answers an hour`,
      answered === NPC_FORUM_ANSWERS_PER_PLAYER_PER_HOUR && capped.at(-1)?.skipped === "player answered enough this hour", `${answered} answered`);
    // Phase 8 review: the cap was checked, then the slow AI call awaited, then
    // `[...recent, now]` written — so a burst all passed the check, and each
    // write dropped the others' stamps. A burst now gets exactly the cap.
    const c = await mkPlayer("c");
    const burstThreads = [];
    for (let i = 0; i < NPC_FORUM_ANSWERS_PER_PLAYER_PER_HOUR + 6; i++) burstThreads.push(await mkThread(c.id, `${tag} burst${i}`));
    delayMs = 150;
    let burst: any[] = [];
    try { burst = await Promise.all(burstThreads.map((t) => answer(t.id, c.id))); } finally { delayMs = 0; }
    const burstAnswered = burst.filter((r) => r.replyId).length;
    const stamps = content.answeredAt.get(c.id)?.length ?? 0;
    check(`a burst of ${burstThreads.length} posts at once still gets at most ${NPC_FORUM_ANSWERS_PER_PLAYER_PER_HOUR} answers, and every one is counted`,
      burstAnswered === NPC_FORUM_ANSWERS_PER_PLAYER_PER_HOUR && stamps === NPC_FORUM_ANSWERS_PER_PLAYER_PER_HOUR, `${burstAnswered} answered, ${stamps} counted`);

    // ── N5 ──
    console.log("\nN5 — wiring");
    const fs = stripComments(readFileSync("src/services/forumService.ts", "utf8"));
    const pr = fs.slice(fs.indexOf("private async publishReply("), fs.indexOf("public async resolveReport("));
    check("publishReply emits forum:reply_created (so only for replies that cleared moderation)",
      pr.includes('this.emit("forum:reply_created"') && (fs.match(/this\.emit\("forum:reply_created"/g) ?? []).length === 1);
    const idx = stripComments(readFileSync("src/index.ts", "utf8"));
    check("index.ts defers answerPlayer on forum:post_created and forum:reply_created",
      /forumService\.on\("forum:post_created"[\s\S]{0,200}defer\(\(\) => forumService\.content\.answerPlayer\(/.test(idx)
      && /forumService\.on\("forum:reply_created"[\s\S]{0,200}defer\(\(\) => forumService\.content\.answerPlayer\(\{[^}]*replyId/.test(idx));
    const fcs = stripComments(readFileSync("src/services/forumContentService.ts", "utf8"));
    check("the zero-caller handleNPCReply is gone (answerPlayer replaced it)", !fcs.includes("handleNPCReply"));

    // ── N6 ──
    console.log("\nN6 — a new player's thread on The Junction, end to end");
    hubNpcs = await prisma.forumMember.findMany({ where: { forum: { url: "junction.pub" }, user: { role: "npc" } }, select: { id: true, postCount: true, memory: true } });
    const name = `${tag}p`;
    const res = await fetch(`${BASE}/api/auth/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: name, email: `${name}@example.test`, password: "Passw0rd!s3" }) });
    const body: any = await res.json();
    if (!res.ok) throw new Error(`register failed ${res.status}: ${JSON.stringify(body)}`);
    socket = ioClient(BASE, { auth: { token: body.token }, transports: ["websocket"] });
    await new Promise<void>((ok, bad) => { socket.on("connect", () => ok()); socket.on("connect_error", (e: Error) => bad(e)); setTimeout(() => bad(new Error("connect timeout")), 15000); });
    await new Promise((ok) => socket.emit("authenticated", (x: any) => ok(x)));
    const run = (...args: string[]) => runSocketCommandText(socket, "forum", { args, terminalCols: 100, timeoutMs: 20000 });
    await run("register", "junction", name);
    await run("post", "junction", '"first night here"', '"which box should I start on?"');
    const mine = await prisma.post.findFirst({ where: { authorHandle: name, title: "first night here" } });
    let npcAnswer: { authorHandle: string; content: string } | null = null;
    for (let i = 0; i < 60 && mine && !npcAnswer; i++) {
      npcAnswer = await prisma.postReply.findFirst({ where: { postId: mine.id, author: { role: "npc" } }, select: { authorHandle: true, content: true } });
      if (!npcAnswer) await new Promise((ok) => setTimeout(ok, 1000));
    }
    check("the dev server answers a new player's thread with an NPC reply", !!mine && !!npcAnswer,
      mine ? (npcAnswer ? `${npcAnswer.authorHandle}: ${npcAnswer.content.slice(0, 60)}` : "no answer in 60s") : "the post was not created (moderation?)");
  } finally {
    socket?.disconnect();
    for (const m of hubNpcs) {
      await prisma.forumMember.update({ where: { id: m.id }, data: { postCount: m.postCount, memory: m.memory ?? [] } })
        .catch((e) => { fail++; console.log(`  [FAIL] cleanup — restore hub NPC ${m.id}: ${e}`); });
    }
    if (forumIds.length) await prisma.forum.deleteMany({ where: { id: { in: forumIds } } }).catch((e) => { fail++; console.log(`  [FAIL] cleanup — forums: ${e}`); });
    // The hub post N6 made, and the NPC answer on it, go with the player.
    await deleteRegisteredUsers(prisma).catch((e) => { fail++; console.log(`  [FAIL] cleanup — registered users: ${e}`); });
    await deleteFixtureUsers(prisma, userIds).catch((e) => { fail++; console.log(`  [FAIL] cleanup — users: ${e}`); });
    const gone = await deleteNewIdleNpcs(prisma, npcsBefore).catch((e) => { fail++; console.log(`  [FAIL] cleanup — npc handles: ${e}`); return [] as string[]; });
    if (gone.length) console.log(`  (removed ${gone.length} NPC handle account(s) only fixture content used: ${gone.join(", ")})`);
  }
  const left = await prisma.forum.count({ where: { id: { in: forumIds } } });
  check("every fixture forum is gone", left === 0, `${left} left`);
  const now = await prisma.forumMember.findMany({ where: { id: { in: hubNpcs.map((m) => m.id) } }, select: { id: true, postCount: true, memory: true } });
  const drift = hubNpcs.filter((m) => { const n = now.find((x) => x.id === m.id); return !n || n.postCount !== m.postCount || JSON.stringify(n.memory) !== JSON.stringify(m.memory ?? []); });
  check("the live hub's NPCs are as they were (postCount, memory)", drift.length === 0, `${hubNpcs.length} checked, ${drift.length} drifted`);

  console.log(`\n=== ${pass} PASS / ${fail} FAIL ===`);
  await prisma.$disconnect();
  process.stdout.write("", () => process.exit(fail > 0 ? 1 : 0));
}

main().catch(async (e) => {
  console.error(e);
  await deleteRegisteredUsers(prisma).catch((err) => console.error("cleanup — registered users:", err));
  await prisma.$disconnect();
  process.exit(1);
});
