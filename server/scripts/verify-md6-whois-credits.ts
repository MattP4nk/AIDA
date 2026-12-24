/**
 * MD6 (maintainer decision, 2026-12-22) — `whois` credits behind a skill.
 *
 *   "Gate it behind a skill, we could use some kind of defense and a minigame
 *    in some cases (when the task is extra hard); this could become easier in
 *    the case of holding evidence or tracks of said player hacking."
 *
 * Before: `whois <anyone>` printed their exact credit balance to anyone.
 *
 *   W-1  the rule (utils/whoisIntel): viewer social eng + evidence bonus vs the
 *        target's cryptography; clear / crackable / sealed, boundaries both sides
 *   W-2  the evidence is what the VIEWER holds: the target's DETECTED hacks on
 *        the viewer, and the viewer's ACTIVE trace on them — not undetected
 *        hacks, not hacks on someone else, not the viewer's own hacks on them
 *   W-3  `whois` shows the balance only when clear; otherwise [ENCRYPTED] and
 *        the way in (crack, or "evidence helps") — the number never leaks
 *   W-4  `whois.crack` opens a memory trace only when crackable, at the rule's
 *        difficulty, answer kept server-side; `whois.extract` with the real
 *        answer reveals the balance and trains social eng; wrong answers burn
 *        attempts and end the crack
 *   W-5  the wiring: client knows the panel type and the commands
 *
 * Drives the real presence service and command module on private fixtures
 * (three players, two servers, hack logs, a trace), deleted by id in `finally`.
 * No dev server needed. Run: npx tsx scripts/verify-md6-whois-credits.ts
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
const root = new URL("../..", import.meta.url).pathname;
const read = (rel: string) => stripComments(readFileSync(root + rel, "utf8"), rel);

/** Solve a memory-trace dump from what the PLAYER sees (displayText + hints). */
function solveMemoryTrace(displayText: string[], hints: string[], tokenLength: number): string | null {
  const rows = displayText
    .map((l) => /^\s*0x([0-9A-F]{6})\s+((?:[0-9A-F]{2}\s*){16})$/i.exec(l))
    .filter((m): m is RegExpExecArray => !!m)
    .map((m) => ({ addr: parseInt(m[1]!, 16), bytes: m[2]!.trim().split(/\s+/).map((b) => parseInt(b, 16)) }));
  const xorHint = hints.map((h) => /XOR to 0x([0-9A-F]{2})/i.exec(h)).find(Boolean);
  const want = xorHint ? parseInt(xorHint[1]!, 16) : null;
  const hex = (n: number, w = 2) => n.toString(16).toUpperCase().padStart(w, "0");
  for (const r of rows) {
    if (r.addr % 0x20 !== 0 || r.bytes[4] !== 0xde || r.bytes[5] !== 0xad) continue;
    const token = r.bytes.slice(8, 8 + tokenLength);
    if (want !== null && token.reduce((a, b) => a ^ b, 0) !== want) continue;
    return `0x${hex(r.addr, 6)} ${token.map((b) => hex(b)).join("")}`;
  }
  return null;
}

async function main() {
  console.log("\n=== MD6 — whois credits behind a skill ===");
  const { setupContainer, getService } = await import("../src/di/container");
  const TOKENS = await import("../src/di/tokens");
  const { Server: SocketIOServer } = await import("socket.io");
  const loggerMod: any = await import("../src/logger");
  setupContainer(new SocketIOServer() as any, prisma as any, (loggerMod.default ?? loggerMod) as any);
  const { creditIntel, walletDefence, whoisEvidenceBonus } = await import("../src/utils/whoisIntel");
  const B = await import("../src/config/gameBalance");

  console.log("\nW-1 — the rule");
  check("PRECONDITION: constants as documented",
    B.WHOIS_CRACKABLE_MARGIN === 25 && B.WHOIS_EVIDENCE_DIVISOR === 2 && B.WHOIS_TRACE_BONUS === 15 && B.WHOIS_EVIDENCE_BONUS_CAP === 50);
  const bands: Array<[number, number, number, string, number]> = [
    // attack, defence, bonus, band, minigame difficulty
    [30, 30, 0, "clear", 0],     // margin 0: the edge is inclusive
    [29, 30, 0, "crackable", 5], // -1
    [10, 30, 0, "crackable", 8], // -20
    [5, 30, 0, "crackable", 9],  // -25: last crackable
    [4, 30, 0, "sealed", 0],     // -26
    [4, 30, 1, "crackable", 9],  // evidence moves a sealed wallet into reach
  ];
  const wrongBand = bands.filter(([a, d, b, band, diff]) => {
    const r = creditIntel(a, d, b);
    return r.band !== band || r.minigameDifficulty !== diff;
  });
  check(`all ${bands.length} band cases, boundaries on both sides`, wrongBand.length === 0, JSON.stringify(wrongBand));
  const bonuses: Array<[number | null, boolean, number]> = [
    [null, false, 0], [0, false, 0], [-5, false, 0], [41, false, 20], [0, true, 15], [41, true, 35], [100, true, 50], [100, false, 50],
  ];
  const wrongBonus = bonuses.filter(([e, t, want]) => whoisEvidenceBonus(e, t) !== want);
  check("evidence bonus: half the best evidence, +15 for a trace, capped at 50", wrongBonus.length === 0, JSON.stringify(wrongBonus));

  const presenceReal = getService<any>(TOKENS.PLAYER_PRESENCE_SERVICE);
  const stamp = String(process.hrtime.bigint()).slice(-7);
  const userIds: string[] = [];
  const serverIds: string[] = [];
  const CREDITS = 987_654;
  try {
    const mk = async (tag: string, progress: { socialEng?: number; cryptography?: number; credits?: number }) => {
      const u = await prisma.user.create({
        data: {
          username: `md6${tag}${stamp}`, email: `md6${tag}${stamp}@md6.test`, password: "x",
          homeIp: await freeIp(prisma),
          progress: { create: progress },
        },
      });
      userIds.push(u.id);
      return u;
    };
    const viewer = await mk("v", { socialEng: 20 });
    // Every wallet starts as the stock app (+15), so cryptography 35 defends at 50.
    const target = await mk("t", { cryptography: 35, credits: CREDITS });
    const third = await mk("x", {});
    const mkServer = async (tag: string, ownerId: string) => {
      const s = await prisma.gameServer.create({
        data: { name: `MD6 ${tag} ${stamp}`, ipAddress: await freeIp(prisma), type: "corporate", ownerId, securityLevel: 3 },
      });
      serverIds.push(s.id);
      return s;
    };
    const vServer = await mkServer("viewer", viewer.id);
    const xServer = await mkServer("third", third.id);
    const log = (attackerId: string, targetId: string, serverId: string, detected: boolean, evidenceLeft: number) =>
      prisma.hackLog.create({
        data: { attackerId, targetId, targetServerId: serverId, method: "brute_force", stealthLevel: 1, success: true, detected, accessLevel: 1, evidenceLeft },
      });
    const intel = () => presenceReal.getCreditIntel(viewer.id, target.id);

    console.log("\nW-2 — the evidence is the viewer's");
    let i = await intel();
    check("baseline: social eng 20 vs cryptography 35 + stock wallet 15 is sealed (margin -30)", i.band === "sealed" && i.margin === -30, JSON.stringify(i));
    await log(target.id, viewer.id, vServer.id, false, 90);
    await log(target.id, third.id, xServer.id, true, 90);
    await log(viewer.id, target.id, xServer.id, true, 90);
    i = await intel();
    check("undetected hacks, hacks on someone else, and the viewer's own hacks count for nothing",
      i.evidenceBonus === 0 && i.band === "sealed", JSON.stringify(i));
    await log(target.id, viewer.id, vServer.id, true, 30);
    i = await intel();
    check("a detected hack on the viewer (evidence 30) is worth 15: crackable at -15, difficulty 7",
      i.evidenceBonus === 15 && i.band === "crackable" && i.margin === -15 && i.minigameDifficulty === 7, JSON.stringify(i));
    const trace = await prisma.activeTrace.create({
      data: { targetId: target.id, initiatedBy: viewer.id, serverId: vServer.id, evidenceLevel: 30, status: "evaded", expiresAt: new Date(Date.now() + 3_600_000) },
    });
    i = await intel();
    check("an evaded trace counts for nothing", i.evidenceBonus === 15, JSON.stringify(i));
    await prisma.activeTrace.update({ where: { id: trace.id }, data: { status: "active" } });
    i = await intel();
    check("an active trace adds 15: clear at margin 0", i.evidenceBonus === 30 && i.band === "clear" && i.margin === 0, JSON.stringify(i));
    const self = await presenceReal.getCreditIntel(target.id, target.id);
    check("your own wallet is always clear", self.band === "clear");

    // ── The command module, on the real service; the target is "online" ──
    const { container } = await import("tsyringe");
    const presenceStub = {
      findPlayerByUsername: (u: string) => (u.toLowerCase() === target.username.toLowerCase() ? { userId: target.id, username: target.username } : undefined),
      getPlayerDetails: (id: string) => presenceReal.getPlayerDetails(id),
      getCreditIntel: (a: string, b: string) => presenceReal.getCreditIntel(a, b),
    };
    container.register(TOKENS.PLAYER_PRESENCE_SERVICE, { useValue: presenceStub });
    let onComplete: (() => Promise<void>) | undefined;
    container.register(TOKENS.MEMORY_SERVICE, { useValue: {
      canSpawnProcess: () => ({ allowed: true }),
      initComputerSpec: () => {},
      spawnGameProcess: (...a: any[]) => { onComplete = a[6]; return { pid: 1, duration: 1000 }; },
    } });
    const { PlayerInfoCommandsModule } = await import("../src/services/commandModules/playerInfoCommands");
    const mod: any = new PlayerInfoCommandsModule();
    const ctx = (): any => ({
      userId: viewer.id, terminalWidth: 80,
      playerProgress: getService<any>(TOKENS.PLAYER_PROGRESS_REPOSITORY),
    });
    const run = (command: string, args: string[]) => mod.execute({ command, args, terminalId: "md6" }, ctx());
    const whois = async () => {
      const emitted: any[] = [];
      onComplete = undefined;
      const c = ctx();
      c.io = { to: () => ({ emit: (_e: string, p: any) => emitted.push(p) }) };
      await mod.execute({ command: "whois", args: [target.username], terminalId: "md6" }, c);
      await (onComplete as (() => Promise<void>) | undefined)?.();
      return String(emitted[0]?.output ?? "");
    };
    const setCrypto = (cryptography: number) => prisma.playerProgress.update({ where: { userId: target.id }, data: { cryptography } });
    const N = String(CREDITS);

    console.log("\nW-3 — whois shows the balance only when clear");
    // Evidence bonus is now 30; viewer social eng 20.
    let out = await whois();
    check("clear (defence 50): the balance is shown", out.includes(N) && !out.includes("[ENCRYPTED]"), out.split("\n").find((l) => l.includes("Credits")) ?? "");
    await prisma.playerProgress.update({ where: { userId: target.id }, data: { forensics: 0 } });
    out = await whois();
    const fLine = out.split("\n").find((l) => l.includes("Forensics:")) ?? "";
    check("a skill trained to 0 shows as 0, not the default (was `|| 5`)", /Forensics:\s+0\s/.test(fLine), fLine.trim());
    await setCrypto(45); // defence 60, margin -10: crackable
    out = await whois();
    check("crackable (defence 60): [ENCRYPTED], the number never appears", out.includes("[ENCRYPTED]") && !out.includes(N));
    check("  and it names the way in", out.includes(`whois.crack ${target.username}`));
    await setCrypto(75); // defence 90, margin -40: sealed
    out = await whois();
    check("sealed (defence 90): [ENCRYPTED], no crack offered, evidence named",
      out.includes("[ENCRYPTED]") && !out.includes(N) && !out.includes("whois.crack") && /Evidence/.test(out));

    console.log("\nW-4 — whois.crack / whois.extract");
    let r = await run("whois.crack", [target.username]);
    check("sealed: whois.crack refuses and opens nothing",
      !r.success && /beyond your social engineering/.test(r.output) && !r.data?.fileAccessSessionId, r.output);
    await setCrypto(35);
    r = await run("whois.crack", [target.username]);
    check("clear: nothing to crack", r.success && /open to you/.test(r.output) && !r.data?.fileAccessSessionId, r.output);
    await setCrypto(45);
    r = await run("whois.crack", [target.username]);
    const ch = r.data?.challenge;
    check("crackable: a memory-trace panel opens, typed `whois`",
      r.success && r.data?.fileAccessType === "whois" && !!r.data?.fileAccessSessionId && ch?.type === "memory_trace", JSON.stringify({ t: r.data?.fileAccessType, c: ch?.type }));
    check("  at the rule's difficulty (margin -10 -> 6)", ch?.difficulty === 6, String(ch?.difficulty));
    check("  the answer stays server-side", ch && !("solution" in ch) && !("metadata" in ch));
    check("  it says how to submit", (ch?.displayText ?? []).some((l: string) => l.includes("whois.extract")));
    check("  and the balance is not in it", !JSON.stringify(r).includes(N));
    const again = await run("whois.crack", [target.username]);
    check("a second crack while one runs is refused", !again.success && /already running/.test(again.output), again.output);
    const wrong = await run("whois.extract", ["0x000000", "00000000"]);
    check("a wrong answer burns an attempt and leaks nothing", !wrong.success && /attempt/.test(wrong.output) && !wrong.output.includes(N), wrong.output);
    const answer = solveMemoryTrace(ch?.displayText ?? [], ch?.hints ?? [], 5); // d<=6 -> 5-byte token
    check("PRECONDITION: the dump is solvable from what the player sees", !!answer, String(answer));
    const before = (await prisma.playerProgress.findUnique({ where: { userId: viewer.id } }))!.socialEng;
    const right = await run("whois.extract", (answer ?? "").split(" "));
    check("the real answer decrypts the wallet", right.success && right.output.includes(N) && right.data?.fileAccessResolved === true, right.output);
    const after = (await prisma.playerProgress.findUnique({ where: { userId: viewer.id } }))!.socialEng;
    // MD8 (2026-12-23): by the relative bands, not the old flat 3 + difficulty.
    const { bandForDifficulty, skillAward } = await import("../src/utils/skillAward");
    const d = Number(ch?.difficulty);
    check("PRECONDITION: the challenge carries its difficulty", Number.isFinite(d) && d >= 1, String(ch?.difficulty));
    const expected = skillAward(bandForDifficulty(d, before), { success: true });
    check("  and trains social eng by the MD8 band", after - before === expected, `${before} -> ${after}, expected +${expected}`);
    check("  and says so", expected > 0 ? right.output.includes(`+${expected} Social Eng`) : /No Social Eng gained/.test(right.output), right.output);
    const gone = await run("whois.extract", (answer ?? "").split(" "));
    check("  the crack is spent (no replay)", !gone.success && /No wallet crack/.test(gone.output), gone.output);
    // Exhaustion: difficulty 6 -> 2 attempts.
    await run("whois.crack", [target.username]);
    await run("whois.extract", ["0x000000", "00000000"]);
    const last = await run("whois.extract", ["0x000000", "00000000"]);
    check("attempts run out: the crack ends, resolved", !last.success && /exhausted/.test(last.output) && last.data?.fileAccessResolved === true, last.output);
    const after2 = await run("whois.extract", ["0x000000", "00000000"]);
    check("  and nothing is left to submit to", /No wallet crack/.test(after2.output), after2.output);
    // Phase 8 review: a crack that timed out is dead. The "already running"
    // refusal read the map without the expiry, so a player who let one lapse
    // was locked out until the 30s prune sweep.
    const opened = await run("whois.crack", [target.username]);
    check("PRECONDITION: a crack is open", opened.success && !!opened.data?.fileAccessSessionId, opened.output);
    const realNow = Date.now;
    let lapsed: any;
    try {
      const skew = 30 * 60_000;
      Date.now = () => realNow() + skew;
      lapsed = await run("whois.crack", [target.username]);
    } finally { Date.now = realNow; }
    check("a crack that timed out does not block a new one", lapsed?.success && !!lapsed?.data?.fileAccessSessionId && !/already running/.test(lapsed?.output ?? ""), lapsed?.output);
    await run("whois.extract", ["0x000000", "00000000"]);
    await run("whois.extract", ["0x000000", "00000000"]); // exhaust it: nothing left open

    console.log("\nW-7 — the credits leaderboard goes through the same gate (Phase 8 review)");
    // It printed every top balance to anyone, past the wallet MD6 sells.
    const TOP = 1_999_999_999; // rank 1, whatever the dev DB holds
    await prisma.playerProgress.update({ where: { userId: target.id }, data: { credits: TOP } });
    const row = (out: string) => out.split("\n").find((l) => l.includes(target.username)) ?? "";
    await setCrypto(45); // crackable for this viewer
    let board = await run("leaderboard", ["credits"]);
    check("crackable: the target's row is [ENCRYPTED], the number nowhere",
      board.success && row(board.output).includes("[ENCRYPTED]") && !board.output.includes(String(TOP)), row(board.output).trim());
    await setCrypto(35); // clear for this viewer
    board = await run("leaderboard", ["credits"]);
    check("clear: the balance is shown", row(board.output).includes(String(TOP)) && !row(board.output).includes("[ENCRYPTED]"), row(board.output).trim());
    const asTargetBoard = await mod.execute({ command: "leaderboard", args: ["credits"], terminalId: "md6" }, { ...ctx(), userId: target.id });
    check("your own balance is always shown", row(asTargetBoard.output).includes(String(TOP)), row(asTargetBoard.output).trim());
    await setCrypto(45);
    board = await run("leaderboard", ["level"]);
    check("other categories are untouched", board.success && !board.output.includes("[ENCRYPTED]"));

    console.log("\nW-6 — the wallet app (maintainer: minimal security the player can improve)");
    const stock = walletDefence(5, 1), top = walletDefence(5, 4);
    check("the app adds 15 / 25 / 40 / 60 by level; out-of-range levels clamp",
      stock === 20 && walletDefence(5, 2) === 30 && walletDefence(5, 3) === 45 && top === 65 &&
      walletDefence(5, 0) === 20 && walletDefence(5, 9) === 65, `${stock} … ${top}`);
    const fresh = creditIntel(5, stock, 0);
    check("a NEW wallet is crackable, not open (fresh reader 5 vs 5 + stock 15)",
      fresh.band === "crackable" && fresh.margin === -15, JSON.stringify(fresh));
    const { DefenseCommandsModule } = await import("../src/services/commandModules/defenseCommands");
    const def: any = new DefenseCommandsModule();
    const asTarget = (command: string, args: string[]) => def.execute(
      { command, args, terminalId: "md6" },
      { userId: target.id, terminalWidth: 80, playerProgress: getService<any>(TOKENS.PLAYER_PROGRESS_REPOSITORY), gameStateManager: { getSession: () => null } },
    );
    const progressOf = () => prisma.playerProgress.findUnique({ where: { userId: target.id }, select: { credits: true, homeWallet: true, cryptography: true } });
    const p0 = (await progressOf())!;
    check("PRECONDITION: the fixture has the stock app", p0.homeWallet === 1, String(p0.homeWallet));
    const app = await asTarget("wallet", []);
    const strength = walletDefence(p0.cryptography, 1);
    check("`wallet` shows the balance, the app and its strength",
      app.success && app.output.includes(String(p0.credits)) && /Level 1 — Stock/.test(app.output) &&
      new RegExp(`Strength:\\s+${strength}\\b`).test(app.output) && /upgrade wallet 2/.test(app.output),
      (app.output.split("\n").find((l: string) => l.includes("Strength")) ?? "").trim());
    const marginBefore = (await intel()).margin;
    const up = await asTarget("upgrade", ["wallet", "2"]);
    const p1 = (await progressOf())!;
    check("`upgrade wallet 2` charges 2500 and raises the app", up.success && p1.homeWallet === 2 && p0.credits - p1.credits === 2500,
      `${up.output.split("\n")[0]}; ${p0.credits} -> ${p1.credits}`);
    check("  and readers lose 10 points of margin (15 -> 25)", (await intel()).margin === marginBefore - 10);
    const rebuy = await asTarget("upgrade", ["wallet", "2"]);
    const p2 = (await progressOf())!;
    check("buying the same level again is refused and charges nothing", !rebuy.success && p2.credits === p1.credits, rebuy.output);
    const bad = [await asTarget("upgrade", ["wallet", "1"]), await asTarget("upgrade", ["wallet", "5"])];
    check("level 1 (stock) and level 5 are refused", bad.every((r: any) => !r.success && /Usage: upgrade wallet/.test(r.output)));
    // Phase 8 review: parseInt("two") is NaN, which no range check rejects —
    // the price lookup came back undefined and the purchase threw.
    const junk: Array<[string, string, RegExp]> = [
      ["wallet", "two", /Usage: upgrade wallet/], ["wallet", "3x", /Usage: upgrade wallet/],
      ["firewall", "abc", /Usage: upgrade firewall/], ["vault", "one", /Usage: upgrade vault/], ["ids", "2.5", /Usage: upgrade ids/],
    ];
    const junkOut: string[] = [];
    for (const [d, lv, usage] of junk) {
      let r: any;
      try { r = await asTarget("upgrade", [d, lv]); } catch (e) { r = { success: false, output: `THREW ${e instanceof Error ? e.message : e}` }; }
      if (r.success || !usage.test(r.output)) junkOut.push(`${d} ${lv}: ${String(r.output).split("\n")[0]}`);
    }
    const pJunk = (await progressOf())!;
    check("a level that is not a number is the usage text, on every branch, and charges nothing",
      junkOut.length === 0 && pJunk.credits === p1.credits && pJunk.homeWallet === 2, junkOut.join(" | "));
    await prisma.playerProgress.update({ where: { userId: target.id }, data: { credits: 100 } });
    const poor = await asTarget("upgrade", ["wallet", "3"]);
    const p3 = (await progressOf())!;
    check("without the credits: refused, nothing changes", !poor.success && /Not enough credits/.test(poor.output) && p3.homeWallet === 2 && p3.credits === 100, poor.output);
    const defs = await asTarget("defenses", []);
    check("`defenses` lists the wallet", /Wallet: Level 2 \(Hardened\)/.test(defs.output));

    console.log("\nW-5 — the wiring");
    const term = read("client/src/components/Terminal.svelte");
    check("the client autocompletes whois.crack and whois.extract", /"whois\.crack"/.test(term) && /"whois\.extract"/.test(term));
    check("fileAccessType is one shared union including whois",
      /export type FileAccessType = [^;]*"whois"/.test(read("shared/types/commandData.ts")) &&
      /type: FileAccessType;/.test(read("client/src/services/socket.ts")));
    const pic = read("server/src/services/commandModules/playerInfoCommands.ts");
    check("whois renders the credits line through the gate, never the raw number",
      /whoisCreditsLine\(details\.credits, intel\)/.test(pic) && !/value: `\$\{details\.credits\}`/.test(pic));
  } finally {
    await prisma.activeTrace.deleteMany({ where: { targetId: { in: userIds } } })
      .catch((e) => { fail++; console.log(`  [FAIL] cleanup — traces: ${e}`); });
    await prisma.hackLog.deleteMany({ where: { targetServerId: { in: serverIds } } })
      .catch((e) => { fail++; console.log(`  [FAIL] cleanup — hack logs: ${e}`); });
    await prisma.gameServer.deleteMany({ where: { id: { in: serverIds } } })
      .catch((e) => { fail++; console.log(`  [FAIL] cleanup — servers: ${e}`); });
    await deleteFixtureUsers(prisma, userIds)
      .catch((e) => { fail++; console.log(`  [FAIL] cleanup — users: ${e}`); });
  }

  console.log(`\n=== ${pass} PASS / ${fail} FAIL ===`);
  await prisma.$disconnect();
  process.stdout.write("", () => process.exit(fail > 0 ? 1 : 0));
}

main().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });
