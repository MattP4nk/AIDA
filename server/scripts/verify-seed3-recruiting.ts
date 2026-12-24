/**
 * SEED3 part 2 (2026-12-23) — The Recruiting Floor.
 *
 * Faction boards are members-only (FA), so a new player had nowhere to meet a
 * faction before joining one. The maintainer chose one shared board.
 *
 *   R1  the floor: level 1, open, not a faction board; each visible faction's
 *       leader has a pinned pitch, the hidden one (DarkNet) none
 *   R2  stocking a recruitment forum pins the pitches once (idempotent)
 *   R3  who answers: the leader, in their own pitch thread or when the player
 *       names exactly one faction — AI or the leader's pool, always ending
 *       with `faction join <name>`; two factions or none → the floor's NPC
 *       regulars; naming a faction elsewhere (the hub) is not recruiting
 *   R4  end to end: a new player asks about the Garrison and Commander Steele
 *       answers on the dev server
 *
 * The AI is stubbed in-process (aiService.generateOrThrow); R4 uses the dev
 * server's. Needs the dev server (R4). Fixtures are inactive forums, deleted
 * by id; the live floor's NPC rows are restored after R4.
 */
import "reflect-metadata";
import { io as ioClient } from "../../client/node_modules/socket.io-client/build/esm/index.js";
import { PrismaClient } from "@prisma/client";
import { deleteFixtureUsers } from "./lib/delete-fixture-user";
import { deleteNewIdleNpcs, snapshotNpcIds } from "./lib/npc-handles";
import { deleteRegisteredUsers } from "./lib/fixture-users";
import { freeIp } from "./lib/free-ip";
import { runSocketCommandText } from "./lib/socket-command";

const BASE = "http://localhost:3001";
const prisma = new PrismaClient();
let pass = 0, fail = 0;
function check(n: string, ok: boolean, d = "") {
  if (ok) { pass++; console.log(`  [PASS] ${n}${d ? ` — ${d}` : ""}`); }
  else { fail++; console.log(`  [FAIL] ${n}${d ? ` — ${d}` : ""}`); }
}

async function main() {
  console.log("\n=== SEED3: The Recruiting Floor ===");
  const { LEADER_PITCHES, LEADER_RECRUIT_ANSWERS, factionsNamedIn } = await import("../src/content/recruiting");
  const { forumPoolKey } = await import("../src/content/forumThreads");
  const { isFactionBoard } = await import("../src/services/forumAccessService");
  const { setupContainer, getService } = await import("../src/di/container");
  const TOKENS = await import("../src/di/tokens");
  const { Server: SocketIOServer } = await import("socket.io");
  const loggerMod: any = await import("../src/logger");
  setupContainer(new SocketIOServer() as any, prisma as any, (loggerMod.default ?? loggerMod) as any);
  getService<any>(TOKENS.MISSION_GENERATOR_SERVICE).stopMidnightScheduler?.();
  const content: any = getService<any>(TOKENS.FORUM_SERVICE).content;
  const ai: any = getService<any>(TOKENS.AI_SERVICE);
  let mode: "answer" | "nojoin" | "down" = "answer";
  ai.generateOrThrow = async () => {
    if (mode === "down") throw new Error("stub: AI down");
    return { response: JSON.stringify({ reply: mode === "answer" ? "We train our people. Report for orientation: faction join garrison" : "Discipline. Structure. Purpose. Think it over, recruit.", memoryEntry: null }) };
  };

  const npcsBefore = await snapshotNpcIds(prisma);
  const tag = `s3r${Date.now().toString(36)}`;
  const forumIds: string[] = [], userIds: string[] = [];
  let socket: any = null;
  let floorNpcs: Array<{ id: string; postCount: number; memory: any }> = [];
  try {
    // ── R1 ──
    console.log("\nR1 — the floor");
    const floor = await prisma.forum.findUnique({ where: { url: "recruiting.pub" }, include: { posts: { select: { title: true, isSticky: true, authorHandle: true } } } });
    check("The Recruiting Floor exists: level 1, open, no proxy, not a faction board",
      !!floor && floor.securityLevel === 1 && floor.isActive && !floor.requiresProxy && !floor.isHoneypot && !floor.factionId && !isFactionBoard(floor)
      && forumPoolKey({ isHoneypot: false, category: floor.category, factionShortName: null }) === "recruiting");
    const leaders = await prisma.aIPersona.findMany({ where: { type: "faction_leader" }, include: { faction: true } });
    const visible = leaders.filter((l) => !l.faction?.isHidden);
    const pitched = visible.filter((l) => floor?.posts.some((p) => p.isSticky && p.authorHandle === l.name && p.title === LEADER_PITCHES[l.faction!.shortName!]?.title));
    check("every visible faction's leader has a pinned pitch on the live floor", visible.length === 3 && pitched.length === 3, pitched.map((l) => l.name).join(", "));
    const hidden = await prisma.faction.findMany({ where: { isHidden: true }, select: { shortName: true } });
    check("a hidden faction does not recruit in the open", hidden.length > 0 && hidden.every((f) => !LEADER_PITCHES[f.shortName ?? ""]));
    check("factionsNamedIn reads names, short names and leaders",
      factionsNamedIn("is Commander Steele hiring?").join() === "garrison" && factionsNamedIn("gh0st or cyber corp?").join() === "dothackers,cybercorp" && factionsNamedIn("which one?").length === 0);

    // ── R2 ──
    console.log("\nR2 — stocking");
    const fx = await prisma.forum.create({ data: { name: `${tag} floor`, url: `${tag}.pub`, description: "fixture", category: "recruitment", securityLevel: 1, isActive: false } });
    forumIds.push(fx.id);
    await content.stockForum({ ...fx, faction: null });
    const again = await content.stockForum({ ...fx, faction: null });
    const fxPitches = await prisma.post.count({ where: { forumId: fx.id, isSticky: true, title: { in: Object.values(LEADER_PITCHES).map((p) => p.title) } } });
    check("a recruitment forum is stocked with the 3 pitches, once", fxPitches === 3 && again === 0, `${fxPitches} pitches, restock added ${again}`);

    // ── R3 ──
    console.log("\nR3 — who answers");
    const u = await prisma.user.create({ data: { username: `${tag}a`, email: `${tag}a@s3.test`, password: "x", homeIp: await freeIp(prisma), progress: { create: {} } } });
    userIds.push(u.id);
    await prisma.forumMember.create({ data: { userId: u.id, forumId: fx.id, handle: `${tag}a_h` } });
    const thread = (title: string, text: string) => prisma.post.create({ data: { forumId: fx.id, authorId: u.id, authorHandle: `${tag}a_h`, title, content: text } });
    const answers = (postId: string) => prisma.postReply.findMany({ where: { postId, authorId: { not: u.id } }, orderBy: { createdAt: "asc" } });
    const ask = (postId: string, text: string, replyId?: string) => content.answerPlayer({ postId, playerId: u.id, content: text, ...(replyId ? { replyId } : {}) });
    const reset = () => content.answeredAt.clear();

    mode = "answer";
    const g = await thread("Is the Garrison hiring?", "what do you actually do all day?");
    const r1 = await ask(g.id, "what do you actually do all day?");
    const a1 = await answers(g.id);
    check("naming one faction: its leader answers (AI), with the join command",
      r1.by === "Commander Steele" && r1.source === "ai" && a1.length === 1 && a1[0]!.authorHandle === "Commander Steele" && a1[0]!.content.includes("faction join garrison"), JSON.stringify(r1));
    mode = "nojoin";
    const g2 = await thread("garrison question", "pay?");
    await ask(g2.id, "pay?");
    const a2 = await answers(g2.id);
    check("an AI answer that forgets the way in gets it appended", a2[0]?.content.endsWith("faction join garrison") === true, a2[0]?.content.slice(-40));
    mode = "down";
    const c = await thread("CyberCorp benefits?", "dental?");
    const r3 = await ask(c.id, "dental?");
    const a3 = await answers(c.id);
    check("AI down: the leader's own pool line, addressed to the player",
      r3.by === "Director Chen" && r3.source === "pool" && LEADER_RECRUIT_ANSWERS.cybercorp!.some((l) => l.replace(/\{player\}/g, `${tag}a_h`) === a3[0]?.content), a3[0]?.content);
    reset();
    mode = "answer";
    const ghostPitch = await prisma.post.findFirstOrThrow({ where: { forumId: fx.id, title: LEADER_PITCHES.dothackers!.title } });
    const pr = await prisma.postReply.create({ data: { postId: ghostPitch.id, authorId: u.id, authorHandle: `${tag}a_h`, content: "how do I start?" } });
    const r4 = await ask(ghostPitch.id, "how do I start?", pr.id);
    check("a reply in a leader's pitch thread is answered by that leader, named or not", r4.by === "gh0st", JSON.stringify(r4));
    mode = "down";
    const p2 = await prisma.postReply.create({ data: { postId: ghostPitch.id, authorId: u.id, authorHandle: `${tag}a_h`, content: "hello?" } });
    const r5 = await ask(ghostPitch.id, "hello?", p2.id);
    const p3 = await prisma.postReply.create({ data: { postId: ghostPitch.id, authorId: u.id, authorHandle: `${tag}a_h`, content: "hello??" } });
    const r6 = await ask(ghostPitch.id, "hello??", p3.id);
    check("…the AI down, the leader's pool answers once per thread, then waits",
      r5.source === "pool" && r6.skipped === "pool already answered this player here", `${JSON.stringify(r5)} · ${JSON.stringify(r6)}`);
    mode = "answer";
    const leaderNames = new Set(leaders.map((l) => l.name));
    const two = await thread("Garrison vs dotHackers", "which is better?");
    const r7 = await ask(two.id, "which is better?");
    const none = await thread("which faction for a beginner?", "help");
    const r8 = await ask(none.id, "help");
    check("two factions named, or none: a floor regular answers, not a leader",
      !!r7.by && !leaderNames.has(r7.by) && !!r8.by && !leaderNames.has(r8.by), `${r7.by} · ${r8.by}`);
    const hub = await prisma.forum.create({ data: { name: `${tag} hub`, url: `${tag}h.pub`, description: "fixture", category: "public", securityLevel: 1, isActive: false } });
    forumIds.push(hub.id);
    await content.stockForum({ ...hub, faction: null });
    const hubPost = await prisma.post.create({ data: { forumId: hub.id, authorId: u.id, authorHandle: "x", title: "anyone in the Garrison?", content: "curious" } });
    const r9 = await content.answerPlayer({ postId: hubPost.id, playerId: u.id, content: "curious" });
    check("naming a faction on another forum is not recruiting: no leader answers there", !!r9.by && !leaderNames.has(r9.by), JSON.stringify(r9));

    // ── R4 ──
    console.log("\nR4 — a new player asks the Garrison, end to end");
    floorNpcs = await prisma.forumMember.findMany({ where: { forum: { url: "recruiting.pub" }, user: { role: "npc" } }, select: { id: true, postCount: true, memory: true } });
    const name = `${tag}p`;
    const res = await fetch(`${BASE}/api/auth/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: name, email: `${name}@example.test`, password: "Passw0rd!s3r" }) });
    const body: any = await res.json();
    if (!res.ok) throw new Error(`register failed ${res.status}: ${JSON.stringify(body)}`);
    socket = ioClient(BASE, { auth: { token: body.token }, transports: ["websocket"] });
    await new Promise<void>((ok, bad) => { socket.on("connect", () => ok()); socket.on("connect_error", (e: Error) => bad(e)); setTimeout(() => bad(new Error("connect timeout")), 15000); });
    await new Promise((ok) => socket.emit("authenticated", (x: any) => ok(x)));
    const run = (...args: string[]) => runSocketCommandText(socket, "forum", { args, terminalCols: 100, timeoutMs: 20000 });
    const scan = await run("scan");
    check("a new player's scan finds the floor", /recruiting\s+The Recruiting Floor/.test(scan), scan.replace(/\s+/g, " ").slice(0, 120));
    await run("register", "recruiting", name);
    await run("post", "recruiting", '"is the Garrison hiring"', '"what would I do in my first week?"');
    const mine = await prisma.post.findFirst({ where: { authorHandle: name, title: "is the Garrison hiring" } });
    let steele: { content: string } | null = null;
    for (let i = 0; i < 60 && mine && !steele; i++) {
      steele = await prisma.postReply.findFirst({ where: { postId: mine.id, authorHandle: "Commander Steele" }, select: { content: true } });
      if (!steele) await new Promise((ok) => setTimeout(ok, 1000));
    }
    check("Commander Steele answers on the dev server, with the way in", !!steele && steele.content.includes("faction join garrison"),
      steele ? steele.content.replace(/\s+/g, " ").slice(0, 90) : mine ? "no answer in 60s" : "the post was not created");
  } finally {
    socket?.disconnect();
    for (const m of floorNpcs) {
      await prisma.forumMember.update({ where: { id: m.id }, data: { postCount: m.postCount, memory: m.memory ?? [] } })
        .catch((e) => { fail++; console.log(`  [FAIL] cleanup — restore floor NPC ${m.id}: ${e}`); });
    }
    if (forumIds.length) await prisma.forum.deleteMany({ where: { id: { in: forumIds } } }).catch((e) => { fail++; console.log(`  [FAIL] cleanup — forums: ${e}`); });
    await deleteRegisteredUsers(prisma).catch((e) => { fail++; console.log(`  [FAIL] cleanup — registered users: ${e}`); });
    await deleteFixtureUsers(prisma, userIds).catch((e) => { fail++; console.log(`  [FAIL] cleanup — users: ${e}`); });
    const gone = await deleteNewIdleNpcs(prisma, npcsBefore).catch((e) => { fail++; console.log(`  [FAIL] cleanup — npc handles: ${e}`); return [] as string[]; });
    if (gone.length) console.log(`  (removed ${gone.length} NPC handle account(s) only fixture content used: ${gone.join(", ")})`);
  }
  const left = await prisma.forum.count({ where: { id: { in: forumIds } } });
  check("every fixture forum is gone", left === 0, `${left} left`);
  const now = await prisma.forumMember.findMany({ where: { id: { in: floorNpcs.map((m) => m.id) } }, select: { id: true, postCount: true, memory: true } });
  const drift = floorNpcs.filter((m) => { const n = now.find((x) => x.id === m.id); return !n || n.postCount !== m.postCount || JSON.stringify(n.memory) !== JSON.stringify(m.memory ?? []); });
  check("the live floor's NPCs are as they were (postCount, memory)", drift.length === 0, `${floorNpcs.length} checked, ${drift.length} drifted`);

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
