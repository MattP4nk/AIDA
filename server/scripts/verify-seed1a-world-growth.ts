/**
 * SEED1a (2026-12-23) — the world is reachable, and it grows.
 *
 *   W1  every non-home server is reachable from the Internet Exchange over
 *       active links (9 were not: TechCorp, Underground Hub, the whole
 *       dungeon); each active dungeon's gateway is linked to the exchange
 *   W2  world files are readable: no file on a non-home server carries the
 *       empty `{}` permissions (canRead then denies everyone but the creator)
 *   W3  `connect <ip> <key>`: the right key grants a ServerAccessKey, a wrong
 *       one grants nothing
 *   W4  WorldGrowthService.materializeServer: refuses reserved, unknown and
 *       invalid addresses; builds a referenced address INTO its network
 *       (gateway link both ways, NPC owner, origin); is re-entrant; places a
 *       zone-only request in a network's /24 behind its gateway; honours the
 *       hourly cap
 *   W5  missions: a target is reachable (permanentServerWhere excludes an
 *       unlinked server); a designed mission's NAMED target and NAMED file
 *       are built; every world-bound objective ends bound (file, network,
 *       transmission); a persona mission keeps what the faction knew and
 *       builds only what it did not — and issues nothing when it cannot
 *   W6  AI text that names an address builds it (role read from the words
 *       near it); an outside address builds nothing; over the cap it becomes
 *       a draft
 *   W7  source: the bounty post's argument order, the neutral forum, the
 *       sweep order, single welcome mail with the player's name
 *
 * In-process on the dev DB; the AI is stubbed. Every fixture is deleted by id
 * in `finally`, and the set of servers that existed before the run is
 * asserted unchanged afterwards.
 * Run: npx tsx scripts/verify-seed1a-world-growth.ts
 */
import "reflect-metadata";
import { PrismaClient } from "@prisma/client";
import { readFileSync } from "node:fs";
import { deleteFixtureUsers } from "./lib/delete-fixture-user";
import { freeIp } from "./lib/free-ip";
import { stripComments } from "./lib/strip-comments";

const prisma = new PrismaClient();
let pass = 0, fail = 0;
function check(n: string, ok: boolean, d = "") {
  if (ok) { pass++; console.log(`  [PASS] ${n}${d ? ` — ${d}` : ""}`); }
  else { fail++; console.log(`  [FAIL] ${n}${d ? ` — ${d}` : ""}`); }
}

/** A free host in a /24 (e.g. "172.16.0"), above the seeded hosts. */
async function freeHostIn(prefix: string): Promise<string> {
  for (let h = 200; h < 255; h++) {
    const ip = `${prefix}.${h}`;
    if (!(await prisma.gameServer.findUnique({ where: { ipAddress: ip }, select: { id: true } }))) return ip;
  }
  throw new Error(`no free host in ${prefix}.200-254`);
}

async function linked(a: string, b: string): Promise<boolean> {
  const n = await prisma.serverLink.count({ where: { OR: [{ sourceId: a, targetId: b }, { sourceId: b, targetId: a }], isActive: true } });
  return n === 2;
}

async function main() {
  console.log("\n=== SEED1a: a reachable world that grows ===");
  const serversBefore = new Set((await prisma.gameServer.findMany({ select: { id: true } })).map((s) => s.id));

  const { setupContainer, getService } = await import("../src/di/container");
  const TOKENS = await import("../src/di/tokens");
  const { Server: SocketIOServer } = await import("socket.io");
  const loggerMod: any = await import("../src/logger");
  setupContainer(new SocketIOServer() as any, prisma as any, (loggerMod.default ?? loggerMod) as any);
  getService<any>(TOKENS.MISSION_GENERATOR_SERVICE).stopMidnightScheduler?.();
  const topology: any = getService<any>(TOKENS.NETWORK_TOPOLOGY_SERVICE);
  const growth: any = getService<any>(TOKENS.WORLD_GROWTH_SERVICE);
  const content: any = getService<any>(TOKENS.SERVER_CONTENT_SERVICE);
  const refs: any = getService<any>(TOKENS.REFERENCE_VALIDATION_SERVICE);
  const personaGen: any = getService<any>(TOKENS.PERSONA_MISSION_GEN_SERVICE);
  // As src/index.ts wires it at boot (setDraftService).
  refs.setDraftService(getService<any>(TOKENS.CONTENT_DRAFT_SERVICE));
  const { objectiveIsBound } = await import("../src/services/serverContentService");
  const { permanentServerWhere } = await import("../src/utils/permanentServers");
  const { reservedRangeReason } = await import("../src/services/worldGrowthService");

  // No AI: content provisioning and names are stubbed (the AI is not under test).
  content.generateMissionFilesWithAI = async () => [];
  content.generatePlanFromAI = async () => null;
  content.provisionAIContent = async () => undefined;
  refs.aiService = { generateOrThrow: async () => ({ response: "Ledger Store" }) };

  const ix = await topology.findInternetExchange();
  check("PRECONDITION: the Internet Exchange exists", !!ix);

  // ── W1 ──
  console.log("\nW1 — reachability from the Internet Exchange");
  const links = await prisma.serverLink.findMany({ where: { isActive: true }, select: { sourceId: true, targetId: true } });
  const adj = new Map<string, string[]>();
  for (const l of links) adj.set(l.sourceId, [...(adj.get(l.sourceId) ?? []), l.targetId]);
  const seen = new Set<string>([ix.id]);
  const queue = [ix.id];
  while (queue.length) for (const n of adj.get(queue.shift()!) ?? []) if (!seen.has(n)) { seen.add(n); queue.push(n); }
  const world = await prisma.gameServer.findMany({ where: { isPlayerHome: false }, select: { id: true, name: true } });
  const stranded = world.filter((s) => !seen.has(s.id));
  check("every non-home server is reachable from the exchange", stranded.length === 0 && world.length > 30,
    `${world.length - stranded.length}/${world.length}${stranded.length ? ` — stranded: ${stranded.map((s) => s.name).join(", ")}` : ""}`);
  for (const name of ["TechCorp", "Underground"]) {
    const s = await prisma.gameServer.findFirst({ where: { name: { contains: name }, isPlayerHome: false }, select: { id: true, name: true } });
    check(`${name}: linked directly to the exchange (seed)`, !!s && (await linked(s.id, ix.id)), s?.name ?? "not found");
  }
  const instances = await prisma.darkNetInstance.findMany({ where: { status: "active" }, select: { gatewayIp: true } });
  for (const inst of instances) {
    const gw = await prisma.gameServer.findUnique({ where: { ipAddress: inst.gatewayIp }, select: { id: true } });
    const hidden = gw ? await prisma.serverLink.count({ where: { sourceId: ix.id, targetId: gw.id, linkType: "hidden", isActive: true } }) : 0;
    check(`dungeon ${inst.gatewayIp}: gateway hidden-linked to the exchange`, !!gw && hidden === 1 && (await linked(gw.id, ix.id)));
  }
  if (instances.length === 0) console.log("  [SKIP] no active dungeon instance — the dungeon link is unchecked this run");

  // ── W2 ──
  console.log("\nW2 — world files are readable");
  const empty = await prisma.fileSystemNode.findMany({
    where: { server: { isPlayerHome: false }, permissions: { equals: {} } },
    select: { name: true, server: { select: { name: true } } }, take: 5,
  });
  const worldFiles = await prisma.fileSystemNode.count({ where: { server: { isPlayerHome: false } } });
  check("no world file carries empty `{}` permissions", empty.length === 0 && worldFiles > 100,
    empty.length ? empty.map((f) => `${f.server.name}:${f.name}`).join(", ") : `${worldFiles} world nodes`);

  const tag = `s1a${Date.now().toString(36)}`;
  const userIds: string[] = [];
  const serverIds: string[] = [];
  // Every server the growth service builds during this run is recorded for
  // cleanup — including ones a check did not expect (a failing run, or a
  // negative control, must not leave the world bigger).
  const realMaterialize = growth.materializeServer.bind(growth);
  growth.materializeServer = async (req: unknown) => {
    const r = await realMaterialize(req);
    if (r.created) serverIds.push(r.server.id);
    return r;
  };
  const draftIds: string[] = [];
  const bindings: any[] = [];
  try {
    const u = await prisma.user.create({
      data: { username: `${tag}u`, email: `${tag}u@s1a.test`, password: "x", homeIp: await freeIp(prisma), progress: { create: {} } },
    });
    userIds.push(u.id);

    // ── W3 ──
    console.log("\nW3 — connect <ip> <key>");
    const key = `k-${tag}`;
    const locked = await prisma.gameServer.create({
      data: { name: `${tag} locked`, ipAddress: await freeIp(prisma), type: "corporate", accessMethod: "keycard", accessKey: key, origin: "admin" },
    });
    serverIds.push(locked.id);
    check("a wrong key is rejected", (await topology.redeemAccessKey(u.id, locked.id, "not-the-key")) === false);
    check("and grants nothing", (await prisma.serverAccessKey.count({ where: { userId: u.id, serverId: locked.id } })) === 0);
    check("a key of a different length is rejected (timingSafeEqual needs equal lengths)", (await topology.redeemAccessKey(u.id, locked.id, key + "x")) === false);
    check("the right key is accepted", (await topology.redeemAccessKey(u.id, locked.id, key)) === true);
    const granted = await prisma.serverAccessKey.findFirst({ where: { userId: u.id, serverId: locked.id }, select: { source: true } });
    check("and grants a ServerAccessKey (source known_key)", granted?.source === "known_key", granted?.source);
    const net = stripComments(readFileSync("src/services/commandModules/networkCommands.ts", "utf8"));
    // The block of the `if` that tests for a denied, key-needing access and a
    // typed key (args[1]) must redeem it. Matched by the block itself, not a
    // character window: a 120-character window broke when a pipe refusal was
    // added before the call (2026-12-25).
    const keyBranch = (() => {
      const m = /const (\w+) = args\[1\];[\s\S]*?if \(!access\.allowed && access\.requiresKey && (\w+)\) \{/.exec(net);
      if (!m || m[1] !== m[2]) return "";
      let depth = 1, i = m.index + m[0].length;
      const start = i;
      for (; i < net.length && depth > 0; i++) depth += net[i] === "{" ? 1 : net[i] === "}" ? -1 : 0;
      return net.slice(start, i);
    })();
    check("`connect` redeems a typed key when access is denied for want of one",
      /\bredeemAccessKey\(/.test(keyBranch), keyBranch ? `${keyBranch.length} chars in the branch` : "branch not found");

    // ── W4 ──
    console.log("\nW4 — materializeServer");
    for (const [ip, why] of [["10.5.1.1", "player home range"], ["10.10.10.77", "training network"], ["127.0.0.5", "loopback"], ["172.16.0.0", "network address"]] as const) {
      const r = await growth.materializeServer({ origin: "ai_reference", reason: "harness", ip });
      check(`refuses ${ip} (${why})`, r.created === false && r.reason === "reserved_range", r.reason);
    }
    const outside = await growth.materializeServer({ origin: "ai_reference", reason: "harness", ip: "8.8.8.8" });
    if (outside.created) serverIds.push(outside.server.id); // a failing run must not leave it behind
    check("refuses an address outside every known range", outside.created === false && outside.reason === "unknown_range", outside.reason);
    const bad = await growth.materializeServer({ origin: "ai_reference", reason: "harness", ip: "300.1.1.1" });
    check("refuses an invalid address", bad.created === false && bad.reason === "invalid_ip", bad.reason);
    check("POSITIVE: a CyberCorp address is not reserved", reservedRangeReason("172.16.0.9") === null);

    const cyberGw = await prisma.gameServer.findFirst({ where: { role: "gateway", ipAddress: { startsWith: "172.16.1." } }, select: { id: true, networkId: true } });
    check("PRECONDITION: CyberCorp's gateway is in 172.16.1.x", !!cyberGw?.networkId);
    const refIp = await freeHostIn("172.16.1");
    const grown = await growth.materializeServer({ origin: "ai_reference", reason: "harness", ip: refIp, name: `${tag} ledger`, role: "database" });
    if (grown.created) serverIds.push(grown.server.id);
    const row = grown.created ? await prisma.gameServer.findUnique({ where: { id: grown.server.id } }) : null;
    check("a referenced CyberCorp address is built", grown.created === true, grown.reason);
    check("in CyberCorp's network, with its role and origin",
      row?.networkId === cyberGw?.networkId && row?.role === "database" && row?.origin === "ai_reference" && row?.type === "corporate",
      JSON.stringify({ net: row?.networkId === cyberGw?.networkId, role: row?.role, origin: row?.origin, type: row?.type }));
    check("linked to the gateway, both ways", !!row && !!cyberGw && (await linked(row.id, cyberGw.id)));
    check("owned by an NPC (an ownerless server cannot be hacked)", !!row?.ownerId);
    const again = await growth.materializeServer({ origin: "ai_reference", reason: "harness", ip: refIp });
    check("re-entrant: the same address returns the existing server",
      again.created === false && again.reason === "exists" && again.server.id === row?.id
      && (await prisma.gameServer.count({ where: { ipAddress: refIp } })) === 1);

    const placed = await growth.materializeServer({ origin: "mission_target", reason: "harness", type: "government", role: "workstation", generatedForUserId: u.id });
    if (placed.created) serverIds.push(placed.server.id);
    const pnet = placed.created ? await prisma.network.findUnique({
      where: { id: placed.server.networkId ?? "" },
      select: { zone: true, servers: { where: { role: "gateway" }, select: { id: true, ipAddress: true } } },
    }) : null;
    const pgw = pnet?.servers[0];
    check("a zone-only request lands in a network of that zone", placed.created && pnet?.zone === "government", pnet?.zone);
    check("at an address in that network's /24, behind its gateway",
      !!pgw && placed.server.ipAddress.startsWith(pgw.ipAddress.split(".").slice(0, 3).join(".") + ".") && (await linked(placed.server.id, pgw.id)),
      `${placed.server?.ipAddress} via ${pgw?.ipAddress}`);

    const phantom = await prisma.network.findFirst({ where: { name: "Phantom Network" },
      select: { id: true, servers: { where: { role: "gateway" }, select: { id: true, ipAddress: true } } } });
    const drafts: any = getService<any>(TOKENS.CONTENT_DRAFT_SERVICE);
    const fromDraft = await drafts.createServerFromDraft({ name: `${tag} drafted`, type: "corporate", role: "workstation", networkId: phantom?.id });
    const drafted = await prisma.gameServer.findUnique({ where: { id: fromDraft } });
    const phGw = phantom?.servers[0];
    check("an approved draft that names a network (no address) is built in it",
      drafted?.networkId === phantom?.id && drafted?.origin === "draft" && !!phGw && drafted!.ipAddress.startsWith("198.51.100.") && (await linked(drafted!.id, phGw.id)),
      `${drafted?.ipAddress} origin ${drafted?.origin}`);

    const realPrisma = growth.prisma;
    growth.prisma = new Proxy(realPrisma, {
      get(t, p) {
        if (p !== "gameServer") return (t as any)[p];
        return new Proxy(t.gameServer, { get(g, q) { return q === "count" ? async () => 9999 : (g as any)[q]; } });
      },
    });
    try {
      const capped = await growth.materializeServer({ origin: "ai_reference", reason: "harness", ip: await freeHostIn("172.16.1") });
      check("over the hourly cap, an AI reference is not built", capped.created === false && capped.reason === "growth_cap", capped.reason);
    } finally {
      growth.prisma = realPrisma;
    }

    // ── W5 ──
    console.log("\nW5 — missions build what their objectives need");
    const loose = await prisma.gameServer.create({
      data: { name: `${tag} loose`, ipAddress: await freeIp(prisma), type: "corporate", ownerId: ix.id ? (await prisma.gameServer.findUnique({ where: { id: ix.id }, select: { ownerId: true } }))?.ownerId ?? null : null },
    });
    serverIds.push(loose.id);
    const where = await permanentServerWhere(prisma);
    check("an unlinked server cannot be a reused target", (await prisma.gameServer.count({ where: { AND: [where, { id: loose.id }] } })) === 0);
    await topology.linkToExchange(loose.id, { linkType: "wan", latency: 40 });
    check("POSITIVE: once linked, it can", (await prisma.gameServer.count({ where: { AND: [await permanentServerWhere(prisma), { id: loose.id }] } })) === 1);

    const targetName = `${tag} Vault`;
    const prov = await content.provisionMissionInfrastructure({
      title: `${tag} job`, description: "fixture", type: "steal", difficulty: 3,
      targetName, targetRole: "database",
      objectives: [
        { id: "a", type: "steal", target: true, metadata: { fileName: "payroll_q3.db" } },
        { id: "b", type: "exfiltrate_data", target: true },
        { id: "c", type: "infiltrate_network", target: true },
        { id: "d", type: "decode_content", target: true },
        { id: "e", type: "hack", target: 1 },
      ],
    }, u.id);
    const meta = (i: number) => (prov?.objectives ?? []).find((o: any) => o.index === i)?.metadata ?? {};
    const target = prov ? await prisma.gameServer.findUnique({ where: { id: prov.targetServerId } }) : null;
    if (target && !serversBefore.has(target.id)) serverIds.push(target.id);
    check("a designed mission's named target is built", target?.name === targetName && prov?.createdTargetServer === true, target?.name);
    check("as a database, placed and linked (origin mission_target)",
      target?.role === "database" && target?.origin === "mission_target" && !!target?.networkId
      && (await prisma.serverLink.count({ where: { sourceId: target.id, isActive: true } })) > 0,
      JSON.stringify({ role: target?.role, origin: target?.origin, net: !!target?.networkId }));
    const unbound = ["steal", "exfiltrate_data", "infiltrate_network", "decode_content"].filter((t, i) => !objectiveIsBound(t, meta(i)));
    check("every world-bound objective is bound", unbound.length === 0, unbound.join(","));
    const stolen = meta(0).fileId ? await prisma.fileSystemNode.findUnique({ where: { id: String(meta(0).fileId) } }) : null;
    check("the named file is planted on the target", stolen?.serverId === target?.id && /^payroll_q3(-\w+)?\.db$/.test(stolen?.name ?? "") && String(meta(0).filePath).endsWith(stolen?.name ?? "\0"), String(meta(0).filePath));
    const exfil = meta(1).fileId ? await prisma.fileSystemNode.findUnique({ where: { id: String(meta(1).fileId) } }) : null;
    check("exfiltrate_data is bound to a real file on the target (it planted none before)", exfil?.serverId === target?.id, exfil?.name);
    check("infiltrate_network is bound to a network", typeof meta(2).networkId === "string", String(meta(2).networkId));
    // The AI's mission files carry no objective target (only lore): nothing
    // the planting binds — the control has to create the file itself.
    content.generateMissionFilesWithAI = async () => [{ path: `/notes/${tag}_readme.txt`, content: "lore only", purpose: "lore" }];
    const loreOnly = await content.provisionMissionInfrastructure({
      title: `${tag} lore job`, description: "fixture", type: "steal", difficulty: 3,
      objectives: [{ id: "a", type: "delete_file", target: true }],
    }, u.id);
    content.generateMissionFilesWithAI = async () => [];
    const lmeta = (loreOnly?.objectives ?? []).find((o: any) => o.index === 0)?.metadata ?? {};
    const lfile = lmeta.fileId ? await prisma.fileSystemNode.findUnique({ where: { id: String(lmeta.fileId) } }) : null;
    check("when the planted files hold no target, one is created and bound", !!lfile && lfile.serverId === loreOnly?.targetServerId, JSON.stringify(lmeta).slice(0, 100));
    if (loreOnly?.createdTargetServer) serverIds.push(loreOnly.targetServerId);
    if (loreOnly) await content.discardProvision(loreOnly, u.id);

    const named = await content.provisionMissionInfrastructure({
      title: `${tag} job2`, description: "fixture", type: "steal", difficulty: 3, targetName,
      objectives: [{ id: "a", type: "hack_target", target: true }],
    }, u.id);
    check("the same name again reuses that server", named?.targetServerId === target?.id && named?.createdTargetServer === false);
    if (named) await content.discardProvision(named, u.id);

    const faction = await prisma.faction.findFirst({ where: { shortName: "CyberCorp" }, select: { id: true } })
      ?? await prisma.faction.findFirst({ select: { id: true } });
    const known = await prisma.gameServer.findFirst({ where: { role: "gateway", isPlayerHome: false }, select: { id: true, name: true, ipAddress: true } });
    const objectives = [
      { id: "k", type: "connect_server", description: "Reach {server}", target: true, current: 0, completed: false,
        metadata: { serverId: known!.id, serverName: known!.name, serverIp: known!.ipAddress } },
      { id: "s", type: "steal", description: "Take {file}", target: true, current: 0, completed: false, metadata: {} },
    ];
    const filled = personaGen.fillObjectivesFromKnowledge(
      { id: "fx", objectives: [{ type: "steal", descriptionTemplate: "Take {file}", target: true, metadata: {} },
        { type: "infiltrate_network", descriptionTemplate: "Get inside {network}", target: true, metadata: {} }] },
      { factionId: faction!.id, servers: [], files: [], players: [], generatedAt: new Date() }, faction!.id);
    check("objectives the faction knows nothing for are KEPT (they were dropped)",
      filled.length === 2 && filled[0].description === "Take {file}" && filled[1].description === "Get inside {network}",
      JSON.stringify(filled.map((o: any) => o.description)));
    const bound = await personaGen.bindObjectivesToWorld({ title: `${tag} faction job`, type: "steal", difficulty: 3, factionId: faction!.id }, objectives);
    if (bound?.provision) bindings.push(bound.provision);
    if (bound?.provision?.createdTargetServer) serverIds.push(bound.provision.targetServerId);
    check("a persona mission keeps the target its faction knew", objectives[0]!.metadata.serverId === known!.id);
    check("and builds the one it did not (it used to drop the objective)", objectiveIsBound("steal", objectives[1]!.metadata), JSON.stringify(objectives[1]!.metadata).slice(0, 100));
    check("the briefing names the real things", objectives[0]!.description === `Reach ${known!.name}` && !objectives[1]!.description.includes("{"),
      `${objectives[0]!.description} | ${objectives[1]!.description}`);
    const realProvision = content.provisionMissionInfrastructure;
    content.provisionMissionInfrastructure = async () => null;
    try {
      const failed = await personaGen.bindObjectivesToWorld({ title: "x", type: "steal", difficulty: 3, factionId: faction!.id },
        [{ id: "s", type: "steal", description: "Take {file}", target: true, current: 0, completed: false, metadata: {} }]);
      check("when it cannot be built, no mission is issued", failed === null);
    } finally {
      content.provisionMissionInfrastructure = realProvision;
    }

    // ── W6 ──
    console.log("\nW6 — AI text that names an address builds it");
    const textIp = await freeHostIn("172.16.1");
    await refs.validateAndBackfillReferences(`Nightly ledger backups go to the archive database at ${textIp} before 03:00.`, "ai_content");
    const fromText = await prisma.gameServer.findUnique({ where: { ipAddress: textIp } });
    if (fromText) serverIds.push(fromText.id);
    check("the address is built", !!fromText && fromText.origin === "ai_reference", fromText?.origin);
    check("its role read from the words near it (database)", fromText?.role === "database", fromText?.role);
    check("named by the model", fromText?.name === "Ledger Store", fromText?.name);
    check("linked into the world", !!fromText && !!cyberGw && (await linked(fromText.id, cyberGw.id)));
    const draftsBefore = await prisma.contentDraft.count();
    await refs.validateAndBackfillReferences("Ping 8.8.8.8 to check the uplink.", "ai_content");
    const strayOutside = await prisma.gameServer.findUnique({ where: { ipAddress: "8.8.8.8" }, select: { id: true } });
    if (strayOutside) serverIds.push(strayOutside.id);
    check("an outside address builds nothing and files no draft",
      !(await prisma.gameServer.findUnique({ where: { ipAddress: "8.8.8.8" } })) && (await prisma.contentDraft.count()) === draftsBefore);
    const realGrowthPrisma = growth.prisma;
    growth.prisma = new Proxy(realGrowthPrisma, {
      get(t, p) {
        if (p !== "gameServer") return (t as any)[p];
        return new Proxy(t.gameServer, { get(g, q) { return q === "count" ? async () => 9999 : (g as any)[q]; } });
      },
    });
    const cappedIp = await freeHostIn("172.16.1");
    try {
      const drafts = await refs.validateAndBackfillReferences(`The mail relay at ${cappedIp} forwards everything.`, "ai_content");
      for (const d of drafts) draftIds.push(d.id);
      const draft = drafts.find((d: any) => d.type === "server");
      check("over the cap it becomes a server draft for an admin", !!draft && (draft.payload as any)?.ipAddress === cappedIp && !(await prisma.gameServer.findUnique({ where: { ipAddress: cappedIp } })));
      check("and no unappliable link draft (`__pending_server__`) comes with it", !drafts.some((d: any) => d.type === "link"));
    } finally {
      growth.prisma = realGrowthPrisma;
    }

    // ── W7 ──
    console.log("\nW7 — source");
    const counter = stripComments(readFileSync("src/services/hackCountermeasureService.ts", "utf8"));
    check("the bounty post is created by the persona, in the forum (args were swapped)", /createAIPost\(\s*faction\.aiPersonaId,\s*forum\.id/.test(counter));
    const actions = stripComments(readFileSync("src/services/personaActionService.ts", "utf8"));
    check("no persona posts to the literal forum id \"neutral_forum\"", !actions.includes("\"neutral_forum\""));
    const { sweepRoleRank } = await import("../src/services/serverService");
    const order = ["email", "gateway", "database", "router", "workstation"].sort((a, b) => sweepRoleRank(a) - sweepRoleRank(b));
    check("a sweep lists the network's entrances first", order.join(",") === "gateway,router,workstation,database,email", order.join(","));
    const persona = stripComments(readFileSync("src/services/personaService.ts", "utf8"));
    for (const ctx of ["Welcome message for new faction member", "Departure message for leaving faction member", "Promotion acknowledgment message"]) {
      const at = persona.indexOf(`context: "${ctx}"`);
      const call = at >= 0 ? persona.slice(persona.lastIndexOf("safeAI", at), persona.indexOf("});", at)) : "";
      check(`${ctx}: no retry (a retry sent the mail twice)`, !!call && !/retry:\s*true/.test(call) && !/onRetrySuccess/.test(call), call ? "" : "call not found");
    }
    // SEED1b moved the fallback to the mail pool; verify-seed1b-content-pools
    // proves the pool mail names the player (C6). Here: the welcome still uses it.
    check("the welcome falls back to pool mail addressed by name", /this\.poolMail\(factionShort, "welcome", userId\)/.test(persona));
  } finally {
    for (const p of bindings) await personaGen.discardBinding(p).catch((e: unknown) => { fail++; console.log(`  [FAIL] cleanup — binding: ${e}`); });
    if (draftIds.length) await prisma.contentDraft.deleteMany({ where: { id: { in: draftIds } } }).catch((e) => { fail++; console.log(`  [FAIL] cleanup — drafts: ${e}`); });
    const ours = serverIds.filter((id) => !serversBefore.has(id));
    if (ours.length) {
      await prisma.hackLog.deleteMany({ where: { targetServerId: { in: ours } } }).catch((e) => { fail++; console.log(`  [FAIL] cleanup — hack logs: ${e}`); });
      await prisma.gameServer.deleteMany({ where: { id: { in: ours } } }).catch((e) => { fail++; console.log(`  [FAIL] cleanup — servers: ${e}`); });
    }
    await deleteFixtureUsers(prisma, userIds).catch((e) => { fail++; console.log(`  [FAIL] cleanup — users: ${e}`); });
  }

  // The dev server runs alongside and may grow the world itself, so "left
  // behind" is judged on what THIS run built (every build is recorded above).
  const serversAfter = new Set((await prisma.gameServer.findMany({ select: { id: true } })).map((s) => s.id));
  const leftBehind = serverIds.filter((id) => !serversBefore.has(id) && serversAfter.has(id));
  const removed = [...serversBefore].filter((id) => !serversAfter.has(id));
  check("nothing this run built is left, and no pre-existing server was removed", leftBehind.length === 0 && removed.length === 0,
    `${leftBehind.length} left behind, ${removed.length} removed`);

  console.log(`\n=== ${pass} PASS / ${fail} FAIL ===`);
  await prisma.$disconnect();
  process.stdout.write("", () => process.exit(fail > 0 ? 1 : 0));
}

main().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });
