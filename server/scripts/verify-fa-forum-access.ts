/**
 * FA (2026-12-23) — one entry rule for every forum door.
 *
 * Before: `accessForum` discovered ANY forum it was handed an id for, with no
 * level check; read, search, tags, member lists and profiles checked nothing;
 * a faction's board took anyone; the `--proxy` FLAG stood in for a proxy.
 * And `forum access` listed 5 posts with no way to see the rest.
 *
 *   E1  level: an unfound forum is entered only if `forum scan` would find it
 *       now — by id or by name; refused entry records nothing
 *   E2  every door refuses an unfound out-of-reach forum (13 of them)
 *   E3  proxy: a live proxy connection, not the flag; checked on every visit
 *   F1  a faction's board: its members only, whatever their level; outsiders
 *       see it named under "Members only" and never enter it
 *   F2  leaving the faction locks you out of a board you registered on —
 *       reading, posting, the listing, the live feed, moderating
 *   F3  a forum that merely HAS a factionId (honeypot, market) stays open
 *   P1  paging: posts and replies a page at a time, hidden ones never shown
 *       or counted; over the socket, the hints lead to the next page
 *   L1  live feed, end to end on the dev server: a member who leaves the
 *       faction stops receiving the board's posts mid-session
 *
 * Needs the dev server (P1 socket part, L1). Fixtures are private (inactive,
 * or a fixture faction's board) and deleted by id.
 */
import "reflect-metadata";
import { io as ioClient } from "../../client/node_modules/socket.io-client/build/esm/index.js";
import { PrismaClient } from "@prisma/client";
import { readFileSync } from "node:fs";
import { stripComments } from "./lib/strip-comments";
import { deleteFixtureUsers } from "./lib/delete-fixture-user";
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
const err = (p: Promise<unknown>) => p.then(() => "OK", (e: Error) => `ERR ${e.message}`);

async function main() {
  console.log("\n=== FA: forum entry rule ===");
  const { setupContainer, getService } = await import("../src/di/container");
  const TOKENS = await import("../src/di/tokens");
  const { Server: SocketIOServer } = await import("socket.io");
  const loggerMod: any = await import("../src/logger");
  setupContainer(new SocketIOServer() as any, prisma as any, (loggerMod.default ?? loggerMod) as any);
  getService<any>(TOKENS.MISSION_GENERATOR_SERVICE).stopMidnightScheduler?.();
  const forums: any = getService<any>(TOKENS.FORUM_SERVICE);
  const access: any = forums.access;
  const factions: any = getService<any>(TOKENS.FACTION_SERVICE);

  const tag = `fa${Date.now().toString(36)}`;
  const userIds: string[] = [], forumIds: string[] = [];
  let factionId: string | null = null;
  const sockets: any[] = [];
  const mkUser = async (s: string) => {
    const u = await prisma.user.create({ data: { username: `${tag}${s}`, email: `${tag}${s}@fa.test`, password: "x", homeIp: await freeIp(prisma), progress: { create: { networking: 10, hacking: 10, socialEng: 5 } } } });
    userIds.push(u.id);
    return u;
  };
  const mkForum = async (s: string, data: Record<string, unknown>) => {
    const f = await prisma.forum.create({ data: { name: `${tag} ${s}`, url: `${tag}${s}.pub`, description: "fixture", category: "public", securityLevel: 1, isActive: false, ...data } });
    forumIds.push(f.id);
    return f;
  };
  const mkPost = (forumId: string, title: string, extra: Record<string, unknown> = {}) =>
    prisma.post.create({ data: { forumId, authorId: userIds[0]!, authorHandle: `${tag}h`, title, content: `${title} body`, ...extra } });
  const found = (userId: string, forumId: string) => prisma.forumDiscovery.count({ where: { userId, forumId } });

  try {
    const a = await mkUser("a");

    // ── E1 ──
    console.log("\nE1 — level, by id and by name");
    const l1 = await mkForum("l1", {});
    const l3 = await mkForum("l3", { securityLevel: 3 });
    const r1 = await err(access.accessForum(a.id, l3.id));
    check("a level-1 player is refused a level-3 forum by id", /level 3 forum — it needs Networking 40 and Hacking 30/.test(r1), r1);
    check("…and the refusal records nothing (it used to auto-discover)", (await found(a.id, l3.id)) === 0);
    const r2 = await err(access.accessForum(a.id, l1.id));
    const d1 = await prisma.forumDiscovery.findFirst({ where: { userId: a.id, forumId: l1.id } });
    check("an unfound forum in reach is entered by id and recorded as found", r2 === "OK" && d1?.method === "direct_access", `${r2} · ${d1?.method}`);
    const active3 = await mkForum("act3", { securityLevel: 3, isActive: true });
    const byName = await access.resolveForumRef(a.id, `${tag}act3`);
    const r3 = await err(access.accessForum(a.id, byName));
    check("a name reaches an unfound active forum, and the level still refuses", byName === active3.id && /level 3/.test(r3), r3);
    await prisma.playerProgress.update({ where: { userId: a.id }, data: { networking: 40, hacking: 30 } });
    const r4 = await err(access.accessForum(a.id, active3.id));
    check("with Networking 40 / Hacking 30 the same forum opens", r4 === "OK", r4);
    await prisma.playerProgress.update({ where: { userId: a.id }, data: { networking: 10, hacking: 10 } });
    const r5 = await err(access.accessForum(a.id, active3.id));
    check("once found, a forum stays open after the skills drop (found is found)", r5 === "OK", r5);

    // ── E2 ──
    console.log("\nE2 — every door");
    const shut = await mkForum("shut", { securityLevel: 3 });
    const sp = await mkPost(shut.id, `${tag} shut post`, { tags: ["x"] });
    const reply = await prisma.postReply.create({ data: { postId: sp.id, authorId: a.id, authorHandle: `${tag}h`, content: "r" } });
    // Registered through the old hole: a membership but no discovery.
    await prisma.forumMember.create({ data: { userId: a.id, forumId: shut.id, handle: `${tag}ah`, isAdmin: true } });
    const doors: Array<[string, () => Promise<unknown>]> = [
      ["readPost", () => forums.readPost(a.id, shut.id, sp.id)],
      ["searchPosts", () => forums.searchPosts(a.id, shut.id, "shut")],
      ["getPostsByTag", () => forums.getPostsByTag(a.id, shut.id, "x")],
      ["getForumMembers", () => forums.getForumMembers(a.id, shut.id)],
      ["getMemberProfile", () => forums.getMemberProfile(a.id, shut.id, `${tag}ah`)],
      ["getPosts", () => forums.getPosts(a.id, shut.id)],
      ["getReplies", () => forums.getReplies(a.id, shut.id, sp.id)],
      ["createPost", () => forums.createPost(a.id, shut.id, "t", "c")],
      ["createReply", () => forums.createReply(a.id, shut.id, sp.id, "c")],
      ["voteOnPost", () => forums.voteOnPost(a.id, shut.id, sp.id, 1)],
      ["voteOnReply", () => forums.voteOnReply(a.id, shut.id, reply.id, 1)],
      ["reportContent", () => forums.moderation.reportContent(a.id, shut.id, sp.id, undefined, "r")],
      ["pinPost (forum moderator)", () => forums.moderation.pinPost(a.id, shut.id, sp.id)],
      ["registerForumAccount", () => access.registerForumAccount(a.id, shut.id, `${tag}x`)],
    ];
    const open: string[] = [];
    for (const [name, call] of doors) if (!/level 3/.test(await err(call()))) open.push(name);
    check(`all ${doors.length} doors refuse an unfound level-3 forum, a stale membership notwithstanding`, open.length === 0, open.join(", ") || "none open");
    const after = await prisma.post.findUniqueOrThrow({ where: { id: sp.id } });
    check("…and nothing was written (no view, no vote, no pin, no post)", after.viewCount === 0 && after.votes === 0 && !after.isPinned
      && (await prisma.post.count({ where: { forumId: shut.id } })) === 1 && (await found(a.id, shut.id)) === 0);

    // ── E3 ──
    console.log("\nE3 — proxy");
    const px = await mkForum("px", { requiresProxy: true });
    const p1 = await err(access.accessForum(a.id, px.id));
    check("a proxy-only forum is refused without a proxy", /requires a proxy/.test(p1), p1);
    const p2 = await err(access.accessForum(a.id, px.id, true));
    check("the --proxy flag with no proxy connected is refused (it used to count)", /No proxy connected/.test(p2), p2);
    const p3 = await err(access.scanForForums(a.id, true));
    check("`forum scan --proxy` with no proxy is refused (it used to reach levels 4-5)", /No proxy connected/.test(p3), p3);
    await prisma.forumDiscovery.create({ data: { userId: a.id, forumId: px.id, method: "scan_proxy" } });
    const pxPost = await mkPost(px.id, `${tag} px post`);
    const p4 = await err(forums.readPost(a.id, px.id, pxPost.id));
    check("found earlier, a proxy-only forum's posts still need the proxy now (read checked nothing)", /requires a proxy/.test(p4), p4);

    // ── F1-F3 ──
    console.log("\nF1-F3 — faction boards");
    const fx = await prisma.faction.create({ data: { name: `${tag} Cell`, shortName: `${tag}c`, description: "fixture" } });
    factionId = fx.id;
    const board = await mkForum("board", { category: "faction", factionId: fx.id, securityLevel: 3, isActive: true });
    const bp = await mkPost(board.id, `${tag} board post`);
    const f1 = await err(access.accessForum(a.id, board.id));
    check("an outsider is refused a faction's board", new RegExp(`members of ${tag} Cell only`).test(f1), f1);
    await prisma.forumDiscovery.create({ data: { userId: a.id, forumId: board.id, method: "scan_direct" } });
    const f2 = await err(forums.readPost(a.id, board.id, bp.id));
    check("…even holding a discovery row (found while a member, say)", /members of .* only/.test(f2), f2);
    await prisma.forumDiscovery.deleteMany({ where: { userId: a.id, forumId: board.id } });
    const scanA = await access.scanForForums(a.id);
    check("the outsider's scan names the board under Members only and finds nothing of it",
      (scanA.membersOnly ?? []).includes(`${tag} board (${tag} Cell)`) && !scanA.forums.some((f: any) => f.id === board.id)
      && !scanA.requiresHigherSkills.some((s: string) => s.startsWith(`${tag} board`)) && (await found(a.id, board.id)) === 0);

    const b = await mkUser("b");
    await prisma.factionMember.create({ data: { userId: b.id, factionId: fx.id } });
    await prisma.factionStanding.create({ data: { userId: b.id, factionId: fx.id, isAllied: true, isNeutral: false } });
    const scanB = await access.scanForForums(b.id);
    check("a level-1 member's scan finds their level-3 board", scanB.forums.some((f: any) => f.id === board.id));
    const f3 = await err(access.registerForumAccount(b.id, board.id, `${tag}bh`));
    await prisma.forumMember.update({ where: { userId_forumId: { userId: b.id, forumId: board.id } }, data: { isAdmin: true } });
    const f4 = await err(forums.readPost(b.id, board.id, bp.id));
    check("the member registers and reads", f3 === "OK" && f4 === "OK", `${f3} · ${f4}`);
    // A handle is the username rule (code review 2026-12-26): the forum
    // dialog sends the whole HANDLE input, and any text was stored.
    const badHandles = ["The Real Admin", "x".repeat(21), "ab", `q"uote`, "dot.ted", ""];
    // A player's refusal is not a server error (code review 2026-12-26):
    // every typo'd handle wrote an ERROR line with a stack.
    const logged: string[] = [];
    const savedError = (access as any).logger.error;
    (access as any).logger.error = (_o: unknown, msg: string) => { logged.push(msg); };
    const refusedHandles = await Promise.all(badHandles.map((h) => err(access.registerForumAccount(b.id, board.id, h))));
    const refusedLogs = logged.length;
    const broken = await err(access.registerForumAccount(b.id, {} as any, `${tag}ok2`));
    (access as any).logger.error = savedError;
    check("refusals write no error log; an unexpected failure still does (CONTROL: a malformed query)",
      refusedLogs === 0 && logged.length === 1 && broken.startsWith("ERR"), `refusals logged ${refusedLogs}; after the control ${logged.length} (${broken.slice(0, 60)})`);
    // The rule at every site, not only the one exercised above: a catch that
    // logs the error it caught skips a GameError (a refusal the player sees).
    const catchLogs = ["forumAccessService", "forumService", "forumModerationService"].flatMap((f) => {
      const src = stripComments(readFileSync(`src/services/${f}.ts`, "utf8"), `${f}.ts`);
      return [...src.matchAll(/^.*this\.logger\.error\(\{ err: error \}.*$/gm)].map((m) => ({ f, line: m[0].trim(), guarded: /^if \(!\(error instanceof GameError\)\) this\.logger\.error/.test(m[0].trim()) }));
    });
    const unguarded = catchLogs.filter((c) => !c.guarded);
    check(`all ${catchLogs.length} catch-and-log sites in the three forum services skip a GameError`, catchLogs.length >= 25 && unguarded.length === 0,
      unguarded.map((c) => `${c.f}: ${c.line.slice(0, 70)}`).join(" | "));
    check("a handle that is not 3-20 letters, digits, _ or - is refused, saying so", refusedHandles.every((r) => /handle is 3-20 characters/.test(r)),
      JSON.stringify(refusedHandles));
    const good = await err(access.registerForumAccount(b.id, board.id, `${tag}_ok-1`));
    check("CONTROL: a valid handle passes the rule (refused only as already registered)", /Already registered/.test(good), good);
    // Taken ignoring case (code review 2026-12-26): `GH0ST` beside `gh0st`.
    const twin = await mkUser("tw");
    await prisma.factionMember.create({ data: { userId: twin.id, factionId: fx.id } });
    await prisma.factionStanding.create({ data: { userId: twin.id, factionId: fx.id, isAllied: true, isNeutral: false } });
    const lookalike = await err(access.registerForumAccount(twin.id, board.id, `${tag}BH`));
    check("a handle differing only in case from a member's is taken", /Handle already taken/.test(lookalike), lookalike);
    const own = await err(access.registerForumAccount(twin.id, board.id, `${tag}tw`));
    check("CONTROL: the same player registers under a handle of their own", own === "OK", own);
    check("the board is in the member's live feed", (await access.getLiveFeedForums(b.id)).includes(board.id));

    const left = await factions.leaveFaction(b.id);
    const lockout: Array<[string, () => Promise<unknown>]> = [
      ["access", () => access.accessForum(b.id, board.id)],
      ["read", () => forums.readPost(b.id, board.id, bp.id)],
      ["post", () => forums.createPost(b.id, board.id, "t", "c")],
      ["pin (as the board's moderator)", () => forums.moderation.pinPost(b.id, board.id, bp.id)],
    ];
    const stillIn: string[] = [];
    for (const [name, call] of lockout) if (!/members of .* only/.test(await err(call()))) stillIn.push(name);
    check("after leaving the faction: no access, read, post or moderation", left.success && stillIn.length === 0, stillIn.join(", ") || `left: ${left.message}`);
    check("…the board is gone from their forum list and their live feed",
      !(await access.getDiscoveredForums(b.id)).some((f: any) => f.id === board.id) && !(await access.getLiveFeedForums(b.id)).includes(board.id));

    const market = await mkForum("market", { category: "underground", factionId: fx.id, isHoneypot: true });
    const f5 = await err(access.accessForum(a.id, market.id));
    check("a forum that only HAS a factionId (honeypot, market) is open by level", f5 === "OK", f5);

    // ── P1 ──
    console.log("\nP1 — paging");
    const pg = await mkForum("pg", {});
    const titles: string[] = [];
    for (let i = 0; i < 11; i++) { titles.push(`${tag} t${i}`); await mkPost(pg.id, titles[i]!, { createdAt: new Date(Date.now() - (11 - i) * 60_000) }); }
    await mkPost(pg.id, `${tag} BLOCKED`, { isHidden: true });
    const page1 = await forums.getPosts(a.id, pg.id, 1, 8);
    const page2 = await forums.getPosts(a.id, pg.id, 2, 8);
    const seen = [...page1.posts, ...page2.posts].map((p: any) => p.title);
    check("posts page 8 + 3, the hidden one neither listed nor counted",
      page1.posts.length === 8 && page1.hasMore && page2.posts.length === 3 && !page2.hasMore && page1.total === 11
      && new Set(seen).size === 11 && !seen.includes(`${tag} BLOCKED`), `${page1.posts.length}+${page2.posts.length} of ${page1.total}`);
    const thread = await mkPost(pg.id, `${tag} thread`);
    for (let i = 0; i < 12; i++) await prisma.postReply.create({ data: { postId: thread.id, authorId: a.id, authorHandle: `${tag}r${i}`, content: `reply ${i}`, createdAt: new Date(Date.now() - (12 - i) * 1000) } });
    await prisma.postReply.create({ data: { postId: thread.id, authorId: a.id, authorHandle: `${tag}hid`, content: "blocked reply", isHidden: true } });
    const rp1 = await forums.getReplies(a.id, pg.id, thread.id, 1);
    const rp2 = await forums.getReplies(a.id, pg.id, thread.id, 2);
    check("replies page 10 + 2, oldest first, the hidden one excluded",
      rp1.replies.length === 10 && rp2.replies.length === 2 && rp1.total === 12 && rp1.replies[0].content === "reply 0" && rp2.replies[1].content === "reply 11");
    const acc = await access.accessForum(a.id, pg.id);
    check("accessForum no longer carries its own (unfiltered) post list; its count skips hidden posts",
      !("posts" in acc) && !("posts" in acc.forum) && acc.forum._count.posts === 12, `count ${acc.forum._count?.posts}`);

    // Over the socket, as a registered player.
    const reg = async (s: string) => {
      const name = `${tag}${s}`;
      const res = await fetch(`${BASE}/api/auth/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: name, email: `${name}@example.test`, password: "Passw0rd!fa" }) });
      const body: any = await res.json();
      if (!res.ok) throw new Error(`register failed ${res.status}: ${JSON.stringify(body)}`);
      const user = await prisma.user.findUniqueOrThrow({ where: { username: name }, select: { id: true } });
      return { name, token: body.token as string, id: user.id };
    };
    const connect = async (token: string) => {
      const s = ioClient(BASE, { auth: { token }, transports: ["websocket"] });
      sockets.push(s);
      await new Promise<void>((ok, bad) => { s.on("connect", () => ok()); s.on("connect_error", (e: Error) => bad(e)); setTimeout(() => bad(new Error("connect timeout")), 15000); });
      await new Promise((ok) => s.emit("authenticated", (x: any) => ok(x)));
      return s;
    };
    const c = await reg("c");
    await prisma.forumDiscovery.create({ data: { userId: c.id, forumId: pg.id, method: "scan_direct" } });
    const cs = await connect(c.token);
    const run = (s: any, ...args: string[]) => runSocketCommandText(s, "forum", { args, terminalCols: 100, timeoutMs: 15000 });
    const flat = (t: string) => t.replace(/[║│\s]+/g, " ");
    const o1 = flat(await run(cs, "access", `${tag}pg`));
    const o2 = flat(await run(cs, "access", `${tag}pg`, "2"));
    const all = [...page1.posts, ...page2.posts, thread];
    const shown = titles.concat(`${tag} thread`).filter((t) => o1.includes(t) || o2.includes(t));
    const ids = all.filter((p: any) => o1.includes(p.id) || o2.includes(p.id)).length;
    check("`forum access <name>` pages: page 1 points to page 2, both together show every visible post",
      o1.includes("page 1 of 2") && o1.includes(`More: forum access ${tag}pg 2`) && o2.includes("page 2 of 2") && shown.length === 12 && ids === 12 && !o1.includes("BLOCKED") && !o2.includes("BLOCKED"),
      `${shown.length}/12 shown; missing ${titles.concat(`${tag} thread`).filter((t) => !shown.includes(t)).join(", ") || "none"}; p1 ${o1.includes("page 1 of 2")} more ${o1.includes(`More: forum access ${tag}pg 2`)} p2 ${o2.includes("page 2 of 2")}`);
    const o3 = flat(await run(cs, "access", `${tag}pg`, "0"));
    check("a page that is not a positive number is a usage error", o3.includes("Usage: forum access <forum> [page]"), o3.slice(0, 60));
    const t1 = flat(await run(cs, "read", `${tag}pg`, thread.id));
    const t2 = flat(await run(cs, "read", `${tag}pg`, thread.id, "2"));
    check("`forum read` pages replies: 1-10 of 12 then 11-12, the hint names the next page as typed",
      t1.includes("REPLIES (1-10 of 12)") && t1.includes(`forum read ${tag}pg <postId> 2`) && t2.includes("REPLIES (11-12 of 12)")
      && t2.includes(`${tag}r11:`) && !t1.includes(`${tag}r10:`) && !t1.includes("blocked reply") && !t2.includes("blocked reply"),
      `${t1.match(/REPLIES \([^)]*\)/)?.[0]} · ${t2.match(/REPLIES \([^)]*\)/)?.[0]} · more ${t1.includes(`forum read ${tag}pg <postId> 2`)}`);

    // ── L1 ──
    console.log("\nL1 — the live feed follows faction membership (dev server)");
    const d = await reg("d"), e = await reg("e");
    for (const m of [d, e]) {
      await prisma.factionMember.create({ data: { userId: m.id, factionId: fx.id } });
      // Registration seeds a standing with every faction.
      await prisma.factionStanding.upsert({ where: { userId_factionId: { userId: m.id, factionId: fx.id } }, update: { isAllied: true, isNeutral: false }, create: { userId: m.id, factionId: fx.id, isAllied: true, isNeutral: false } });
    }
    const ds = await connect(d.token), es = await connect(e.token);
    const rd = await run(ds, "register", `${tag}board`, `${tag}dh`);
    const re = await run(es, "register", `${tag}board`, `${tag}eh`);
    check("two level-1 members register on their level-3 board over the socket",
      (await prisma.forumMember.count({ where: { forumId: board.id, userId: { in: [d.id, e.id] } } })) === 2, flat(rd + re).slice(0, 80));
    const heard = (s: any, title: string, ms = 4000) => new Promise<boolean>((ok) => {
      const on = (p: any) => { if (p?.title === title || p?.post?.title === title) { s.off("forum:new-post", on); ok(true); } };
      s.on("forum:new-post", on);
      setTimeout(() => { s.off("forum:new-post", on); ok(false); }, ms);
    });
    const postAs = (s: any, title: string) => runSocketCommandText(s, "forum", { args: ["post", `${tag}board`, `"${title}"`, '"fixture"'], terminalCols: 100, timeoutMs: 15000 });
    const before = heard(ds, `${tag} one`), echo1 = heard(es, `${tag} one`);
    await postAs(es, `${tag} one`);
    const [b1, e1] = await Promise.all([before, echo1]);
    check("control: while a member, D hears E's post live", b1 && e1, `D ${b1} · E ${e1}`);
    const leave = await runSocketCommandText(ds, "faction", { args: ["leave"], terminalCols: 100, timeoutMs: 15000 });
    await new Promise((ok) => setTimeout(ok, 1000));
    const after2 = heard(ds, `${tag} two`), echo2 = heard(es, `${tag} two`);
    await postAs(es, `${tag} two`);
    const [b2, e2] = await Promise.all([after2, echo2]);
    check("after `faction leave`, D no longer hears the board (E still does)", !b2 && e2, `D ${b2} · E ${e2} · ${flat(leave).slice(0, 60)}`);
  } finally {
    for (const s of sockets) s.disconnect();
    if (forumIds.length) await prisma.forum.deleteMany({ where: { id: { in: forumIds } } }).catch((e) => { fail++; console.log(`  [FAIL] cleanup — forums: ${e}`); });
    if (factionId) await prisma.faction.delete({ where: { id: factionId } }).catch((e) => { fail++; console.log(`  [FAIL] cleanup — faction: ${e}`); });
    await deleteRegisteredUsers(prisma).catch((e) => { fail++; console.log(`  [FAIL] cleanup — registered users: ${e}`); });
    await deleteFixtureUsers(prisma, userIds).catch((e) => { fail++; console.log(`  [FAIL] cleanup — users: ${e}`); });
  }
  const leftF = await prisma.forum.count({ where: { id: { in: forumIds } } });
  const leftX = factionId ? await prisma.faction.count({ where: { id: factionId } }) : 0;
  check("every fixture forum and the fixture faction are gone", leftF === 0 && leftX === 0, `${leftF} forums, ${leftX} factions left`);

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
