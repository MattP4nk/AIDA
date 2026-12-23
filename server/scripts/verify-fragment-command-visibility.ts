/**
 * MD6 follow-up (maintainer, 2026-12-22) — fragment commands stay hidden in the
 * client "until the player actually has said information about them".
 *
 * The client half (static list, reactive merge, store) is CL-3 in
 * verify-client-command-list. This is the server half: the client can only
 * hide what the server tells it about.
 *
 *   FV-1  learning where a fragment is IS the intel: a claim that finds it held
 *         by someone else writes ONE `aida` IntelligenceReport (not one per
 *         read), opens hasFragmentAccess, and announces `commands:unlocked` to
 *         the player's room. Before: nothing in src/ wrote an IntelligenceReport,
 *         so this half of hasFragmentAccess could never be true in play.
 *   FV-2  gaining a fragment announces it too (claim; the transfer/steal path
 *         shares changeFragmentOwnership)
 *   FV-3  nothing to learn, nothing unlocked: a destroyed fragment records no
 *         intel and announces nothing
 *   FV-4  the auth ack carries fragmentAccess — false for a fresh player, true
 *         once they hold AIDA intel (live, over the dev server's socket)
 *
 * FV-1..3 run in-process on private fixtures (users, fragments with a unique
 * `harness-` keyType), deleted by id in `finally`. FV-4 needs the dev server.
 * Run: npx tsx scripts/verify-fragment-command-visibility.ts
 */
import "reflect-metadata";
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { deleteFixtureUsers } from "./lib/delete-fixture-user";
import { freeIp } from "./lib/free-ip";
import { deleteRegisteredUsers, trackFixtureUser } from "./lib/fixture-users";
// @ts-ignore — the client's copy of socket.io-client (the server has none)
import { io as ioClient } from "../../client/node_modules/socket.io-client/build/esm/index.js";

const prisma = new PrismaClient();
const BASE = "http://localhost:3001";
let pass = 0, fail = 0;
function check(n: string, ok: boolean, d = "") {
  if (ok) { pass++; console.log(`  [PASS] ${n}${d ? ` — ${d}` : ""}`); }
  else { fail++; console.log(`  [FAIL] ${n}${d ? ` — ${d}` : ""}`); }
}

/** Log in over the socket and return the auth ack. */
async function authAck(token: string): Promise<any> {
  const s = ioClient(BASE, { auth: { token }, transports: ["websocket"], reconnection: false });
  try {
    await new Promise<void>((res, rej) => { s.once("connect", () => res()); s.once("connect_error", rej); });
    return await new Promise((res) => s.emit("authenticate:request", res));
  } finally {
    s.close();
  }
}

async function main() {
  console.log("\n=== Fragment commands: the server tells the client when they exist ===");
  const { setupContainer, getService } = await import("../src/di/container");
  const TOKENS = await import("../src/di/tokens");
  const { Server: SocketIOServer } = await import("socket.io");
  const loggerMod: any = await import("../src/logger");
  setupContainer(new SocketIOServer() as any, prisma as any, (loggerMod.default ?? loggerMod) as any);
  const kf = getService<any>(TOKENS.KEY_FRAGMENT_SERVICE);
  const emits: Array<{ room: string; event: string; payload: any }> = [];
  kf.io = { to: (room: string) => ({ emit: (event: string, payload: any) => emits.push({ room, event, payload }) }) };
  const unlocks = (userId: string) =>
    emits.filter((e) => e.room === `user:${userId}` && e.event === "commands:unlocked" && e.payload?.group === "fragment").length;
  const aidaReports = (userId: string) => prisma.intelligenceReport.count({ where: { userId, category: "aida" } });

  const tag = `fv${Date.now().toString(36)}`;
  const userIds: string[] = [];
  const fragIds: string[] = [];
  try {
    const mk = async (t: string) => {
      const u = await prisma.user.create({
        data: { username: `${tag}${t}`, email: `${tag}${t}@fv.test`, password: "x", homeIp: await freeIp(prisma), progress: { create: {} } },
      });
      userIds.push(u.id);
      return u;
    };
    const holder = await mk("h"), learner = await mk("l"), claimer = await mk("c"), bystander = await mk("b");
    const mkFrag = async (n: number, data: Record<string, unknown>) => {
      const f = await prisma.keyFragment.create({
        data: { keyType: `harness-${tag}`, fragmentNum: n, name: `Fixture ${n}`, description: "fixture", hint: "fixture", sourceType: "server", sourceId: `fv-${tag}`, ...data },
      });
      fragIds.push(f.id);
      return f;
    };
    const held = await mkFrag(1, { heldByUserId: holder.id, heldSince: new Date() });
    const free = await mkFrag(2, {});
    const dead = await mkFrag(3, { status: "bricked", brickedAt: new Date() });

    console.log("\nFV-1 — learning where a fragment is");
    check("PRECONDITION: a fresh player has no fragment access", (await kf.hasFragmentAccess(learner.id)) === false);
    const r1 = await kf.claimFragment(learner.id, held.id, "server_file_read");
    check("the claim reports the holder", !r1.claimed && r1.currentHolder === holder.username, JSON.stringify(r1));
    check("one aida intel report is written", (await aidaReports(learner.id)) === 1);
    const rep = await prisma.intelligenceReport.findFirst({ where: { userId: learner.id, category: "aida" } });
    check("  naming the fragment and its holder", !!rep && rep.title.includes(held.name) && rep.content.includes(holder.username), rep?.content ?? "");
    check("the player now has fragment access", (await kf.hasFragmentAccess(learner.id)) === true);
    check("and their clients are told", unlocks(learner.id) === 1, `${unlocks(learner.id)} announcements`);
    await kf.claimFragment(learner.id, held.id, "server_file_read");
    check("reading it again does not pile up reports", (await aidaReports(learner.id)) === 1);
    check("the holder's own room is not told anything", unlocks(holder.id) === 0);

    console.log("\nFV-2 — gaining a fragment");
    const r2 = await kf.claimFragment(claimer.id, free.id, "server_file_read");
    check("an unheld fragment is claimed", r2.claimed === true, JSON.stringify({ claimed: r2.claimed }));
    check("the claimer's clients are told", unlocks(claimer.id) >= 1, `${unlocks(claimer.id)} announcements`);
    check("and the claimer has access (discovery row)", (await kf.hasFragmentAccess(claimer.id)) === true);

    console.log("\nFV-3 — nothing to learn");
    const r3 = await kf.claimFragment(bystander.id, dead.id, "server_file_read");
    check("a destroyed fragment is not claimed", !r3.claimed, JSON.stringify(r3));
    check("records no intel and announces nothing",
      (await aidaReports(bystander.id)) === 0 && unlocks(bystander.id) === 0 && (await kf.hasFragmentAccess(bystander.id)) === false);
  } finally {
    await prisma.keyFragmentDiscovery.deleteMany({ where: { fragmentId: { in: fragIds } } })
      .catch((e) => { fail++; console.log(`  [FAIL] cleanup — discoveries: ${e}`); });
    await prisma.keyFragment.deleteMany({ where: { id: { in: fragIds } } })
      .catch((e) => { fail++; console.log(`  [FAIL] cleanup — fragments: ${e}`); });
    await deleteFixtureUsers(prisma, userIds)
      .catch((e) => { fail++; console.log(`  [FAIL] cleanup — users: ${e}`); });
  }

  console.log("\nFV-4 — the auth ack (dev server)");
  try {
    const name = `fva${Date.now().toString(36)}`;
    const r = await fetch(`${BASE}/api/auth/register`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: name, email: `${name}@fixture.invalid`, password: randomUUID() + "Aa1!" }),
    });
    const body: any = await r.json();
    if (!r.ok) throw new Error(`register ${r.status}: ${JSON.stringify(body).slice(0, 160)}`);
    trackFixtureUser(body.user.id);
    const a1 = await authAck(body.token);
    check("a fresh player's ack says the fragment commands are hidden", a1?.success === true && a1.fragmentAccess === false, JSON.stringify(a1));
    await prisma.intelligenceReport.create({
      data: { userId: body.user.id, category: "aida", title: "fixture", content: "fixture", source: "harness", importance: 1 },
    });
    const a2 = await authAck(body.token);
    check("with AIDA intel, the ack opens them", a2?.success === true && a2.fragmentAccess === true, JSON.stringify(a2));
  } catch (e) {
    fail++;
    console.log(`  [FAIL] FV-4 could not run — ${(e as Error).message}`);
  } finally {
    await deleteRegisteredUsers(prisma).catch((e: unknown) => { fail++; console.log(`  [FAIL] cleanup — fixture users: ${(e as Error).message}`); });
  }

  console.log(`\n=== ${pass} PASS / ${fail} FAIL ===`);
  await prisma.$disconnect();
  process.stdout.write("", () => process.exit(fail > 0 ? 1 : 0));
}

main().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });
