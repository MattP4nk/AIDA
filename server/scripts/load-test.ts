/**
 * MD7 — capacity: how many concurrent players does one instance hold?
 *
 * Real players, the real path: each registers through the API, logs in over a
 * socket and plays a weighted mix of everyday commands with human think time,
 * timed by the command's acknowledgement. Players are added in STEPS and the
 * earlier ones keep playing, so each step measures the whole load at that size.
 * During every step the server's own view is sampled from /health
 * (utils/runtimeMetrics): event-loop delay, DB round trip (pool wait shows up
 * there), AI queue depth, memory, live sessions.
 *
 * NOT a verify-* harness: it takes minutes and its numbers belong to the
 * machine it ran on. It cleans up every account it registered.
 *
 * Needs the dev server started with room for many players from one host:
 *   RATE_LIMIT_MAX_REQUESTS=5000 SOCKET_MAX_PER_IP=1000 npm run dev
 * Run:
 *   npx tsx scripts/load-test.ts [--steps 10,25,50,100] [--step-seconds 90]
 *                                [--think 3000-8000] [--out /path/results.json]
 */
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
// The server has no socket.io-client dependency; scripts borrow the client's.
// @ts-ignore — untyped ESM build path
import { io as ioClient } from "../../client/node_modules/socket.io-client/build/esm/index.js";
import { deleteRegisteredUsers, trackFixtureUser } from "./lib/fixture-users";
import { runSocketCommand } from "./lib/socket-command";

const BASE = "http://localhost:3001";
const arg = (name: string, dflt: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 && process.argv[i + 1] ? process.argv[i + 1]! : dflt;
};
const STEPS = arg("steps", "10,25,50,100").split(",").map(Number).filter((n) => n > 0);
const STEP_MS = Number(arg("step-seconds", "90")) * 1000;
const [THINK_MIN, THINK_MAX] = arg("think", "3000-8000").split("-").map(Number) as [number, number];
const OUT = arg("out", `${tmpdir()}/aida-load-${Date.now()}.json`);
const COMMAND_TIMEOUT_MS = 15_000;

/** The everyday mix: weights are rough shares of what a player types. */
type Pick = (p: Player, all: Player[]) => string;
const MIX: Array<[number, string, Pick]> = [
  [18, "ls", () => "ls"],
  [4, "pwd", () => "pwd"],
  [6, "cd", () => "cd"],
  [8, "cat", (p) => `cat /home/${p.username}/welcome.txt`],
  [10, "status", () => "status"],
  [4, "skills", () => "skills"],
  [8, "scan", () => "scan"],
  [4, "servers", () => "servers"],
  [8, "missions", () => "missions"],
  [5, "inbox", () => "inbox"],
  [3, "help", () => "help"],
  [4, "ps", () => "ps"],
  [3, "wallet", () => "wallet"],
  [2, "defenses", () => "defenses"],
  [4, "whois", (_p, all) => `whois ${all[Math.floor(Math.random() * all.length)]!.username}`],
  [3, "touch", (p) => `touch lt_${p.n++}.txt`],
];
const TOTAL_WEIGHT = MIX.reduce((a, [w]) => a + w, 0);

interface Player { username: string; token: string; socket: any; n: number; alive: boolean }
interface Sample { cmd: string; ms: number; ok: boolean; timedOut: boolean; at: number; output: string }
interface Health { at: number; dbLatencyMs: number; loopP99: number; loopMax: number; aiQueue: number; aiActive: number; rssMb: number; sessions: number | null; batches: number }

const samples: Sample[] = [];
const health: Health[] = [];
const refusedSockets: string[] = [];
let running = true;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const pct = (xs: number[], p: number) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!;
};

async function register(): Promise<{ username: string; token: string }> {
  const username = `lt${randomUUID().replace(/-/g, "").slice(0, 10)}`;
  const r = await fetch(`${BASE}/api/auth/register`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username, email: `${username}@load.invalid`, password: randomUUID() + "Aa1!" }),
  });
  const body: any = await r.json();
  if (!r.ok) throw new Error(`register ${r.status}: ${JSON.stringify(body).slice(0, 160)}`);
  trackFixtureUser(body.user.id);
  return { username, token: body.token };
}

async function connect(token: string, username: string): Promise<any> {
  const s = ioClient(BASE, { auth: { token }, transports: ["websocket"], reconnection: false });
  await new Promise<void>((res, rej) => {
    const t = setTimeout(() => rej(new Error("connect timeout")), 15_000);
    s.once("connect_error", (e: Error) => { clearTimeout(t); rej(e); });
    s.once("connect", () => {
      s.emit("authenticate:request", (a: any) => {
        clearTimeout(t);
        a?.success ? res() : rej(new Error(`auth: ${JSON.stringify(a)}`));
      });
    });
  });
  // The per-IP / per-user caps disconnect AFTER the handshake.
  s.on("disconnect", (reason: string) => { if (running) refusedSockets.push(`${username}: ${reason}`); });
  return s;
}

async function play(p: Player, all: Player[]) {
  await sleep(Math.random() * THINK_MAX); // stagger the start
  while (running && p.alive) {
    let r = Math.random() * TOTAL_WEIGHT;
    const [, name, pick] = MIX.find(([w]) => (r -= w) < 0) ?? MIX[0]!;
    const line = pick(p, all);
    const [command, ...args] = line.split(" ");
    const t0 = performance.now();
    const reply = await runSocketCommand(p.socket, command!, { args, timeoutMs: COMMAND_TIMEOUT_MS });
    const ms = performance.now() - t0;
    if (!running) break;
    samples.push({
      cmd: name, ms, ok: !!reply.success, timedOut: !!reply.timedOut, at: Date.now(),
      output: Array.isArray(reply.output) ? reply.output.join(" ") : String(reply.output ?? ""),
    });
    await sleep(THINK_MIN + Math.random() * (THINK_MAX - THINK_MIN));
  }
}

async function sampleHealth() {
  while (running) {
    try {
      const h: any = await (await fetch(`${BASE}/health`)).json();
      health.push({
        at: Date.now(), dbLatencyMs: h.load?.dbLatencyMs ?? -1,
        loopP99: h.load?.eventLoop?.p99Ms ?? -1, loopMax: h.load?.eventLoop?.maxMs ?? -1,
        aiQueue: h.ai?.queueDepth ?? -1, aiActive: h.ai?.activeRequests ?? -1,
        rssMb: h.load?.memory?.rssMb ?? -1, sessions: h.load?.sessions ?? null,
        batches: h.load?.missionBatchesInFlight ?? -1,
      });
    } catch { /* a missed sample is visible as a gap in the count */ }
    await sleep(5000);
  }
}

async function main() {
  const prisma = new PrismaClient();
  const pre: any = await (await fetch(`${BASE}/health`)).json().catch(() => null);
  if (!pre?.load) {
    console.log("The dev server's /health has no `load` block — it is not running MD7's code. Aborting.");
    process.exit(1);
  }
  console.log(`\n=== MD7 load test — steps ${STEPS.join(", ")} players, ${STEP_MS / 1000}s each, think ${THINK_MIN}-${THINK_MAX}ms ===`);
  const players: Player[] = [];
  const loops: Promise<void>[] = [];
  const healthLoop = sampleHealth();
  const report: any[] = [];

  try {
    for (const target of STEPS) {
      // Grow to the step size: register (4 at a time) then connect.
      const regStart = performance.now();
      const regMs: number[] = [];
      while (players.length < target) {
        const batch = Math.min(4, target - players.length);
        const made = await Promise.all(Array.from({ length: batch }, async () => {
          const t = performance.now();
          const r = await register();
          regMs.push(performance.now() - t);
          const socket = await connect(r.token, r.username);
          return { ...r, socket, n: 0, alive: true } as Player;
        }));
        for (const p of made) { players.push(p); loops.push(play(p, players)); }
      }
      const growS = (performance.now() - regStart) / 1000;

      const from = Date.now();
      await sleep(STEP_MS);
      const to = Date.now();
      const win = samples.filter((s) => s.at >= from && s.at < to);
      const hs = health.filter((h) => h.at >= from && h.at < to);
      // The event-loop figure is the server's LAST 10s window: only a sample
      // taken 10s+ into the step describes the step and not the growth burst
      // (registration hashes passwords on the main thread).
      const steady = hs.filter((h) => h.at >= from + 10_000);
      const lat = win.filter((s) => !s.timedOut).map((s) => s.ms);
      const refusals = new Map<string, number>();
      for (const s of win) if (!s.ok && !s.timedOut) {
        const k = s.output.replace(/\s+/g, " ").slice(0, 70);
        refusals.set(k, (refusals.get(k) ?? 0) + 1);
      }
      const perCmd: Record<string, { n: number; p95: number }> = {};
      for (const [, name] of MIX) {
        const xs = win.filter((s) => s.cmd === name && !s.timedOut).map((s) => s.ms);
        if (xs.length) perCmd[name] = { n: xs.length, p95: Math.round(pct(xs, 95)) };
      }
      const row = {
        players: players.length,
        growSeconds: Math.round(growS),
        registerP95Ms: Math.round(pct(regMs, 95)),
        commands: win.length,
        perSecond: Math.round((win.length / ((to - from) / 1000)) * 10) / 10,
        p50Ms: Math.round(pct(lat, 50)), p95Ms: Math.round(pct(lat, 95)), p99Ms: Math.round(pct(lat, 99)),
        maxMs: Math.round(Math.max(0, ...lat)),
        timeouts: win.filter((s) => s.timedOut).length,
        refused: win.filter((s) => !s.ok && !s.timedOut).length,
        topRefusals: [...refusals].sort((a, b) => b[1] - a[1]).slice(0, 4),
        loopP99MedianMs: pct(steady.map((h) => h.loopP99), 50),
        loopP99MaxMs: Math.max(0, ...steady.map((h) => h.loopP99)),
        loopMaxMs: Math.max(0, ...steady.map((h) => h.loopMax)),
        missionBatchesMax: Math.max(0, ...hs.map((h) => h.batches)),
        dbLatencyP95Ms: pct(hs.map((h) => h.dbLatencyMs), 95),
        dbLatencyMaxMs: Math.max(0, ...hs.map((h) => h.dbLatencyMs)),
        aiQueueMax: Math.max(0, ...hs.map((h) => h.aiQueue)),
        aiActiveMax: Math.max(0, ...hs.map((h) => h.aiActive)),
        rssMaxMb: Math.max(0, ...hs.map((h) => h.rssMb)),
        sessions: hs.at(-1)?.sessions ?? null,
        healthSamples: hs.length,
        socketsDropped: refusedSockets.length,
        perCommandP95: perCmd,
      };
      report.push(row);
      console.log(`\n--- ${row.players} players (grew in ${row.growSeconds}s, register p95 ${row.registerP95Ms}ms) ---`);
      console.log(`  commands ${row.commands} (${row.perSecond}/s)  latency p50 ${row.p50Ms} / p95 ${row.p95Ms} / p99 ${row.p99Ms} / max ${row.maxMs} ms`);
      console.log(`  timeouts ${row.timeouts}  refused-by-game ${row.refused}  sockets dropped ${row.socketsDropped}`);
      console.log(`  server: event loop p99 median ${row.loopP99MedianMs}ms, worst ${row.loopP99MaxMs}ms (max ${row.loopMaxMs})  db p95 ${row.dbLatencyP95Ms}ms (max ${row.dbLatencyMaxMs})  AI queue ≤ ${row.aiQueueMax} (active ≤ ${row.aiActiveMax})  rss ≤ ${row.rssMaxMb}MB  sessions ${row.sessions}  mission batches ≤ ${row.missionBatchesMax}`);
      const slow = Object.entries(perCmd).sort((a, b) => b[1].p95 - a[1].p95).slice(0, 4);
      console.log(`  slowest p95: ${slow.map(([c, v]) => `${c} ${v.p95}ms`).join(", ")}`);
      if (row.topRefusals.length) console.log(`  refusals: ${row.topRefusals.map(([m, n]: [string, number]) => `${n}× "${m}"`).join(" | ")}`);
    }
  } finally {
    running = false;
    for (const p of players) { p.alive = false; try { p.socket.close(); } catch { /* closing anyway */ } }
    await Promise.race([Promise.all(loops), sleep(COMMAND_TIMEOUT_MS + 1000)]);
    await healthLoop.catch(() => {});
    // The players' background work (mission batches, their AI jobs) outlives
    // the sockets. Deleting a player under a running batch fails every insert
    // it has left; wait for the backlog to drain first — how long it takes is
    // itself a capacity number.
    const drainStart = Date.now();
    let drain: { batches: number; aiQueue: number } = { batches: -1, aiQueue: -1 };
    while (Date.now() - drainStart < 600_000) {
      const h: any = await (await fetch(`${BASE}/health`)).json().catch(() => null);
      drain = { batches: h?.load?.missionBatchesInFlight ?? -1, aiQueue: h?.ai?.queueDepth ?? -1 };
      if (drain.batches === 0) break;
      await sleep(5000);
    }
    const drainSeconds = Math.round((Date.now() - drainStart) / 1000);
    console.log(drain.batches === 0
      ? `\nbacklog: mission batches drained ${drainSeconds}s after the players stopped (AI queue then ${drain.aiQueue})`
      : `\n[FAIL] backlog: ${drain.batches} mission batches still running after ${drainSeconds}s — cleaning up anyway`);
    if (drain.batches !== 0) process.exitCode = 1;
    writeFileSync(OUT, JSON.stringify({ steps: STEPS, stepSeconds: STEP_MS / 1000, think: [THINK_MIN, THINK_MAX], report, drainSeconds, refusedSockets, health }, null, 2));
    console.log(`\nresults: ${OUT}`);
    await deleteRegisteredUsers(prisma).catch((e: unknown) => {
      console.log(`[FAIL] cleanup — ${(e as Error).message}`);
      process.exitCode = 1;
    });
    await prisma.$disconnect();
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
