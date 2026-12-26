/**
 * SEED2 (2026-12-23) — a starter social space a new player can actually use.
 *
 *   H1  the hub: The Junction is level 1, public, proxy-free; stocked from
 *       its pool with the house rules ALWAYS pinned (deterministic control:
 *       a draw that would leave them out)
 *   H2  forum names: an id passes through unchanged; a short name / url /
 *       name resolves among active forums and the ones the player has found
 *       (FA, 2026-12-23: names reach unfound forums too — the entry rule in
 *       ForumAccessService.checkEntry decides, verify-fa-forum-access.ts)
 *   H3  the commands, as a fresh player over the socket: scan names what it
 *       found, the hints are real commands, a post reads in full with its
 *       replies, a quoted title survives
 *   H4  reading credits `forum_interaction` (and nothing else); the tutorial
 *       names commands that exist
 *   H5  textRows: wraps to the box, keeps every word and line break
 *
 * Needs the dev server (H3). Fixtures are private, inactive (no other
 * player's scan can find them) and deleted by id.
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
  console.log("\n=== SEED2: a starter social space ===");
  const { FORUM_THREAD_POOL, forumPoolKey } = await import("../src/content/forumThreads");
  const { FORUM_MIN_THREADS } = await import("../src/config/gameBalance");
  const { textRows } = await import("../src/services/commandModules/asciiBox");
  const { setupContainer, getService } = await import("../src/di/container");
  const TOKENS = await import("../src/di/tokens");
  const { Server: SocketIOServer } = await import("socket.io");
  const loggerMod: any = await import("../src/logger");
  setupContainer(new SocketIOServer() as any, prisma as any, (loggerMod.default ?? loggerMod) as any);
  getService<any>(TOKENS.MISSION_GENERATOR_SERVICE).stopMidnightScheduler?.();
  const forums: any = getService<any>(TOKENS.FORUM_SERVICE);
  const integration: any = getService<any>(TOKENS.MISSION_INTEGRATION_SERVICE);

  // Fixture forums are stocked with pool threads, which creates the NPC
  // handle accounts that do not exist yet; those are fixture residue too.
  const npcsBefore = await snapshotNpcIds(prisma);
  const tag = `s2${Date.now().toString(36)}`;
  const forumIds: string[] = [], userIds: string[] = [];
  let socket: any = null;
  try {
    // ── H1 ──
    console.log("\nH1 — the hub");
    const hub = await prisma.forum.findUnique({ where: { url: "junction.pub" }, include: { posts: { select: { title: true, isSticky: true } } } });
    check("The Junction exists: level 1, public, proxy-free, not a honeypot, no faction",
      !!hub && hub.securityLevel === 1 && hub.category === "public" && !hub.requiresProxy && !hub.isHoneypot && hub.isActive && !hub.factionId);
    check("the hub draws from the hub pool", !!hub && forumPoolKey({ isHoneypot: hub.isHoneypot, category: hub.category, factionShortName: null }) === "hub");
    const pinnedPool = FORUM_THREAD_POOL.hub.filter((t) => t.pinned);
    check("the hub pool pins exactly one thread (the house rules)", pinnedPool.length === 1, pinnedPool.map((t) => t.title).join(""));
    const rules = pinnedPool[0]!;
    const sticky = hub?.posts.filter((p) => p.isSticky) ?? [];
    check("the running server stocked the hub, its house rules the one sticky",
      !!hub && hub.posts.length >= FORUM_MIN_THREADS && sticky.length === 1 && sticky[0]!.title === rules.title, `${hub?.posts.length} posts`);

    const fixture = await prisma.forum.create({ data: { name: `${tag} hub`, url: `${tag}.pub`, description: "fixture", category: "public", securityLevel: 1, isActive: false } });
    forumIds.push(fixture.id);
    // A draw that leaves the FIRST pool entry out: Fisher–Yates with
    // random() = 0 rotates it to the end, past the slice. Without the
    // pinned-first rule the rules would not be posted.
    const realRandom = Math.random;
    Math.random = () => 0;
    try { await forums.content.stockForum({ ...fixture, faction: null }); } finally { Math.random = realRandom; }
    const fxPosts = await prisma.post.findMany({ where: { forumId: fixture.id }, select: { title: true, isSticky: true, isPinned: true } });
    const fxRules = fxPosts.find((p) => p.title === rules.title);
    check("the house rules are stocked and pinned even when the draw would skip them",
      !!fxRules && fxRules.isSticky && fxRules.isPinned && fxPosts.length === FORUM_MIN_THREADS, `${fxPosts.length} posts, rules ${fxRules ? "present" : "MISSING"}`);

    // ── H2 ──
    console.log("\nH2 — forum names");
    const u = await prisma.user.create({ data: { username: `${tag}u`, email: `${tag}u@s2.test`, password: "x", homeIp: await freeIp(prisma), progress: { create: {} } } });
    userIds.push(u.id);
    await prisma.forumDiscovery.create({ data: { userId: u.id, forumId: fixture.id, method: "scan_direct" } });
    const resolve = (ref: string) => forums.access.resolveForumRef(u.id, ref).then((id: string) => id, (e: Error) => `ERR ${e.message}`);
    const label = `${tag}`;
    const byName = await Promise.all([label, label.toUpperCase(), `${tag}.pub`, `${tag} hub`, `${tag} HUB`].map(resolve));
    check("a found forum resolves by short name, url and name, any case", byName.every((r) => r === fixture.id), byName.filter((r) => r !== fixture.id).join(" | "));
    const underground = await prisma.forum.findUniqueOrThrow({ where: { url: "underground.onion" } });
    check("an id passes through unchanged (the old behaviour)", (await resolve(underground.id)) === underground.id);
    const byGuess = await resolve("underground");
    check("an active forum not yet found resolves by name (the entry rule decides, not the name)", byGuess === underground.id, byGuess.slice(0, 70));
    const hidden = await prisma.forum.create({ data: { name: `${tag} dark`, url: `${tag}dark.pub`, description: "fixture", category: "public", securityLevel: 1, isActive: false } });
    forumIds.push(hidden.id);
    const byInactive = await resolve(`${tag}dark`);
    check("an inactive forum the player has not found does not resolve by name", byInactive.startsWith("ERR ") && /forum scan/.test(byInactive), byInactive.slice(0, 70));
    const twin = await prisma.forum.create({ data: { name: `${tag} twin`, url: `${tag}.twin`, description: "fixture", category: "public", securityLevel: 1, isActive: false } });
    forumIds.push(twin.id);
    await prisma.forumDiscovery.create({ data: { userId: u.id, forumId: twin.id, method: "scan_direct" } });
    const ambiguous = await resolve(label);
    check("a short name two found forums share is refused, naming both ids", ambiguous.startsWith("ERR ") && ambiguous.includes(fixture.id) && ambiguous.includes(twin.id), ambiguous.slice(0, 60));

    // ── H4 ──
    console.log("\nH4 — reading counts, and the tutorial says so");
    const kinds: string[] = [];
    const realMI = forums.missionIntegration;
    forums.missionIntegration = { onForumActivity: async (_u: string, kind: string) => { kinds.push(kind); } };
    let readRows = -1;
    try {
      const anyPost = await prisma.post.findFirstOrThrow({ where: { forumId: fixture.id } });
      await forums.readPost(u.id, fixture.id, anyPost.id);
      // Phase 8 review: every read counted, so re-reading one post (`forum read`
      // re-reads it to page replies, too) farmed "N forum activities".
      await forums.readPost(u.id, fixture.id, anyPost.id);
      await forums.readPost(u.id, fixture.id, anyPost.id);
      readRows = await prisma.postRead.count({ where: { userId: u.id, postId: anyPost.id } });
    } finally { forums.missionIntegration = realMI; }
    check("reading a post reports forum activity of kind \"read\"", kinds[0] === "read", kinds.join(","));
    check("…ONCE per post: reading it twice more reports nothing", kinds.length === 1 && readRows === 1, `${kinds.length} report(s), ${readRows} read row(s)`);
    const credited: string[] = [];
    const realMS = integration.missionService;
    integration.missionService = {
      getPlayerMissions: async () => [{ missionId: "m1", status: "active", objectives: [
        { id: "any", type: "forum_interaction", current: 0, target: 1 },
        { id: "post", type: "forum_post", current: 0, target: 1 },
        { id: "reply", type: "forum_reply", current: false, target: true, metadata: { threadId: "p1" } },
      ] }],
      creditObjective: async (_u: string, _m: string, objectiveId: string) => { credited.push(objectiveId); },
      updateObjective: async (_u: string, _m: string, objectiveId: string) => { credited.push(objectiveId); },
    };
    try { await integration.onForumActivity(u.id, "read", fixture.id, "p1"); } finally { integration.missionService = realMS; }
    check("a read credits forum_interaction and nothing else", credited.join(",") === "any", credited.join(",") || "none");
    const tut = stripComments(readFileSync("src/services/tutorialService.ts", "utf8"));
    const step6 = tut.slice(tut.indexOf('title: "Going Dark"'), tut.indexOf("— The Architect", tut.indexOf('title: "Going Dark"')));
    check("tutorial step 6 names real commands (no `forum list`-only, no one-argument `forum read <id>`)",
      step6.includes("forum access junction") && step6.includes("forum read junction <postId>") && !/forum read <id>/.test(step6) && !/forum post <id>/.test(step6));

    // ── H5 ──
    console.log("\nH5 — long text in a box");
    const text = "first line is short\n\n" + "word ".repeat(60).trim() + "\nlast";
    const rows = textRows(text, 48, "  ");
    const widest = Math.max(...rows.map((r) => (`  ${r.label}${r.value}`).length));
    const words = rows.map((r) => r.value).join(" ").split(/\s+/).filter(Boolean);
    check("every row fits the box (boxLine would truncate)", widest <= 48, `widest ${widest}`);
    check("no word is lost and line breaks are kept", words.length === text.split(/\s+/).filter(Boolean).length && rows[1]!.value === "" && rows.at(-1)!.value === "last");

    // ── H3 ──
    console.log("\nH3 — as a new player");
    const name = `${tag}p`;
    const res = await fetch(`${BASE}/api/auth/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: name, email: `${name}@example.test`, password: "Passw0rd!s2" }) });
    const body: any = await res.json();
    if (!res.ok) throw new Error(`register failed ${res.status}: ${JSON.stringify(body)}`);
    socket = ioClient(BASE, { auth: { token: body.token }, transports: ["websocket"] });
    await new Promise<void>((ok, bad) => { socket.on("connect", () => ok()); socket.on("connect_error", (e: Error) => bad(e)); setTimeout(() => bad(new Error("connect timeout")), 15000); });
    await new Promise((ok) => socket.emit("authenticated", (a: any) => ok(a)));
    const run = (...args: string[]) => runSocketCommandText(socket, "forum", { args, terminalCols: 100, timeoutMs: 15000 });

    const scan = await run("scan");
    check("scan names what it found and how to open it", /junction\s+The Junction/.test(scan) && /tech\s+Tech Discussion Board/.test(scan) && scan.includes("forum access junction"));
    const listed = await run("list");
    check("`forum list` lists (the tutorial's word)", listed.includes("DISCOVERED FORUMS") && listed.includes("forum access junction"));
    const access = await run("access", "junction");
    check("the board's own hints are real commands", access.includes("forum read junction <postId>") && access.includes("forum register junction <handle>") && !/forum read <postId>/.test(access));
    const hubPosts = await prisma.post.findMany({ where: { forumId: hub!.id, isHidden: false }, orderBy: [{ isSticky: "desc" }, { isPinned: "desc" }, { createdAt: "desc" }], take: 8 });
    const flatAccess = access.replace(/[║\s]+/g, " ");
    const cut = hubPosts.filter((p) => !flatAccess.includes(p.title.replace(/\s+/g, " ")) || !flatAccess.includes(p.id));
    check("every listed post shows its full title and its id (the box cut titles to 17 characters)", cut.length === 0, cut.map((p) => p.title).join(" | ") || `${hubPosts.length} posts`);
    const rulesPost = await prisma.post.findFirstOrThrow({ where: { forumId: hub!.id, title: rules.title } });
    const read = await run("read", "junction", rulesPost.id);
    const lastWords = rulesPost.content.split(/\s+/).slice(-4).join(" ");
    check("a post reads in full (it showed its first ~46 characters)", read.replace(/[║\s]+/g, " ").includes(lastWords), lastWords);
    const intro = await prisma.post.findFirst({ where: { forumId: hub!.id, replyCount: { gt: 0 } }, include: { replies: true } });
    if (!intro) {
      check("a hub thread with replies exists to read", false, "none — the pool's replies were not stocked");
    } else {
      const withReplies = (await run("read", "junction", intro.id)).replace(/[║\s]+/g, " ");
      check("replies are shown under the post", withReplies.includes(`REPLIES (${intro.replies.length})`) && intro.replies.every((r) => withReplies.includes(`${r.authorHandle}:`)));
    }
    const refused = await run("access", "underground");
    const me = await prisma.user.findUniqueOrThrow({ where: { username: name }, select: { id: true } });
    const leaked = await prisma.forumDiscovery.count({ where: { userId: me.id, forumId: underground.id } });
    check("the Underground Market, asked for by name, is refused and not recorded as found",
      /requires a proxy|level 4/.test(refused) && leaked === 0, `${refused.replace(/\s+/g, " ").slice(0, 80)} · discovery rows ${leaked}`);
    await run("register", "junction", name);
    await runSocketCommandText(socket, "forum", { args: ["post", "junction", '"meet at the gateway"', '"tonight, 10.10.10.1"'], terminalCols: 100, timeoutMs: 15000 });
    const mine = await prisma.post.findFirst({ where: { forumId: hub!.id, authorHandle: name } });
    check("a quoted title survives (a new player can post as the rules say)", mine?.title === "meet at the gateway" && mine?.content === "tonight, 10.10.10.1", mine ? `${mine.title} / ${mine.content}` : "no post");
    // Flags may stand before the title (lineSyntax's forum layout; the handler takes them out first).
    await runSocketCommandText(socket, "forum", { args: ["post", "junction", "--tags", "rdv,tonight", '"the second"', '"body two"'], terminalCols: 100, timeoutMs: 15000 });
    const second = await prisma.post.findFirst({ where: { forumId: hub!.id, authorHandle: name, title: "the second" } });
    check("`forum post junction --tags a,b \"title\" \"text\"` — tags before the title — keeps the title, the text and the tags (was: titled \"--tags\")",
      second?.content === "body two" && second.tags.join(",") === "rdv,tonight",
      second ? `${second.title} / ${second.content} / ${second.tags}` : `no post titled "the second": ${(await prisma.post.findMany({ where: { forumId: hub!.id, authorHandle: name }, select: { title: true } })).map((p) => p.title).join(", ")}`);
    const after = await run("access", "junction");
    check("once registered, the hint shows the real post command", after.includes('forum post junction "title" "text"'));
  } finally {
    socket?.disconnect();
    if (forumIds.length) await prisma.forum.deleteMany({ where: { id: { in: forumIds } } }).catch((e) => { fail++; console.log(`  [FAIL] cleanup — forums: ${e}`); });
    await deleteRegisteredUsers(prisma).catch((e) => { fail++; console.log(`  [FAIL] cleanup — registered users: ${e}`); });
    await deleteFixtureUsers(prisma, userIds).catch((e) => { fail++; console.log(`  [FAIL] cleanup — users: ${e}`); });
    const gone = await deleteNewIdleNpcs(prisma, npcsBefore).catch((e) => { fail++; console.log(`  [FAIL] cleanup — npc handles: ${e}`); return [] as string[]; });
    if (gone.length) console.log(`  (removed ${gone.length} NPC handle account(s) only fixture content used: ${gone.join(", ")})`);
  }
  const left = await prisma.forum.count({ where: { id: { in: forumIds } } });
  check("every fixture forum is gone", left === 0, `${left} left`);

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
