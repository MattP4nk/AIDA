/**
 * SEED1b (2026-12-23) — pre-authored content pools, drawn pool-first.
 *
 *   C1  pick: unused-first, never null for a non-empty pool; target names
 *       never duplicate, even past the pool
 *   C2  role pool: every entry renders; a server's extras are stable for its
 *       address and role; the content is the core set PLUS the extras
 *   C3  seed == runtime: every seeded server carries its role pool's files and
 *       the staticContentAt stamp (fresh-DB property; read-only)
 *   C4  directory flags apply by PATH, not by bare name
 *   C5  forums: stocked from the pool to the minimum, replies counted, the AI
 *       only past the pool, re-entrant; no leader sticky on the honeypot
 *   C6  mail: placeholders filled, unused-first against the INBOX, addressed
 *       by name (departure used to pass the user id)
 *   C7  missions: briefings unused-first per player; target names unique
 *   C8  wiring (comments stripped)
 *
 * Fixtures are private (tagged), deleted by id in `finally`.
 */
import "reflect-metadata";
import { PrismaClient } from "@prisma/client";
import { readFileSync } from "node:fs";
import { deleteFixtureUsers } from "./lib/delete-fixture-user";
import { deleteNewIdleNpcs, snapshotNpcIds } from "./lib/npc-handles";
import { freeIp } from "./lib/free-ip";
import { stripComments } from "./lib/strip-comments";

const prisma = new PrismaClient();
let pass = 0, fail = 0;
function check(n: string, ok: boolean, d = "") {
  if (ok) { pass++; console.log(`  [PASS] ${n}${d ? ` — ${d}` : ""}`); }
  else { fail++; console.log(`  [FAIL] ${n}${d ? ` — ${d}` : ""}`); }
}

async function main() {
  console.log("\n=== SEED1b: content pools ===");
  const { pickUnused, pickUnusedSome, fill, seededRandom } = await import("../src/content/pick");
  const { ROLE_FILE_POOL, rolePoolFiles, rolePoolEntries, fileHelpers, EXTRAS_PER_SERVER } = await import("../src/content/roleFiles");
  const { TARGET_NAME_POOL, pickTargetName } = await import("../src/content/targetNames");
  const { NPC_MAIL_POOL, pickNpcMail } = await import("../src/content/npcMail");
  const { FORUM_THREAD_POOL, forumPoolKey } = await import("../src/content/forumThreads");
  const { FORUM_MIN_THREADS } = await import("../src/config/gameBalance");
  const { generateRoleContent, coreRoleContent } = await import("../src/services/serverContentTemplates");
  const { loadNetworkContext, ensureSystemFilesystem, writeContentPlan } = await import("../src/services/staticWorldContent");

  // ── C1 ──
  console.log("\nC1 — drawing");
  const items = ["a", "b", "c"];
  const picks = new Set<string>();
  for (let i = 0; i < 50; i++) picks.add(pickUnused(items, new Set(["a", "b"]), (x) => x)!);
  check("an unused entry is chosen while one exists", picks.size === 1 && picks.has("c"), [...picks].join(","));
  check("a spent pool still answers (any entry)", pickUnused(items, new Set(items), (x) => x) !== null);
  check("an empty pool answers null", pickUnused([], new Set(), (x: string) => x) === null);
  const some = pickUnusedSome(items, new Set(["b"]), (x) => x, 5);
  check("pickUnusedSome: only unused, no repeats, capped by the pool", some.length === 2 && !some.includes("b") && new Set(some).size === 2, some.join(","));
  check("fill leaves unknown placeholders", fill("{name} {rank}", { name: "x" }) === "x {rank}");
  const ug = TARGET_NAME_POOL.underground;
  const allTaken = new Set(ug);
  const past = pickTargetName("underground", allTaken);
  check("past the pool a target name gets a numeral", / 2$/.test(past) && ug.includes(past.replace(/ 2$/, "")), past);
  const deeper = new Set([...ug, ...ug.map((n) => `${n} 2`)]);
  check("…the least free numeral, never a taken name", / 3$/.test(pickTargetName("underground", deeper)));
  const oneLeft = new Set(ug.slice(1));
  check("the one unused name is the one chosen", pickTargetName("underground", oneLeft) === ug[0]);
  for (const [zone, pool] of Object.entries(TARGET_NAME_POOL)) {
    check(`target pool "${zone}" has no duplicate names`, new Set(pool).size === pool.length, `${pool.length}`);
  }

  // ── C2 ──
  console.log("\nC2 — role files");
  const peers = [
    { name: "core-db", ip: "10.9.0.5", role: "database" },
    { name: "edge-gw", ip: "10.9.0.1", role: "gateway" },
  ];
  const ctxFor = (role: string, ip: string, faction: string | null = "garrison"): any => ({
    server: { name: `srv-${role}`, ip, type: "corporate", role, securityLevel: 2 },
    network: { name: "Fixture Net", zone: "corporate", factionName: faction, factionShortName: faction },
    linkedServers: peers, allNetworkServers: peers,
    employeeRoster: ["Ann Lee", "Bo Diaz", "Cy Moss"], secrets: [], existingDirs: [],
  });
  let rendered = 0; const badRender: string[] = [];
  for (const [role, pool] of Object.entries(ROLE_FILE_POOL)) {
    const ids = pool.map((e) => e.id);
    if (new Set(ids).size !== ids.length) badRender.push(`${role}: duplicate ids`);
    for (const entry of pool) {
      const h = fileHelpers(ctxFor(role, "10.9.0.42"), seededRandom(1));
      const f = entry.make(h);
      rendered++;
      if (!f.path.startsWith("/") || !f.content || /undefined|NaN|\{\w+\}/.test(f.path + f.content)) badRender.push(`${entry.id}: ${f.path}`);
    }
  }
  check("every pool entry renders a path and real content", badRender.length === 0, badRender.length ? badRender.slice(0, 4).join("; ") : `${rendered} entries`);
  const roles = Object.keys(ROLE_FILE_POOL);
  check("every role offers more than a server draws", roles.every((r) => ROLE_FILE_POOL[r]!.length > EXTRAS_PER_SERVER), roles.map((r) => `${r}:${ROLE_FILE_POOL[r]!.length}`).join(" "));
  const a1 = rolePoolFiles(ctxFor("database", "10.9.0.42"));
  const a2 = rolePoolFiles(ctxFor("database", "10.9.0.42"));
  check("a server's extras are stable (same address+role → same files, same text)", JSON.stringify(a1) === JSON.stringify(a2) && a1.length === EXTRAS_PER_SERVER);
  const sets = new Set<string>();
  for (let h = 1; h <= 30; h++) sets.add(rolePoolEntries(ctxFor("database", `10.9.0.${h}`)).map((e) => e.id).sort().join("+"));
  check("two servers of one role do not all draw the same extras", sets.size > 1, `${sets.size} distinct sets over 30 addresses`);
  let compositionBad = 0;
  for (const role of [...roles, "unknown_role"]) {
    const ctx = ctxFor(role, "10.9.0.77");
    const realRandom = Math.random;
    Math.random = seededRandom(9); const core = coreRoleContent(ctx);
    Math.random = seededRandom(9); const all = generateRoleContent(ctx);
    Math.random = realRandom;
    const corePaths = new Set(core.files.map((f) => f.path));
    const extras = all.files.slice(core.files.length);
    const prefixOk = JSON.stringify(all.files.slice(0, core.files.length)) === JSON.stringify(core.files);
    const extrasOk = extras.every((f) => !corePaths.has(f.path)) && extras.length <= EXTRAS_PER_SERVER;
    if (!prefixOk || !extrasOk) compositionBad++;
  }
  check("role content = the core set unchanged + pool extras that never overwrite a core path", compositionBad === 0, `${compositionBad} roles wrong`);

  // ── C3 ──
  console.log("\nC3 — seed and runtime write the same Tier 1");
  const seeded = await prisma.gameServer.findMany({
    where: { origin: "seed", isPlayerHome: false },
    include: { faction: { select: { name: true, shortName: true } } },
  });
  const pathsOn = async (serverId: string): Promise<Set<string>> => {
    const nodes = await prisma.fileSystemNode.findMany({ where: { serverId }, select: { id: true, name: true, parentId: true } });
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const pathOf = (id: string): string => {
      const parts: string[] = []; let cur = byId.get(id);
      while (cur) { if (cur.name !== "/") parts.unshift(cur.name); cur = cur.parentId ? byId.get(cur.parentId) : undefined; }
      return "/" + parts.join("/");
    };
    return new Set(nodes.map((n) => pathOf(n.id)));
  };
  let missingPool = 0, unstamped = 0, controlMisses = 0; const missingDetail: string[] = [];
  for (const s of seeded) {
    if (!s.staticContentAt) unstamped++;
    const ctx = await loadNetworkContext(prisma, s);
    const have = await pathsOn(s.id);
    for (const f of rolePoolFiles(ctx)) if (!have.has(f.path)) { missingPool++; missingDetail.push(`${s.name}:${f.path}`); }
    // Control: the extras of a DIFFERENT address must not all be present too.
    const other = { ...ctx, server: { ...ctx.server, ip: `${ctx.server.ip}9` } };
    if (rolePoolFiles(other).some((f) => !have.has(f.path))) controlMisses++;
  }
  check("there are seeded servers to check", seeded.length >= 30, `${seeded.length}`);
  check("every seeded server carries its role pool's files", missingPool === 0, missingPool ? missingDetail.slice(0, 3).join("; ") : `${seeded.length} servers`);
  check("every seeded server is stamped staticContentAt (runtime won't redo it)", unstamped === 0, `${unstamped} unstamped`);
  check("control: the check can fail — another address's extras are missing somewhere", controlMisses > 0, `${controlMisses} servers`);

  const { setupContainer, getService } = await import("../src/di/container");
  const TOKENS = await import("../src/di/tokens");
  const { Server: SocketIOServer } = await import("socket.io");
  const loggerMod: any = await import("../src/logger");
  setupContainer(new SocketIOServer() as any, prisma as any, (loggerMod.default ?? loggerMod) as any);
  const generator: any = getService<any>(TOKENS.MISSION_GENERATOR_SERVICE);
  generator.stopMidnightScheduler?.();
  const forums: any = getService<any>(TOKENS.FORUM_SERVICE);
  const forumContent: any = forums.content;
  const persona: any = getService<any>(TOKENS.PERSONA_SERVICE);
  const content: any = getService<any>(TOKENS.SERVER_CONTENT_SERVICE);

  // Fixture forums are stocked with pool threads, which creates the NPC
  // handle accounts that do not exist yet; those are fixture residue too.
  const npcsBefore = await snapshotNpcIds(prisma);
  const tag = `s1b${Date.now().toString(36)}`;
  const userIds: string[] = [], serverIds: string[] = [], forumIds: string[] = [], messageIds: string[] = [];
  try {
    // ── C4 ──
    console.log("\nC4 — directory flags by path");
    const fs1 = await prisma.gameServer.create({ data: { name: `${tag} fs`, ipAddress: await freeIp(prisma), type: "corporate", origin: "admin" } });
    serverIds.push(fs1.id);
    await ensureSystemFilesystem(prisma, fs1.id, null);
    await writeContentPlan(prisma, fs1.id, "system", { directories: [{ path: "/b/cache" }, { path: "/a/cache", isHidden: true }], files: [] });
    const fsPaths = await prisma.fileSystemNode.findMany({ where: { serverId: fs1.id, name: "cache" }, select: { isHidden: true, parent: { select: { name: true } } } });
    const hiddenUnder = fsPaths.filter((n) => n.isHidden).map((n) => n.parent?.name);
    check("a hidden /a/cache hides /a/cache only, not /b/cache", fsPaths.length === 2 && hiddenUnder.length === 1 && hiddenUnder[0] === "a", JSON.stringify(hiddenUnder));

    // ── C5 ──
    console.log("\nC5 — forums");
    const aiCalls: string[] = [];
    const realGen = forumContent.generateForumPosts.bind(forumContent);
    forumContent.generateForumPosts = async (forum: any) => { aiCalls.push(forum.id); return 0; };
    try {
      const tech = await prisma.forum.create({ data: { name: `${tag} tech`, url: `${tag}-tech`, description: "fixture", category: "tech", securityLevel: 1 } });
      forumIds.push(tech.id);
      const added = await forumContent.stockForum({ ...tech, faction: null });
      const posts = await prisma.post.findMany({ where: { forumId: tech.id }, include: { _count: { select: { replies: true } } } });
      const techTitles = new Set(FORUM_THREAD_POOL.tech.map((t) => t.title));
      check(`a tech forum is stocked to ${FORUM_MIN_THREADS} from the tech pool`, added === FORUM_MIN_THREADS && posts.length === FORUM_MIN_THREADS && posts.every((p) => techTitles.has(p.title)), `${added} added, ${posts.length} posts`);
      check("no thread is posted twice", new Set(posts.map((p) => p.title)).size === posts.length);
      const expectedReplies = posts.reduce((n, p) => n + (FORUM_THREAD_POOL.tech.find((t) => t.title === p.title)?.replies?.length ?? 0), 0);
      check("pool replies are posted and replyCount matches the rows", posts.every((p) => p.replyCount === p._count.replies) && posts.reduce((n, p) => n + p._count.replies, 0) === expectedReplies, `${expectedReplies} replies`);
      check("the AI is not asked while the pool covers the minimum", !aiCalls.includes(tech.id));
      check("stocking is re-entrant (a second boot adds nothing)", (await forumContent.stockForum({ ...tech, faction: null })) === 0 && (await prisma.post.count({ where: { forumId: tech.id } })) === FORUM_MIN_THREADS);

      const misc = await prisma.forum.create({ data: { name: `${tag} misc`, url: `${tag}-misc`, description: "fixture", category: "misc", securityLevel: 1 } });
      forumIds.push(misc.id);
      await forumContent.stockForum({ ...misc, faction: null });
      check("past the pool (general: 3 < minimum) the AI is asked, once", aiCalls.filter((id) => id === misc.id).length === 1 && (await prisma.post.count({ where: { forumId: misc.id } })) === FORUM_THREAD_POOL.general.length);

      const cc = await prisma.faction.findFirstOrThrow({ where: { shortName: "cybercorp" } });
      const hp = await prisma.forum.create({ data: { name: `${tag} hp`, url: `${tag}-hp`, description: "fixture", category: "tech", securityLevel: 1, isHoneypot: true, factionId: cc.id } });
      forumIds.push(hp.id);
      await forumContent.stockForum({ ...hp, faction: cc });
      const hpPosts = await prisma.post.findMany({ where: { forumId: hp.id } });
      const hpTitles = new Set(FORUM_THREAD_POOL.honeypot.map((t) => t.title));
      check("a CyberCorp-owned honeypot gets bait, no CyberCorp sticky", hpPosts.length === FORUM_MIN_THREADS && hpPosts.every((p) => hpTitles.has(p.title) && !p.isSticky), hpPosts.map((p) => p.title).slice(0, 2).join(" | "));
      check("the honeypot pool covers the minimum (no AI call at every boot)", !aiCalls.includes(hp.id));

      const ff = await prisma.forum.create({ data: { name: `${tag} ff`, url: `${tag}-ff`, description: "fixture", category: "faction", securityLevel: 1, factionId: cc.id } });
      forumIds.push(ff.id);
      await forumContent.stockForum({ ...ff, faction: cc });
      const stickies = await prisma.post.count({ where: { forumId: ff.id, isSticky: true } });
      const ffCount = await prisma.post.count({ where: { forumId: ff.id } });
      check("a faction forum without a sticky gets its leader's, once", stickies === 1 && ffCount === FORUM_MIN_THREADS, `${stickies} sticky, ${ffCount} posts`);
    } finally {
      forumContent.generateForumPosts = realGen;
    }
    const keyOf = (f: any) => forumPoolKey({ isHoneypot: f.isHoneypot, category: f.category, factionShortName: f.faction?.shortName ?? null });
    const live = await prisma.forum.findMany({ where: { id: { notIn: forumIds } }, include: { faction: true, posts: { select: { isSticky: true } } } });
    const keys = live.map((f) => `${f.name}→${keyOf(f)}`);
    check("each live forum draws from its own kind", live.every((f) => (f.isHoneypot ? keyOf(f) === "honeypot" : keyOf(f) !== "honeypot")) && keys.some((k) => k.endsWith("→tech")) && keys.some((k) => k.endsWith("→market")), keys.join(", "));
    const short = live.filter((f) => f.posts.length < FORUM_MIN_THREADS).map((f) => `${f.name}:${f.posts.length}`);
    check("the running server stocked every live forum (boot call)", short.length === 0, short.join(", ") || `${live.length} forums`);
    const hpLive = live.find((f) => f.isHoneypot);
    check("the live honeypot carries no sticky", !!hpLive && hpLive.posts.every((p) => !p.isSticky));
    const doubled = live.filter((f) => f.category === "faction" && f.posts.filter((p) => p.isSticky).length !== 1).map((f) => f.name);
    check("each live faction forum has exactly one sticky (the seed's)", doubled.length === 0, doubled.join(", "));

    // ── C6 ──
    console.log("\nC6 — mail");
    let leftovers = 0;
    for (const [faction, kinds] of Object.entries(NPC_MAIL_POOL)) {
      for (const [kind, entries] of Object.entries(kinds)) {
        const received = new Set<string>();
        for (let i = 0; i < entries.length; i++) {
          const m = pickNpcMail(faction, kind as any, { name: "zed", rank: "elite" }, received);
          if (/\{\w+\}/.test(m.subject + m.content) || !m.content.includes("zed")) leftovers++;
          received.add(m.content);
        }
        if (received.size !== entries.length) leftovers++;
        if (entries.length < 5) leftovers++;
      }
    }
    check("every mail: ≥5 per faction and kind, placeholders filled, named, no repeat until spent", leftovers === 0, `${leftovers} problems`);
    const stray = pickNpcMail("nope", "welcome", { name: "q" }, new Set()).content;
    check("an unknown faction gets the Garrison's register", NPC_MAIL_POOL.garrison.welcome.some((e) => fill(e.content, { name: "q" }) === stray), stray.slice(0, 40));

    const u = await prisma.user.create({
      data: { username: `${tag}u`, email: `${tag}u@s1b.test`, password: "x", homeIp: await freeIp(prisma), progress: { create: {} } },
    });
    userIds.push(u.id);
    const dep = await persona.poolMail("garrison", "departure", u.id);
    check("departure mail names the player, not their id", dep.content.includes(u.username) && !dep.content.includes(u.id), dep.content.slice(0, 50));
    const welcomes = NPC_MAIL_POOL.garrison.welcome.map((e) => fill(e.content, { name: u.username }));
    for (const c of welcomes.slice(0, -1)) {
      messageIds.push((await prisma.message.create({ data: { senderId: u.id, recipientId: u.id, subject: "fixture", content: c } })).id);
    }
    const fresh = new Set<string>();
    for (let i = 0; i < 10; i++) fresh.add((await persona.poolMail("garrison", "welcome", u.id)).content);
    check("the inbox is the used-set: only the unreceived welcome is sent", fresh.size === 1 && fresh.has(welcomes.at(-1)!), `${fresh.size} distinct`);
    const promo = await persona.poolMail("cybercorp", "promotion", u.id, "council member");
    check("promotion mail names the rank", promo.content.includes("council member") || promo.subject.includes("council member"), promo.content.slice(0, 60));

    // ── C7 ──
    console.log("\nC7 — missions");
    const { MISSION_TEMPLATES } = await import("../src/services/missionTemplatePool");
    const tpl = [...MISSION_TEMPLATES.values()].find((t: any) => t.titleTemplates.length >= 2 && t.descriptionTemplates.length >= 2)!;
    const seen0 = await generator.seenBriefings(u.id);
    check("a new player has seen no briefings", seen0.titles.size === 0 && seen0.descriptions.size === 0);
    const seen = { titles: new Set(tpl.titleTemplates.slice(0, -1)), descriptions: new Set(tpl.descriptionTemplates.slice(0, -1)) };
    const outs = new Set<string>();
    for (let i = 0; i < 10; i++) {
      const s = { titles: new Set(seen.titles), descriptions: new Set(seen.descriptions) };
      const m = generator.generateFromTemplate(tpl, { experience: 0 }, s);
      outs.add(`${m.title}||${m.description}`);
    }
    check("a template's unseen title and description are the ones used", outs.size === 1 && outs.has(`${tpl.titleTemplates.at(-1)}||${tpl.descriptionTemplates.at(-1)}`), [...outs][0]?.slice(0, 60));
    const batch = { titles: new Set<string>(), descriptions: new Set<string>() };
    const twice = [generator.generateFromTemplate(tpl, { experience: 0 }, batch).title, generator.generateFromTemplate(tpl, { experience: 0 }, batch).title];
    check("within a batch a template does not repeat its title", twice[0] !== twice[1], twice.join(" / "));

    const pool = TARGET_NAME_POOL.underground;
    const inWorld = new Set((await prisma.gameServer.findMany({ where: { name: { in: pool } }, select: { name: true } })).map((s) => s.name));
    const keep = pool.find((n) => !inWorld.has(n));
    if (!keep) {
      check("an underground target name is still free (to test the pick)", false, "every pool name is taken in the dev DB");
    } else {
      for (const n of pool) {
        if (n === keep || inWorld.has(n)) continue;
        serverIds.push((await prisma.gameServer.create({ data: { name: n, ipAddress: await freeIp(prisma), type: "underground", origin: "admin" } })).id);
      }
      const names = new Set<string>();
      for (let i = 0; i < 5; i++) names.add(await content.generateServerName("underground"));
      check("a target gets the one name no server has", names.size === 1 && names.has(keep), [...names].join(", "));
    }

    // ── C8 ──
    console.log("\nC8 — wiring");
    const seed = stripComments(readFileSync("prisma/seed.ts", "utf8"));
    check("the seed writes Tier 1 through the shared module", /provisionStaticWorldContent\(prisma, server\.id\)/.test(seed) && !/getFilesForRole|provisionServerStaticContent/.test(seed));
    const index = stripComments(readFileSync("src/index.ts", "utf8"));
    check("forums are stocked at boot", /\.content\.populateForumContent\(\)/.test(index));
    const fcs = stripComments(readFileSync("src/services/forumContentService.ts", "utf8"));
    check("forum generation has no retry (a retry posted on top of the fallback)", !/onRetrySuccess|retry:\s*true/.test(fcs));
    const ps = stripComments(readFileSync("src/services/personaService.ts", "utf8"));
    for (const k of ["welcome", "departure", "promotion"]) {
      check(`${k} mail falls back to the pool`, new RegExp(`this\\.poolMail\\(factionShort, "${k}", userId`).test(ps));
    }
  } finally {
    if (messageIds.length) await prisma.message.deleteMany({ where: { id: { in: messageIds } } }).catch((e) => { fail++; console.log(`  [FAIL] cleanup — messages: ${e}`); });
    if (forumIds.length) await prisma.forum.deleteMany({ where: { id: { in: forumIds } } }).catch((e) => { fail++; console.log(`  [FAIL] cleanup — forums: ${e}`); });
    if (serverIds.length) await prisma.gameServer.deleteMany({ where: { id: { in: serverIds } } }).catch((e) => { fail++; console.log(`  [FAIL] cleanup — servers: ${e}`); });
    await deleteFixtureUsers(prisma, userIds).catch((e) => { fail++; console.log(`  [FAIL] cleanup — users: ${e}`); });
    const gone = await deleteNewIdleNpcs(prisma, npcsBefore).catch((e) => { fail++; console.log(`  [FAIL] cleanup — npc handles: ${e}`); return [] as string[]; });
    if (gone.length) console.log(`  (removed ${gone.length} NPC handle account(s) only fixture content used: ${gone.join(", ")})`);
  }
  const leftF = await prisma.forum.count({ where: { id: { in: forumIds } } });
  const leftS = await prisma.gameServer.count({ where: { id: { in: serverIds } } });
  check("every fixture is gone", leftF === 0 && leftS === 0, `${leftF} forums, ${leftS} servers`);

  console.log(`\n=== ${pass} PASS / ${fail} FAIL ===`);
  await prisma.$disconnect();
  process.stdout.write("", () => process.exit(fail > 0 ? 1 : 0));
}

main().catch(async (e) => {
  console.error(e);
  await prisma.$disconnect();
  process.exit(1);
});
