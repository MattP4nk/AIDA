/**
 * An ended connection challenge lingers SESSION_LINGER_MS for result
 * reporting, then is removed — and only IT (found in the browser, 2026-12-24).
 *
 * The removal was `activeSessions.delete(userId)`, by user. A challenge
 * started inside that window — the next hop's `connect` right after a
 * handshake, or `connect` re-run mid-challenge (initiateChallenge aborts the
 * old one) — was deleted under the player, and `handshake.ack` answered "No
 * active connection challenge" while the panel still counted down.
 *
 *   L1  complete a handshake, start the next one at once: the new one survives
 *   L2  re-run connect mid-challenge (abort + new): the new one survives
 *   L3  an ended challenge with nothing after it IS removed (no leak)
 *
 * In-process, the real service with a silent logger; no DB, no dev server.
 * Run: npx tsx scripts/verify-connection-challenge-linger.ts   (~11 s)
 */
import "reflect-metadata";
import { ConnectionChallengeService, SESSION_LINGER_MS } from "../src/services/connectionChallengeService";

let pass = 0, fail = 0;
function check(n: string, ok: boolean, d = "") {
  if (ok) { pass++; console.log(`  [PASS] ${n}${d ? ` — ${d}` : ""}`); }
  else { fail++; console.log(`  [FAIL] ${n}${d ? ` — ${d}` : ""}`); }
}
const silent: any = { info() {}, debug() {}, warn() {}, error() {} };
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const server = (id: string, ip: string) => ({ id, name: id, ipAddress: ip, securityLevel: 3, factionId: null, isPlayerHome: false, ownerId: null });

async function main() {
  console.log("\n=== Connection challenges: an ended one lingers, then only it is removed ===");
  const svc = new ConnectionChallengeService(silent);
  // The first challenge mails a briefing through the DI container; these users count as briefed.
  for (const u of ["u1", "u2", "u3"]) (svc as any).briefedPlayers.add(u);

  // L1
  const a = svc.initiateChallenge("u1", server("ix", "10.0.0.1"), null, 0, true);
  const done = svc.submitAnswer("u1", a.challenge.solution);
  check("PRECONDITION: the first handshake is solved", done.correct && done.session.status === "completed");
  const b = svc.initiateChallenge("u1", server("gw", "10.10.10.1"), null, 0, true);
  // L2
  svc.initiateChallenge("u2", server("ix", "10.0.0.1"), null, 0, true);
  const c = svc.initiateChallenge("u2", server("ix", "10.0.0.1"), null, 0, true);
  // L3
  const d = svc.initiateChallenge("u3", server("ix", "10.0.0.1"), null, 0, true);
  svc.submitAnswer("u3", d.challenge.solution);
  check("PRECONDITION: an ended challenge is still readable during the linger", svc.getActiveSession("u3")?.status === "completed");

  await sleep(SESSION_LINGER_MS + 500);
  const l1 = svc.getActiveSession("u1");
  check("L1: a challenge started right after a solved one survives the old one's linger", l1 === b.session && l1?.status === "active", `${l1?.targetIp ?? "gone"} ${l1?.status ?? ""}`);
  const l2 = svc.getActiveSession("u2");
  check("L2: re-running connect mid-challenge: the new challenge survives the aborted one's linger", l2 === c.session && l2?.status === "active", `${l2?.status ?? "gone"}`);
  check("L3: an ended challenge with nothing after it is removed after the linger", svc.getActiveSession("u3") === undefined);
  for (const u of ["u1", "u2"]) svc.abortSession(u);
  await sleep(SESSION_LINGER_MS + 200);
  check("…and so are the L1/L2 ones once they end", svc.getActiveSession("u1") === undefined && svc.getActiveSession("u2") === undefined);

  console.log(`\n=== ${pass} PASS / ${fail} FAIL ===`);
}
main()
  .catch((err) => { console.error(err); fail++; console.log(`\n=== ${pass} PASS / ${fail} FAIL ===`); })
  .finally(() => process.exit(fail > 0 ? 1 : 0));
