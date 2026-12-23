/**
 * MD3 (maintainer decision, 2026-12-22) — one victim alert per detected hack.
 *
 *   "the critical security alert survives; the attacker is named only when
 *    the evidence is high."
 *
 * Before: a detected hack reached the victim up to THREE times — index.ts's
 * transient `hack:attempted` toast (naming the attacker at ANY evidence), then
 * `hack:successful` / `hack:blocked`, plus the countermeasure ladder's
 * persisted "Security Alert" (evidence > 30 only, so a low-evidence detection
 * had only the transient toast, gone on reload).
 *
 *   V-1  each detected hack persists EXACTLY ONE alert for the victim, in every
 *        band (20 / 60 / 61 / 70 / 95), breached and blocked
 *   V-2  the attacker is named above HIGH_EVIDENCE_THRESHOLD (60) and only there
 *        — boundary 60 anonymous, 61 named
 *   V-3  it says what the defences really did, and breached vs blocked
 *   V-4  no alert for an NPC owner (nothing reads it) or a self-hack
 *   V-5  the old channels are gone: no bridge emits, no client listeners, no
 *        per-band notifyServerOwner; both hack paths pass the real outcome
 *
 * Drives hackCountermeasureService in-process on private fixtures (two players,
 * an NPC, two servers), deleted by id in `finally`. No dev server needed.
 * Run: npx tsx scripts/verify-md3-victim-alert.ts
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

async function main() {
  console.log("\n=== MD3 — one victim alert per detected hack ===");
  const { setupContainer, getService } = await import("../src/di/container");
  const TOKENS = await import("../src/di/tokens");
  const { Server: SocketIOServer } = await import("socket.io");
  const loggerMod: any = await import("../src/logger");
  setupContainer(new SocketIOServer() as any, prisma as any, (loggerMod.default ?? loggerMod) as any);
  const { HIGH_EVIDENCE_THRESHOLD } = await import("../src/config/gameBalance");
  const cm = getService<any>(TOKENS.HACK_SERVICE).countermeasures;

  const stamp = String(process.hrtime.bigint()).slice(-7);
  const n = Number(stamp) % 250;
  const userIds: string[] = [];
  const serverIds: string[] = [];
  try {
    const mk = async (tag: string, role?: string) => {
      const u = await prisma.user.create({
        data: { username: `md3${tag}${stamp}`, email: `md3${tag}${stamp}@md3.test`, password: "x", homeIp: `10.79.${tag.charCodeAt(0) % 200}.${n}`, ...(role ? { role } : {}) },
      });
      userIds.push(u.id);
      return u;
    };
    const victim = await mk("v");
    const attacker = await mk("a");
    const npc = await mk("n", "npc");
    const mkServer = async (tag: string, ownerId: string) => {
      const s = await prisma.gameServer.create({
        data: { name: `MD3 ${tag} ${stamp}`, ipAddress: await freeIp(prisma), type: "corporate", ownerId, securityLevel: 5, firewallLevel: 5 },
      });
      serverIds.push(s.id);
      return s;
    };
    const vServer = await mkServer("victim", victim.id);
    const nServer = await mkServer("npcbox", npc.id);

    check("PRECONDITION: the named threshold is the high band's floor", HIGH_EVIDENCE_THRESHOLD === 60, String(HIGH_EVIDENCE_THRESHOLD));

    /** Run one detected hack; return the victim's NEW security alerts. */
    const hack = async (serverId: string, evidence: number, ownerId: string, attackerId: string, outcome: "breached" | "blocked") => {
      const since = new Date(Date.now() - 1);
      const measures: string[] = await cm.triggerCounterMeasures(serverId, evidence, ownerId, attackerId, outcome);
      const rows = await prisma.notification.findMany({
        where: { userId: ownerId, type: "security_alert", createdAt: { gte: since } },
        select: { title: true, message: true, priority: true },
      });
      return { measures, rows };
    };

    console.log("\nV-1/V-2/V-3 — one alert, named only on high evidence");
    const cases: Array<{ ev: number; outcome: "breached" | "blocked"; named: boolean; title: string; says?: RegExp }> = [
      { ev: 20, outcome: "blocked", named: false, title: "Intrusion Blocked" },
      { ev: 60, outcome: "blocked", named: false, title: "Intrusion Blocked", says: /Firewall raised/ },
      { ev: 61, outcome: "blocked", named: true, title: "Intrusion Blocked", says: /Firewall strengthened/ },
      { ev: 70, outcome: "breached", named: true, title: "Security Breach", says: /broke into/ },
      { ev: 95, outcome: "breached", named: true, title: "Security Breach", says: /locked down/ },
    ];
    for (const c of cases) {
      const { measures, rows } = await hack(vServer.id, c.ev, victim.id, attacker.id, c.outcome);
      const r = rows[0];
      check(`evidence ${c.ev} ${c.outcome}: exactly one alert`, rows.length === 1, `${rows.length} rows; measures ${measures.join(",")}`);
      if (!r) continue;
      const hasName = r.message.includes(attacker.username);
      check(`  ${c.named ? "names" : "does NOT name"} the attacker`, hasName === c.named, r.message);
      if (!c.named) check("  and says the intruder is unidentified", /Not enough evidence to identify/.test(r.message));
      check(`  titled "${c.title}"`, r.title === c.title, r.title);
      if (c.says) check(`  says what was done (${c.says.source})`, c.says.test(r.message), r.message);
      if (c.outcome === "breached") check("  a breach is critical", r.priority === "critical", r.priority);
    }

    console.log("\nV-4 — nobody to tell");
    const npcRun = await hack(nServer.id, 40, npc.id, attacker.id, "breached");
    check("an NPC-owned server stores no alert (nothing reads an NPC's notifications)", npcRun.rows.length === 0, `${npcRun.rows.length} rows`);
    const selfRun = await hack(vServer.id, 70, victim.id, victim.id, "breached");
    check("a self-hack alerts nobody", selfRun.rows.length === 0, `${selfRun.rows.length} rows`);

    console.log("\nV-5 — the old channels are gone");
    const index = read("server/src/index.ts");
    check("index.ts no longer emits hack:attempted / successful / blocked",
      !/emit\("hack:(attempted|successful|blocked)"/.test(index));
    const sock = read("client/src/services/socket.ts");
    check("the client no longer listens for them", !/this\.on\("hack:(attempted|successful|blocked)"/.test(sock));
    const cms = read("server/src/services/hackCountermeasureService.ts");
    check("no per-band notifyServerOwner remains; alertVictim is called once",
      !/notifyServerOwner/.test(cms) && (cms.match(/this\.alertVictim\(/g) ?? []).length === 1);
    const hs = read("server/src/services/hackService.ts");
    check("both hack paths pass the real outcome",
      /success \? "breached" : "blocked"/.test(hs) && /overallSuccess \? "breached" : "blocked"/.test(hs));
  } finally {
    // Fixture-only, by id.
    await prisma.activeTrace.deleteMany({ where: { targetId: { in: userIds } } })
      .catch((e) => { fail++; console.log(`  [FAIL] cleanup — traces: ${e}`); });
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
