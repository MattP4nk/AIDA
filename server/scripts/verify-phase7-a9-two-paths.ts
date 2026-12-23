/**
 * Phase 7 A9 — `probe` and `whois`: one report each.
 *
 * Both commands used to run either as a background process (result emitted
 * later over the socket) or, with no memoryService, instantly — and each wrote
 * its whole report out twice, once per path. A9 extracted the reports into
 * `buildProbeOutput` and `formatWhois` and pinned "background output ===
 * fallback output".
 *
 * A4 then deleted the instant fallback: it ran only when memoryService — a
 * registered singleton — was missing, so it could never run. With one path,
 * the property that still matters is that the path that DOES run emits
 * exactly the report the shared builder produces. That is what this pins.
 *
 * The golden master does NOT cover `probe`. One-time OLD-vs-NEW differential:
 *   npx tsx scripts/verify-phase7-a9-two-paths.ts --record <file>   (old code)
 *   npx tsx scripts/verify-phase7-a9-two-paths.ts --compare <file>  (new code)
 * Not a tracked baseline on purpose: probe output reads live state.
 *
 * Read-only: probe, canAccessServer and the topology lookup write nothing, so
 * reading existing servers is safe (CLAUDE.md §2 forbids MUTATING ambient state).
 *
 * whois is fed SYNTHETIC player details through a stubbed presence service
 * (registered in the harness's own container — command modules resolve their
 * services there, not from the context), so its input is deterministic.
 *
 * Run: npx tsx scripts/verify-phase7-a9-two-paths.ts
 */
import "reflect-metadata";
import { PrismaClient } from "@prisma/client";
import { readFileSync, writeFileSync } from "node:fs";

const prisma = new PrismaClient();
let pass = 0, fail = 0;
function check(n: string, ok: boolean, d = "") {
  if (ok) { pass++; console.log(`  [PASS] ${n}${d ? ` — ${d}` : ""}`); }
  else { fail++; console.log(`  [FAIL] ${n}${d ? ` — ${d}` : ""}`); }
}

async function main() {
  console.log("\n=== Phase 7 A9 — probe & whois: one report, two paths ===");
  const { setupContainer, getService } = await import("../src/di/container");
  const TOKENS = await import("../src/di/tokens");
  const { Server: SocketIOServer } = await import("socket.io");
  const loggerMod: any = await import("../src/logger");
  setupContainer(new SocketIOServer() as any, prisma as any, (loggerMod.default ?? loggerMod) as any);
  const { NetworkCommandsModule } = await import("../src/services/commandModules/networkCommands");
  const mod: any = new NetworkCommandsModule();

  // Deterministic sample: servers with a network (exercises Network/Zone) and
  // without; a player at networking >= 30 (exercises Linked Servers) and below.
  const withNet = await prisma.gameServer.findMany({ where: { networkId: { not: null } }, orderBy: { id: "asc" }, take: 3, select: { ipAddress: true } });
  const noNet = await prisma.gameServer.findMany({ where: { networkId: null }, orderBy: { id: "asc" }, take: 2, select: { ipAddress: true } });
  const skilled = await prisma.playerProgress.findFirst({ where: { networking: { gte: 30 } }, orderBy: { userId: "asc" }, select: { userId: true } });
  const novice = await prisma.playerProgress.findFirst({ where: { networking: { lt: 30 } }, orderBy: { userId: "asc" }, select: { userId: true } });
  const servers = [...withNet, ...noNet].map((s) => s.ipAddress);
  const users = [skilled?.userId, novice?.userId].filter((u): u is string => !!u);

  // Vacuity guards — a sample that exercises nothing passes everything.
  check("PRECONDITION: servers with a network were sampled", withNet.length > 0, `${withNet.length}`);
  check("PRECONDITION: a networking>=30 player exists (Linked Servers branch)", !!skilled);
  check("PRECONDITION: a networking<30 player exists", !!novice);

  const baseCtx = (userId: string) => ({
    userId,
    terminalWidth: 80,
    // A4: commands read player_progress through the repository, not `db`.
    playerProgress: getService<any>(TOKENS.PLAYER_PROGRESS_REPOSITORY),
  });
  // A memoryService that completes at once. Command modules resolve services
  // from the container (./commandModules/deps), so the stub is registered
  // there; a later registration wins over setupContainer's singleton.
  const { container } = await import("tsyringe");
  let onComplete: (() => Promise<void>) | undefined;
  container.register(TOKENS.MEMORY_SERVICE, { useValue: {
    canSpawnProcess: () => ({ allowed: true }),
    initComputerSpec: () => {},
    spawnGameProcess: (...a: any[]) => { onComplete = a[6]; return { pid: 1, duration: 1000 }; },
  } });

  const outputs: Record<string, { builder: string; background: string }> = {};
  for (const userId of users) {
    for (const ip of servers) {
      const cmd = { command: "probe", args: [ip], terminalId: "a9" };
      // What the shared builder produces for this server and player.
      const builder = await mod.buildProbeOutput(await mod.findProbeTarget(ip), baseCtx(userId));

      // The path that runs: capture what it emits.
      const emitted: any[] = [];
      onComplete = undefined;
      const ctx: any = baseCtx(userId);
      ctx.io = { to: () => ({ emit: (_e: string, p: any) => emitted.push(p) }) };
      await mod.handleProbe(cmd, ctx);
      await (onComplete as (() => Promise<void>) | undefined)?.(); // set by the spawnGameProcess stub; TS narrows it to undefined after the reset

      outputs[`${userId}|${ip}`] = { builder: String(builder ?? ""), background: String(emitted[0]?.output ?? "") };
    }
  }

  // ── whois ───────────────────────────────────────────────────────────
  const { PlayerInfoCommandsModule } = await import("../src/services/commandModules/playerInfoCommands");
  const info: any = new (PlayerInfoCommandsModule as any)();
  const joined = new Date(Date.UTC(2026, 0, 15, 12)); // noon UTC: no day-boundary drift
  const DETAILS: Record<string, any> = {
    veteran: {
      userId: "veteran", username: "veteran", level: 42, reputation: 1337, credits: 99000, joinedAt: joined,
      currentServerName: "corp-gw-01",
      skills: { hacking: 80, stealth: 55, networking: 61, cryptography: 47, socialEng: 12, forensics: 33 },
      totalHacks: 37, successfulHacks: 29, achievements: ["First Blood", "Ghost", "Root of All Evil"],
    },
    rookie: {
      userId: "rookie", username: "rookie", level: 1, reputation: 0, credits: 500, joinedAt: joined,
      currentServerName: null,
      skills: { hacking: 1, stealth: 1, networking: 1, cryptography: 1, socialEng: 1, forensics: 1 },
      totalHacks: 0, successfulHacks: 0, achievements: [],
    },
  };
  const CLEAR = { band: "clear", margin: 0, evidenceBonus: 0, minigameDifficulty: 0 };
  const presence = {
    findPlayerByUsername: (u: string) => (DETAILS[u] ? { userId: u, username: u } : null),
    getPlayerDetails: async (id: string) => DETAILS[id] ?? null,
    // MD6: the wallet gate. A9 compares the two render paths, so both get the
    // same intel; the gate's own bands are verify-md6-whois-credits' job.
    getCreditIntel: async () => CLEAR,
  };
  container.register(TOKENS.PLAYER_PRESENCE_SERVICE, { useValue: presence });
  const caller = users[0] ?? "a9-caller";
  for (const who of Object.keys(DETAILS)) {
    const cmd = { command: "whois", args: [who], terminalId: "a9" };
    const builder = info.formatWhois(DETAILS[who], CLEAR);

    const emitted: any[] = [];
    onComplete = undefined;
    const ctx: any = baseCtx(caller);
    ctx.io = { to: () => ({ emit: (_e: string, p: any) => emitted.push(p) }) };
    await info.handleWhois(cmd, ctx);
    await (onComplete as (() => Promise<void>) | undefined)?.(); // set by the spawnGameProcess stub; TS narrows it to undefined after the reset
    outputs[`whois|${who}`] = { builder: String(builder ?? ""), background: String(emitted[0]?.output ?? "") };
  }
  const whoisKeys = Object.keys(outputs).filter((k) => k.startsWith("whois|"));
  check("whois produced both profiles", whoisKeys.length === 2 && whoisKeys.every((k) => outputs[k]!.background.includes("PLAYER INFO")));
  check("PRECONDITION: the ACHIEVEMENTS branch was exercised", outputs["whois|veteran"]!.background.includes("ACHIEVEMENTS"));
  check("PRECONDITION: the zero-hacks branch was exercised", outputs["whois|rookie"]!.background.includes("0%"));

  const keys = Object.keys(outputs);
  const probeKeys = keys.filter((k) => !k.startsWith("whois|"));
  check("probes ran", probeKeys.length === servers.length * users.length && probeKeys.length > 0, `${probeKeys.length} probes`);
  check("every probe produced a report", probeKeys.every((k) => outputs[k]!.background.includes("IP Address")));
  const linked = probeKeys.filter((k) => outputs[k]!.background.includes("Linked Servers"));
  check("PRECONDITION: the Linked Servers branch was exercised", linked.length > 0, `${linked.length} probes`);
  const disagree = keys.filter((k) => outputs[k]!.builder !== outputs[k]!.background);
  check("the path that runs emits exactly the shared builder's report, for every probe and whois", disagree.length === 0,
    disagree.length ? `differs: ${disagree.slice(0, 3).join(", ")}` : `${keys.length} identical`);

  const i = process.argv.indexOf("--record");
  const j = process.argv.indexOf("--compare");
  if (i > 0) {
    writeFileSync(process.argv[i + 1]!, JSON.stringify(outputs, null, 2));
    console.log(`  recorded ${keys.length} outputs -> ${process.argv[i + 1]}`);
  } else if (j > 0) {
    const old = JSON.parse(readFileSync(process.argv[j + 1]!, "utf8")) as typeof outputs;
    const changed = keys.filter((k) => old[k]?.background !== outputs[k]!.background);
    check("OLD vs NEW: same probes", Object.keys(old).length === keys.length, `${Object.keys(old).length} vs ${keys.length}`);
    check("OLD vs NEW: every output byte-identical", changed.length === 0,
      changed.length ? `changed: ${changed.slice(0, 3).join(", ")}` : `${keys.length} identical`);
  }

  console.log(`\n=== ${pass} PASS / ${fail} FAIL ===`);
  await prisma.$disconnect();
  process.stdout.write("", () => process.exit(fail > 0 ? 1 : 0));
}

main().catch((e) => { console.error(e); process.exit(1); });
