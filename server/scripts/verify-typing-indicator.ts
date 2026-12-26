/**
 * The chat typing indicator carries only the typist's id (code review 2026-12-26).
 *
 * `typing:start` sent the typist's real username beside their id. Nothing on
 * the client read it — ChatDialog asks only `typingUsers.has(contact.id)`,
 * inside a chat that already names the contact — so it was identity data
 * delivered for no purpose. It is gone; the client store is a Set of ids.
 *
 *   TI-1  B, the recipient, gets `typing:start` with exactly `{ userId: A }`
 *   TI-2  and `typing:stop` with exactly `{ userId: A }`
 *   TI-3  a socket that closes mid-typing sends the stop itself (review 15)
 *   TI-4  …but not while another tab of the same user still shows it (review 16)
 *
 * Needs the dev server. Fixture accounts are registered and deleted.
 * Run: npx tsx scripts/verify-typing-indicator.ts
 */
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { io as ioClient } from "../../client/node_modules/socket.io-client/build/esm/index.js";
import { deleteRegisteredUsers, trackFixtureUser } from "./lib/fixture-users";

const prisma = new PrismaClient();
const BASE = "http://localhost:3001";
let pass = 0, fail = 0;
function check(n: string, ok: boolean, d = "") {
  if (ok) pass++; else fail++;
  console.log(`  [${ok ? "PASS" : "FAIL"}] ${n}${d ? ` — ${d}` : ""}`);
}

async function register(name: string): Promise<{ id: string; token: string }> {
  const r = await fetch(`${BASE}/api/auth/register`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: name, email: `${name}@fixture.invalid`, password: randomUUID() + "Aa1!" }),
  });
  const j: any = await r.json();
  if (!r.ok || !j?.user?.id) throw new Error(`register ${name}: ${r.status}`);
  trackFixtureUser(j.user.id);
  return { id: j.user.id, token: j.token };
}

async function connect(token: string) {
  const s = ioClient(BASE, { auth: { token }, transports: ["websocket"], reconnection: false });
  await new Promise<void>((res, rej) => { s.once("connect", () => s.emit("authenticate:request", () => res())); s.once("connect_error", rej); });
  return s;
}

const next = (s: ReturnType<typeof ioClient>, ev: string) =>
  new Promise<unknown>((res) => { const t = setTimeout(() => res(null), 3000); s.once(ev, (d: unknown) => { clearTimeout(t); res(d); }); });

async function main() {
  console.log("TI — typing indicators");
  const tag = `ti${Date.now().toString(36)}`;
  const sockets: Array<ReturnType<typeof ioClient>> = [];
  try {
    const a = await register(`${tag}a`);
    const b = await register(`${tag}b`);
    const sa = await connect(a.token); sockets.push(sa);
    const sb = await connect(b.token); sockets.push(sb);

    const started = next(sb, "typing:start");
    sa.emit("typing:start", { recipientId: b.id });
    const s1 = await started;
    check("TI-1 B gets typing:start with exactly { userId: A } (it carried A's username too)",
      JSON.stringify(s1) === JSON.stringify({ userId: a.id }), JSON.stringify(s1));

    const stopped = next(sb, "typing:stop");
    sa.emit("typing:stop", { recipientId: b.id });
    const s2 = await stopped;
    check("TI-2 and typing:stop with exactly { userId: A }", JSON.stringify(s2) === JSON.stringify({ userId: a.id }), JSON.stringify(s2));

    // TI-3 (review 15): closing the tab mid-typing left B's indicator on —
    // the disconnect handler sent nothing, and the client keeps no timeout.
    const sa2 = await connect(a.token); sockets.push(sa2);
    const shown = next(sb, "typing:start");
    sa2.emit("typing:start", { recipientId: b.id });
    const s3 = await shown;
    const cleared = next(sb, "typing:stop");
    sa2.close();
    const s4 = await cleared;
    check("TI-3 A starts typing then closes the tab: B gets typing:stop", !!s3 && JSON.stringify(s4) === JSON.stringify({ userId: a.id }), JSON.stringify([s3, s4]));

    // TI-4 (review 16): closing ONE tab cleared the indicator while another
    // tab of the same user was still typing.
    // Both tabs show typing to B (the first one never sent its stop), then
    // the first closes while the second is still typing.
    const idle = await connect(a.token); sockets.push(idle);
    const typer = await connect(a.token); sockets.push(typer);
    const first = next(sb, "typing:start");
    idle.emit("typing:start", { recipientId: b.id });
    await first;
    const on = next(sb, "typing:start");
    typer.emit("typing:start", { recipientId: b.id });
    const s5 = await on;
    const early = new Promise<unknown>((res) => { const t = setTimeout(() => res(null), 1200); sb.once("typing:stop", (d: unknown) => { clearTimeout(t); res(d); }); });
    idle.close();
    const s6 = await early;
    check("TI-4 A types in one tab and closes ANOTHER that also showed it: B gets no typing:stop", !!s5 && s6 === null, JSON.stringify([s5, s6]));
    const off = next(sb, "typing:stop");
    typer.close();
    const s7 = await off;
    check("…and closing the typing tab still clears it", JSON.stringify(s7) === JSON.stringify({ userId: a.id }), JSON.stringify(s7));
  } finally {
    for (const s of sockets) s.close();
    await deleteRegisteredUsers(prisma).catch((e) => { fail++; console.log(`  [FAIL] cleanup — ${e}`); });
    await prisma.$disconnect();
  }
  console.log(`\n=== ${pass} PASS / ${fail} FAIL ===`);
  process.stdout.write("", () => process.exit(fail > 0 ? 1 : 0));
}

main().catch((e) => { console.error("HARNESS ERROR:", e); process.exit(1); });
