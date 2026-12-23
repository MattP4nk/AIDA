/**
 * MD7 (2026-12-22) — one mission batch per player at a time.
 *
 * The capacity load test found `missions` starting a new background batch on
 * every call while the first was still running: the offers list only changes
 * when a batch ends, so "no open offers" stayed true for its whole run. Four
 * calls a few seconds apart made 16 missions where 5 were meant, and every
 * mission is a job on the shared AI lane.
 *
 *   MG-1  two concurrent calls for one player run ONE batch and share its result
 *   MG-2  the backlog is visible (generationsInFlight) and empties when done
 *   MG-3  a finished batch does not block the next one
 *   MG-4  a failed batch releases the player too
 *   MG-5  different players do not wait on each other
 *   MG-6  a batch whose player is deleted mid-run stops, instead of failing
 *         every remaining insert on the creator FK (86 errors in the load test)
 *
 * In-process, on a private fixture player deleted by id in `finally`.
 * `createMission` (the per-mission provisioning + insert) is replaced by a
 * counting stub that writes nothing, so the batch's shape is measured without
 * touching the AI lane or the mission tables.
 * Run: npx tsx scripts/verify-mission-generation-coalesce.ts
 */
import "reflect-metadata";
import { PrismaClient } from "@prisma/client";
import { deleteFixtureUsers } from "./lib/delete-fixture-user";
import { freeIp } from "./lib/free-ip";

const prisma = new PrismaClient();
let pass = 0, fail = 0;
function check(n: string, ok: boolean, d = "") {
  if (ok) { pass++; console.log(`  [PASS] ${n}${d ? ` — ${d}` : ""}`); }
  else { fail++; console.log(`  [FAIL] ${n}${d ? ` — ${d}` : ""}`); }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  console.log("\n=== Mission generation: one batch per player at a time ===");
  const { setupContainer, getService } = await import("../src/di/container");
  const TOKENS = await import("../src/di/tokens");
  const { Server: SocketIOServer } = await import("socket.io");
  const loggerMod: any = await import("../src/logger");
  setupContainer(new SocketIOServer() as any, prisma as any, (loggerMod.default ?? loggerMod) as any);
  const gen = getService<any>(TOKENS.MISSION_GENERATOR_SERVICE);
  gen.stopMidnightScheduler?.();
  // GEN3: a batch's first slot asks the Game Master to design a mission —
  // a live model call. This harness measures the batch's SHAPE (its doc says
  // so), so the design step declines here; it has its own harness
  // (verify-gen3c-never-only-source).
  gen.designWithAI = async () => null;

  const calls: string[] = [];
  let onCall: ((userId: string) => Promise<void>) | null = null;
  gen.createMission = async (_mission: unknown, userId: string) => {
    calls.push(userId);
    if (onCall) await onCall(userId);
    await sleep(40);
    return null; // nothing created, nothing written
  };
  const callsFor = (id: string) => calls.filter((c) => c === id).length;

  const tag = `mg${Date.now().toString(36)}`;
  const userIds: string[] = [];
  try {
    const mk = async (t: string) => {
      const u = await prisma.user.create({
        data: { username: `${tag}${t}`, email: `${tag}${t}@mg.test`, password: "x", homeIp: await freeIp(prisma), progress: { create: {} } },
      });
      userIds.push(u.id);
      return u;
    };
    const a = await mk("a"), b = await mk("b");

    console.log("\nMG-1/2 — two calls while a batch runs");
    const p1 = gen.generateMissionsForPlayer(a.id, 5);
    const p2 = gen.generateMissionsForPlayer(a.id, 5);
    check("the second call joins the first (same promise)", p1 === p2);
    check("the backlog shows one batch", gen.generationsInFlight === 1, String(gen.generationsInFlight));
    const [r1, r2] = await Promise.all([p1, p2]);
    check("ONE batch ran: 5 missions attempted, not 10", callsFor(a.id) === 5, `${callsFor(a.id)} attempts`);
    check("both callers got the same result", r1 === r2);
    check("the backlog is empty afterwards", gen.generationsInFlight === 0, String(gen.generationsInFlight));

    console.log("\nMG-3 — the next batch after one finishes");
    await gen.generateMissionsForPlayer(a.id, 5);
    check("a new call after completion runs a new batch", callsFor(a.id) === 10, `${callsFor(a.id)} attempts`);

    console.log("\nMG-4 — a failed batch");
    const ghost = `ghost-${tag}`;
    await Promise.resolve(gen.generateMissionsForPlayer(ghost, 5)).catch(() => undefined);
    check("PRECONDITION: the batch failed before creating anything", callsFor(ghost) === 0);
    check("and still released the player", gen.generationsInFlight === 0, String(gen.generationsInFlight));

    console.log("\nMG-5 — two players");
    const pa = gen.generateMissionsForPlayer(a.id, 5);
    const pb = gen.generateMissionsForPlayer(b.id, 5);
    check("each player gets their own batch", pa !== pb && gen.generationsInFlight === 2, String(gen.generationsInFlight));
    await Promise.all([pa, pb]);
    check("both ran in full", callsFor(a.id) === 15 && callsFor(b.id) === 5, `${callsFor(a.id)} / ${callsFor(b.id)}`);

    console.log("\nMG-6 — the player is deleted mid-batch");
    const c = await mk("c");
    onCall = async (id) => {
      if (id !== c.id) return;
      onCall = null;
      await deleteFixtureUsers(prisma, [c.id]);
    };
    await gen.generateMissionsForPlayer(c.id, 5);
    check("the batch stops at the deletion", callsFor(c.id) === 1, `${callsFor(c.id)} inserts attempted`);
    check("PRECONDITION: the player really is gone", (await prisma.user.count({ where: { id: c.id } })) === 0);
  } finally {
    await deleteFixtureUsers(prisma, userIds)
      .catch((e) => { fail++; console.log(`  [FAIL] cleanup — users: ${e}`); });
  }

  console.log(`\n=== ${pass} PASS / ${fail} FAIL ===`);
  await prisma.$disconnect();
  process.stdout.write("", () => process.exit(fail > 0 ? 1 : 0));
}

main().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });
