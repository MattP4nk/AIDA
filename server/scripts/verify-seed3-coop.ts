/**
 * SEED3 part 4 (2026-12-24) — co-op starter targets, and the won hack that
 * never let anyone in.
 *
 *   H  A won hack is a way in. `connect` admits a hackable server on a
 *      ServerConnection with accessLevel > 0 ("Previously hacked"), and
 *      nothing wrote one — its only writer was connect itself, behind that
 *      check. So "Try: hack <ip>" led nowhere. Now the win writes it: on both
 *      hack paths, once per level, never for a lost hack.
 *   K  The crew rule (accessRules {type:"crew", value:N}): a crew server can
 *      be hacked only by a player standing on a server linked to it with N-1
 *      others there too — on both paths, at the start AND at resolution (a
 *      partner who walks off resets the lock). A crew win lets the whole crew
 *      in and tells them; nobody else gets in.
 *   S  The seed: the Training Relay (10.10.10.40) and Vault (10.10.10.50) are
 *      the same for every player, off the Training Gateway; the Vault needs a
 *      crew of two; the LFG thread points at both.
 *   E  End to end on the dev server: two players walk to the Gateway; `scan`
 *      marks the Vault CREW 2; alone, `hack 10.10.10.50` is refused with a
 *      hint; with a partner on the Gateway it starts, and the partner is told.
 *
 * In-process for H and K (private fixture network, fixture owner — no ambient
 * server is hacked). Needs the dev server for E, and a seeded DB for S/E.
 */
import "reflect-metadata";
import { io as ioClient } from "../../client/node_modules/socket.io-client/build/esm/index.js";
import { PrismaClient } from "@prisma/client";
import { deleteFixtureUsers } from "./lib/delete-fixture-user";
import { deleteRegisteredUsers } from "./lib/fixture-users";
import { freeIp } from "./lib/free-ip";
import { replyText } from "./lib/socket-command";
import { solveHandshake } from "./lib/handshake";

const BASE = "http://localhost:3001";
const prisma = new PrismaClient();
let pass = 0, fail = 0;
function check(n: string, ok: boolean, d = "") {
  if (ok) { pass++; console.log(`  [PASS] ${n}${d ? ` — ${d}` : ""}`); }
  else { fail++; console.log(`  [FAIL] ${n}${d ? ` — ${d}` : ""}`); }
}

/** Math.random answers `queue` in order, then 0.5. */
const realRandom = Math.random;
function rolls(...queue: number[]) {
  Math.random = () => (queue.length ? queue.shift()! : 0.5);
}

async function main() {
  console.log("\n=== SEED3: co-op starter targets ===");
  const { crewSize } = await import("../src/utils/crewRule");
  const { HackMethod } = await import("../src/types/game");
  const { setupContainer, getService } = await import("../src/di/container");
  const TOKENS = await import("../src/di/tokens");
  const { Server: SocketIOServer } = await import("socket.io");
  const loggerMod: any = await import("../src/logger");
  setupContainer(new SocketIOServer() as any, prisma as any, (loggerMod.default ?? loggerMod) as any);
  getService<any>(TOKENS.MISSION_GENERATOR_SERVICE).stopMidnightScheduler?.();
  const hack: any = getService<any>(TOKENS.HACK_SERVICE);
  const presence: any = getService<any>(TOKENS.PLAYER_PRESENCE_SERVICE);
  const topo: any = getService<any>(TOKENS.NETWORK_TOPOLOGY_SERVICE);
  const breaches: any[] = [];
  hack.on("hack:crew_breach", (e: any) => breaches.push(e));

  const tag = `s3c${Date.now().toString(36)}`;
  const userIds: string[] = [], serverIds: string[] = [];
  const sockets: any[] = [];
  try {
    // ── fixture world: owner O; players A (attacker), B (partner), C (elsewhere)
    const mk = async (s: string) => {
      const u = await prisma.user.create({ data: { username: `${tag}${s}`, email: `${tag}${s}@s3.test`, password: "x", homeIp: await freeIp(prisma), progress: { create: { hacking: 30 } } } });
      userIds.push(u.id);
      return u;
    };
    const [O, A, B, C] = [await mk("o"), await mk("a"), await mk("b"), await mk("c")];
    const srv = async (name: string, accessMethod: string, accessRules: unknown[] = []) => {
      const s = await prisma.gameServer.create({ data: { name: `${tag} ${name}`, ipAddress: await freeIp(prisma), type: "tutorial", role: "general", securityLevel: 1, firewallLevel: 1, encryptionLevel: 0, isOnline: true, isPublic: true, accessMethod, accessRules: accessRules as any, ownerId: O.id } });
      serverIds.push(s.id);
      return s;
    };
    const G = await srv("gate", "open"), V = await srv("vault", "hackable", [{ type: "crew", value: 2 }]);
    const R = await srv("relay", "hackable"), X = await srv("elsewhere", "open");
    for (const [a, b] of [[G, V], [G, R]] as const) {
      await prisma.serverLink.create({ data: { sourceId: a.id, targetId: b.id, linkType: "lan", latency: 2 } });
      await prisma.serverLink.create({ data: { sourceId: b.id, targetId: a.id, linkType: "lan", latency: 2 } });
    }
    for (const u of [A, B, C]) await presence.playerConnected(u.id, `sock-${u.id}`);
    const entries = (uid: string, sid: string) => prisma.serverConnection.findMany({ where: { userId: uid, serverId: sid, accessLevel: { gt: 0 } } });
    const allowed = async (uid: string, sid: string) => (await topo.checkServerAccess(uid, sid)).allowed as boolean;
    const fresh = (uid: string) => hack.cooldowns.delete(uid);

    // ── H ──
    console.log("\nH — a won hack is a way in");
    check("before: a hackable server refuses connect without a hack", !(await allowed(A.id, R.id)));
    fresh(A.id); rolls(0.99, 0.99);
    const lost = await hack.processHackAttempt(A.id, O.id, R.id, HackMethod.EXPLOIT, [], 0);
    check("a LOST hack lets nobody in", !lost.success && (await entries(A.id, R.id)).length === 0 && !(await allowed(A.id, R.id)), lost.message);
    fresh(A.id); rolls(0, 0.99);
    const won = await hack.processHackAttempt(A.id, O.id, R.id, HackMethod.EXPLOIT, [], 0);
    const e1 = await entries(A.id, R.id);
    check("a WON hack (exploit path) admits the attacker: connect's \"Previously hacked\"",
      won.success && won.accessLevel > 0 && e1.length === 1 && (await topo.checkServerAccess(A.id, R.id)).reason === "Previously hacked.", `access ${won.accessLevel}`);
    check("…as an admission, not a connection (inactive, level recorded; the server's live count unchanged)",
      e1[0]?.isActive === false && e1[0]?.accessLevel === won.accessLevel && (await prisma.gameServer.findUniqueOrThrow({ where: { id: R.id } })).currentConnections === 0);
    fresh(A.id); rolls(0, 0.99);
    await hack.processHackAttempt(A.id, O.id, R.id, HackMethod.EXPLOIT, [], 0);
    check("a second win at the same level adds no row", (await entries(A.id, R.id)).length === 1, `${(await entries(A.id, R.id)).length} row(s)`);
    check("nobody else is admitted by A's win", !(await allowed(B.id, R.id)) && !(await allowed(C.id, R.id)));

    // ── K ──
    console.log("\nK — the crew rule");
    check("crewSize reads {type:'crew', value:N>=2} and nothing else",
      crewSize([{ type: "crew", value: 2 }]) === 2 && crewSize([{ type: "crew", value: 1 }]) === null && crewSize([{ type: "allow", value: 2 }]) === null && crewSize(null) === null && crewSize([{ type: "crew", value: "3" }]) === 3);
    const k1 = await hack.crewCheck(A.id, V.id);
    check("not on a linked server: refused, told where to stand", /only opens to a crew of 2 working from .*gate.*Connect there first/.test(k1.error ?? "") && k1.standOn === G.ipAddress, k1.error);
    await presence.playerJoinedServer(A.id, G.id);
    await presence.playerJoinedServer(B.id, X.id);
    const k2 = await hack.crewCheck(A.id, V.id);
    check("on the Gateway with the partner elsewhere: \"1 of 2\"", /needs a crew of 2 .* 1 of 2 there now/.test(k2.error ?? ""), k2.error);
    fresh(A.id);
    const alone = await hack.initiateHackSession(A.id, O.id, V.id, HackMethod.BRUTEFORCE, [], 0, 0);
    fresh(A.id); rolls(0, 0.99);
    const aloneX = await hack.processHackAttempt(A.id, O.id, V.id, HackMethod.EXPLOIT, [], 0);
    check("both hack paths refuse a short crew (minigame session and exploit)",
      !alone.success && /1 of 2/.test(alone.error ?? "") && !aloneX.success && /1 of 2/.test(aloneX.message) && (await entries(A.id, V.id)).length === 0, `${alone.error} · ${aloneX.message}`);
    check("an ordinary server is not a crew server", (await hack.crewCheck(A.id, R.id)).need === null);
    await presence.playerLeftServer(B.id, X.id);
    await presence.playerJoinedServer(B.id, G.id);
    await presence.playerJoinedServer(C.id, X.id);
    const k3 = await hack.crewCheck(A.id, V.id);
    check("both on the Gateway: the crew is the two of them", !k3.error && k3.need === 2 && k3.crew.length === 2 && k3.crew.includes(B.id) && !k3.crew.includes(C.id), JSON.stringify(k3.crew.length));

    const solveAll = () => {
      const s = hack.activeHacks.get(A.id);
      s.layerResults = s.layers.map(() => ({ solved: true, timeUsed: 1 }));
    };
    // The partner walks off mid-hack.
    fresh(A.id);
    const s1 = await hack.initiateHackSession(A.id, O.id, V.id, HackMethod.BRUTEFORCE, [], 0, 0);
    solveAll();
    await presence.playerLeftServer(B.id, G.id);
    rolls(0.99);
    const r1 = await hack.resolveHackSession(A.id);
    check("a partner who leaves mid-hack resets the lock: every layer solved, still no way in",
      s1.success && r1.hackResult?.success === false && (r1.output ?? []).some((l: string) => /crew broke up/.test(l)) && (await entries(A.id, V.id)).length === 0 && breaches.length === 0,
      (r1.output ?? []).find((l: string) => /crew broke up/.test(l))?.trim().slice(0, 70));
    // Together to the end.
    await presence.playerJoinedServer(B.id, G.id);
    fresh(A.id);
    await hack.initiateHackSession(A.id, O.id, V.id, HackMethod.BRUTEFORCE, [], 0, 0);
    solveAll();
    rolls(0.99);
    const r2 = await hack.resolveHackSession(A.id);
    check("a crew win admits the whole crew — attacker and partner",
      r2.hackResult?.success === true && (await allowed(A.id, V.id)) && (await allowed(B.id, V.id)), `access ${r2.hackResult?.accessLevel}`);
    check("…and nobody who was not standing by", !(await allowed(C.id, V.id)));
    check("…and the partner is told (hack:crew_breach names them, not the attacker)",
      breaches.length === 1 && breaches[0].memberIds.length === 1 && breaches[0].memberIds[0] === B.id && breaches[0].attackerName === A.username && breaches[0].targetIp === V.ipAddress);
    const adj = await topo.getAdjacentServers(G.id);
    check("topology reports the crew size (scan's CREW n)", adj.find((x: any) => x.serverId === V.id)?.crew === 2 && adj.find((x: any) => x.serverId === R.id)?.crew === null);
    for (const u of [A, B, C]) await presence.playerDisconnected(u.id);
  } finally {
    Math.random = realRandom;
    for (const s of sockets) s.disconnect();
    // Users first: deleteFixtureUsers removes their hack logs, and a hack
    // log RESTRICTs deleting the server it targeted.
    await deleteFixtureUsers(prisma, userIds).catch((e) => { fail++; console.log(`  [FAIL] cleanup — users: ${e}`); });
    if (serverIds.length) await prisma.gameServer.deleteMany({ where: { id: { in: serverIds } } }).catch((e) => { fail++; console.log(`  [FAIL] cleanup — servers: ${e}`); });
  }
  const left = await prisma.gameServer.count({ where: { id: { in: serverIds } } });
  check("every fixture server is gone", left === 0, `${left} left`);

  // ── S ──
  console.log("\nS — the seeded shared targets");
  const gw = await prisma.gameServer.findUnique({ where: { ipAddress: "10.10.10.1" }, select: { id: true } });
  const sysadmin = await prisma.user.findUnique({ where: { username: "sysadmin" }, select: { id: true } });
  const relay = await prisma.gameServer.findUnique({ where: { ipAddress: "10.10.10.40" }, include: { network: true, linksOut: { select: { targetId: true } } } });
  const vault = await prisma.gameServer.findUnique({ where: { ipAddress: "10.10.10.50" }, include: { network: true, linksOut: { select: { targetId: true } } } });
  const shared = (s: typeof relay) => !!s && s.network?.zone === "training" && s.generatedForUserId === null && s.ownerId === sysadmin?.id && s.isPublic && s.accessMethod === "hackable" && s.securityLevel === 1;
  check("the Relay (10.10.10.40) and Vault (10.10.10.50): level 1, hackable, public, on the training network, sysadmin's, the same for everyone",
    shared(relay) && shared(vault), `relay ${shared(relay)} · vault ${shared(vault)}`);
  check("the Vault needs a crew of two; the Relay does not", crewSize(vault?.accessRules) === 2 && crewSize(relay?.accessRules) === null);
  check("the Vault's only link is the Gateway — the Gateway is where a crew stands",
    vault?.linksOut.length === 1 && vault.linksOut[0]!.targetId === gw?.id, `${vault?.linksOut.length} link(s)`);
  const manifest = await prisma.fileSystemNode.findFirst({ where: { serverId: vault?.id ?? "-", name: "crew_manifest.txt" } });
  check("the Vault says what it is, to whoever gets in", !!manifest && /two people hold the Gateway/.test(manifest.content ?? ""));
  const { FORUM_THREAD_POOL } = await import("../src/content/forumThreads");
  const lfg = FORUM_THREAD_POOL.hub.find((t) => t.id === "hub.lfg_training");
  const liveLfg = await prisma.post.findFirst({ where: { title: lfg?.title ?? "-", forum: { url: "junction.pub" } }, select: { content: true } });
  check("the LFG thread points at both — in the pool and on the live Junction",
    /10\.10\.10\.40/.test(lfg?.content ?? "") && /10\.10\.10\.50/.test(lfg?.content ?? "") && liveLfg?.content === lfg?.content, liveLfg ? "live thread matches" : "no live thread");

  // ── E ──
  console.log("\nE — two players on the dev server");
  const join = async (s: string) => {
    const name = `${tag}${s}`;
    const res = await fetch(`${BASE}/api/auth/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: name, email: `${name}@example.test`, password: "Passw0rd!s3c" }) });
    const body: any = await res.json();
    if (!res.ok) throw new Error(`register failed ${res.status}: ${JSON.stringify(body)}`);
    const socket = ioClient(BASE, { auth: { token: body.token }, transports: ["websocket"] });
    sockets.push(socket);
    await new Promise<void>((ok, bad) => { socket.on("connect", () => ok()); socket.on("connect_error", (e: Error) => bad(e)); setTimeout(() => bad(new Error("connect timeout")), 15000); });
    await new Promise((ok) => socket.emit("authenticated", (x: any) => ok(x)));
    const pushes: any[] = [];
    socket.on("command:result", (r: any) => pushes.push(r));
    const me = await prisma.user.findUniqueOrThrow({ where: { username: name }, select: { id: true } });
    const exec = (command: string, args: string[], ms = 45000) => new Promise<any>((ok) => {
      const t = setTimeout(() => ok({ output: "<timeout>" }), ms);
      socket.emit("command:execute", { command, args, terminalCols: 100 }, (r: any) => { clearTimeout(t); ok(r); });
    });
    const walkTo = async (ip: string) => {
      let r = await exec("connect", [ip]);
      const ack = solveHandshake(replyText(r));
      if (ack) r = await exec("handshake.ack", ack);
      const target = await prisma.gameServer.findUniqueOrThrow({ where: { ipAddress: ip }, select: { id: true } });
      for (let i = 0; i < 30; i++) {
        if (await prisma.serverConnection.findFirst({ where: { userId: me.id, serverId: target.id, isActive: true } })) return true;
        await new Promise((ok) => setTimeout(ok, 300));
      }
      return false;
    };
    return { name, id: me.id, socket, pushes, exec, walkTo };
  };
  try {
    const p1 = await join("p1"), p2 = await join("p2");
    const walked = (await p1.walkTo("10.0.0.1")) && (await p1.walkTo("10.10.10.1"));
    check("a new player walks home → Internet Exchange → Training Gateway", walked);
    const before = p1.pushes.length;
    await p1.exec("scan", []);
    let scanText = "";
    for (let i = 0; i < 60 && !scanText; i++) {
      scanText = p1.pushes.slice(before).map((r) => replyText(r)).find((t) => /Topology Scan/.test(t)) ?? "";
      if (!scanText) await new Promise((ok) => setTimeout(ok, 500));
    }
    const vaultRow = scanText.split("\n").find((l) => l.includes("10.10.10.50")) ?? "";
    check("scan from the Gateway marks the Vault CREW 2, and says what that means",
      /CREW 2/.test(vaultRow) && /CREW n: hack it with n players connected here/.test(scanText.replace(/\s*\n\s*/g, " ")), vaultRow.replace(/\s+/g, " ").trim());
    const alone = await p1.exec("hack", ["10.10.10.50"]);
    check("alone on the Gateway: refused before any prep, with a hint ('players')",
      alone.success === false && /needs a crew of 2/.test(replyText(alone)) && alone.suggestedCommand === "players", `${replyText(alone).slice(0, 60)} · hint ${alone.suggestedCommand}`);
    const walked2 = (await p2.walkTo("10.0.0.1")) && (await p2.walkTo("10.10.10.1"));
    // The crew notice used to go out right after the crew check, ahead of the
    // tool and resource checks: a hack refused for an unowned tool still told
    // the partner to hold (found 2026-12-25). It goes out once the prep runs.
    const p2BeforeRefused = p2.pushes.length;
    const refusedTools = await p1.exec("hack", ["10.10.10.50", "--tools", "no_such_tool"]);
    await new Promise((ok) => setTimeout(ok, 1000));
    const toldEarly = p2.pushes.slice(p2BeforeRefused).map((r) => replyText(r)).find((t) => /\[CREW\]/.test(t)) ?? "";
    check("a crew hack refused before its prep starts (unknown tool) tells the partner nothing",
      walked2 && refusedTools.success === false && /Cannot use those tools/.test(replyText(refusedTools)) && toldEarly === "",
      `${replyText(refusedTools).slice(0, 50)} · told ${JSON.stringify(toldEarly.slice(0, 40))}`);
    const p2Before = p2.pushes.length;
    const together = await p1.exec("hack", ["10.10.10.50"]);
    let told = "";
    for (let i = 0; i < 20 && !told; i++) {
      told = p2.pushes.slice(p2Before).map((r) => replyText(r)).find((t) => /\[CREW\]/.test(t)) ?? "";
      if (!told) await new Promise((ok) => setTimeout(ok, 250));
    }
    check("with a partner on the Gateway the hack starts, and the partner is told to hold",
      walked2 && together.success !== false && !/crew of 2/.test(replyText(together)) && told.includes(p1.name) && /Stay connected/.test(told), told.slice(0, 80));
  } catch (e) {
    fail++; console.log(`  [FAIL] E — ${e instanceof Error ? e.message : e}`);
  } finally {
    for (const s of sockets) s.disconnect();
    await deleteRegisteredUsers(prisma).catch((e) => { fail++; console.log(`  [FAIL] cleanup — registered users: ${e}`); });
  }

  console.log(`\n=== ${pass} PASS / ${fail} FAIL ===`);
  await prisma.$disconnect();
  process.stdout.write("", () => process.exit(fail > 0 ? 1 : 0));
}

main().catch(async (e) => {
  Math.random = realRandom;
  console.error(e);
  await deleteRegisteredUsers(prisma).catch((err) => console.error("cleanup — registered users:", err));
  await prisma.$disconnect();
  process.exit(1);
});
