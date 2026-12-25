/**
 * Every command works over the socket (2026-12-22).
 *
 * Commands moved from REST (POST /api/command/execute, deleted) onto the
 * socket event `command:execute`, answered through its acknowledgement. This
 * runs EVERY registered command — the list is read from the same registry the
 * CommandProcessor builds its map from, so a new command is covered the moment
 * it is registered — through a real socket, as a fresh player would.
 *
 *   SC-1  every command — and, unlocked, the fragment commands that hide
 *         until the player discovers AIDA — gets exactly one reply, in the reply shape
 *         (success, output: string[], exitCode, timestamp), reaches its own
 *         module (not "Command not found"), does not crash the processor
 *         ("Command execution failed"), and prints nothing broken
 *         (`[object Object]`, `undefined`, `NaN`)
 *   SC-2  the fields the REST route dropped arrive: `suggestedCommand` and
 *         `soundEvent` (the first-visit connect challenge sets both)
 *   SC-3  refusals come back through the same ack: bad characters, a bad
 *         server id, an over-budget burst — every command answered once
 *   SC-4  the REST route is gone
 *   SC-5  the audit log row carries the caller's IP (it held the server id)
 *
 * Commands run with no arguments: the transport is what is under test, and
 * a command's usage text is still its module answering. A reply that blames
 * the HARNESS's state ("No active session", "Must be connected") is retried
 * once after `connect home`, then counted as a failure.
 *
 * Needs the dev server. Run: npx tsx scripts/verify-socket-commands.ts
 */
import "reflect-metadata";
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
// The server has no socket.io-client dependency; harnesses borrow the client's.
import { io as ioClient } from "../../client/node_modules/socket.io-client/build/esm/index.js";
import { deleteRegisteredUsers } from "./lib/fixture-users";
import { runSocketCommand, replyText, type SocketCommandReply } from "./lib/socket-command";
import { createAllModules } from "../src/services/commandModules/registry";
import { COMMAND_RATE_LIMIT, COMMAND_RATE_WINDOW_MS } from "../src/config/gameBalance";

const prisma = new PrismaClient();
const BASE = "http://localhost:3001";
let pass = 0, fail = 0;
function check(n: string, ok: boolean, d = "") {
  if (ok) { pass++; console.log(`  [PASS] ${n}${d ? ` — ${d}` : ""}`); }
  else { fail++; console.log(`  [FAIL] ${n}${d ? ` — ${d}` : ""}`); }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const first = (r: SocketCommandReply) => (replyText(r).split("\n").find((l) => l.trim()) ?? "").trim().slice(0, 70);

/** The reply shape every caller relies on. */
function wellFormed(r: SocketCommandReply): string | null {
  if (typeof r.success !== "boolean") return "success is not a boolean";
  if (!Array.isArray(r.output) || !r.output.every((l) => typeof l === "string")) return "output is not string[]";
  if (typeof r.exitCode !== "number") return "exitCode is not a number";
  if (!r.timestamp) return "no timestamp";
  return null;
}
/** Output that means a value was rendered without being formatted. */
const BROKEN = /\[object Object\]|\bundefined\b|\bNaN\b/;
/** Replies about the harness's session, not about the command. */
const STATE_REFUSAL = /No active session|Must be connected to a server/i;

async function main() {
  console.log("\n=== Every command works over the socket ===");
  const tag = `sc${Date.now().toString(36)}`;
  const r = await fetch(`${BASE}/api/auth/register`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: tag, email: `${tag}@fixture.invalid`, password: randomUUID() + "Aa1!" }),
  });
  const reg: any = await r.json().catch(() => null);
  if (!reg?.token) throw new Error(`register: ${r.status}`);

  const s = ioClient(BASE, { auth: { token: reg.token }, transports: ["websocket"] });
  try {
    await new Promise<void>((res, rej) => {
      s.once("connect_error", rej);
      s.once("connect", () => s.emit("authenticated", (a: any) => (a?.success ? res() : rej(new Error(JSON.stringify(a))))));
    });
    // Two limits apply: the processor's (COMMAND_RATE_LIMIT per window) and
    // the socket's (20 per 10s). Pace under both, with margin.
    const gap = Math.max(Math.ceil(COMMAND_RATE_WINDOW_MS / COMMAND_RATE_LIMIT), 10_000 / 20) + 150;
    let last = 0;
    const run = async (command: string, timeoutMs = 8000) => {
      const wait = last + gap - Date.now();
      if (wait > 0) await sleep(wait);
      last = Date.now();
      return runSocketCommand(s, command, { terminalCols: 100, terminalId: "sc", timeoutMs });
    };

    const home = await run("connect home");
    check("PRECONDITION: the fixture is on its home server", home.success === true, first(home));

    console.log("\nSC-1 — every registered command answers over the socket");
    const names = [...new Set(createAllModules().flatMap((m) => [...m.commands]))].sort();
    check("PRECONDITION: the registry lists the commands", names.length >= 100, `${names.length} commands`);
    const bogus = await run(`nosuchcmd${tag}`);
    check("PRECONDITION: an unknown command is reported as not found (so the check below can match)",
      replyText(bogus).startsWith(`Command not found: nosuchcmd${tag}`), first(bogus));

    /** The processor's own not-found reply — distinct from a module's disguise. */
    const notFound = (name: string, text: string) => text.startsWith(`Command not found: ${name}`);
    /**
     * Fragment commands pretend not to exist until the player has discovered
     * AIDA (fragmentCommands.ts — "Command not found. Type 'help'…", note the
     * full stop). That is their module answering, by design; they are run
     * again below once unlocked.
     */
    const DISGUISE = /^Command not found\. /;
    /** The processor's skill gate refused before the module ran (skillRequirements.ts). */
    const SKILL_GATED = /^Insufficient .+ skill\.|is too far below the \d+ this needs/;
    const sweep = async (list: string[]) => {
      const problems: string[] = [];
      const disguised: string[] = [];
      const gated: string[] = [];
      for (const name of list) {
        // Generous: a few commands call the AI, which can queue for a slot.
        let reply = await run(name, 150_000);
        if (!reply.timedOut && STATE_REFUSAL.test(replyText(reply))) {
          await run("connect home");
          reply = await run(name, 150_000);
        }
        const text = replyText(reply);
        const shape = reply.timedOut ? "no reply" : wellFormed(reply);
        const why =
          shape ? shape
          : notFound(name, text) ? "not routed to its module"
          : /Command execution failed/.test(text) ? `the processor caught a throw: ${reply.error ?? ""}`
          : STATE_REFUSAL.test(text) ? `refused for the session: ${first(reply)}`
          : /rate limit/i.test(text) ? "rate-limited — the harness pacing is wrong"
          // Silence is a valid success (`cd` goes home, `echo` prints a blank
          // line) but a refusal must say why.
          : !reply.success && text.trim() === "" ? "refused with no explanation"
          : BROKEN.test(text) ? `unformatted value in output: ${text.match(new RegExp(`.{0,40}${BROKEN.source}.{0,20}`))?.[0]}`
          : null;
        if (why) problems.push(`${name}: ${why}`);
        else if (DISGUISE.test(text)) disguised.push(name);
        else if (SKILL_GATED.test(text)) gated.push(name);
        // A command can move the fixture (disconnect, connect): put it back.
        if (/^(dis)?connect/.test(name)) await run("connect home");
      }
      return { problems, disguised, gated };
    };
    const show = (p: string[]) => `${p.length} problem(s):\n      ${p.join("\n      ")}`;

    const pass1 = await sweep(names);
    check(`all ${names.length} commands answer correctly over the socket`, pass1.problems.length === 0,
      pass1.problems.length ? show(pass1.problems) : `${names.length - pass1.disguised.length} answered, ${pass1.disguised.length} hidden until unlocked`);

    // Unlock them the way the game does — an AIDA intelligence report — and
    // run the hidden ones again. (Cascades with the user.)
    check("PRECONDITION: some commands were hidden behind AIDA discovery", pass1.disguised.length > 0, pass1.disguised.join(" "));
    await prisma.intelligenceReport.create({
      data: { userId: reg.user.id, category: "aida", title: "fixture", content: "fixture", source: "harness", importance: 1 },
    });
    const pass2 = await sweep(pass1.disguised);
    check("unlocked, the hidden commands answer correctly too",
      pass2.problems.length === 0 && pass2.disguised.length === 0,
      pass2.problems.length ? show(pass2.problems) : pass2.disguised.length ? `still hidden: ${pass2.disguised.join(" ")}` : pass1.disguised.join(" "));

    // A skill gate refusing is the processor answering, not the module: with
    // every skill maxed, run those again so their modules run over the socket.
    const gatedBefore = [...new Set([...pass1.gated, ...pass2.gated])];
    console.log(`    skill-gated for a fresh player: ${gatedBefore.join(" ") || "(none)"}`);
    if (gatedBefore.length) {
      await prisma.playerProgress.update({
        where: { userId: reg.user.id },
        data: { hacking: 100, networking: 100, cryptography: 100, stealth: 100, socialEng: 100, forensics: 100 },
      });
      const pass3 = await sweep(gatedBefore);
      check("with the skills, the gated commands reach their modules and answer correctly",
        pass3.problems.length === 0 && pass3.gated.length === 0,
        pass3.problems.length ? show(pass3.problems) : pass3.gated.length ? `still gated: ${pass3.gated.join(" ")}` : gatedBefore.join(" "));
    }

    console.log("\nSC-2 — fields the REST route dropped now arrive");
    // The Internet Exchange is a fresh home's one link; the first visit is a challenge.
    const challenge = await run("connect 10.0.0.1");
    check("PRECONDITION: the first visit is a connection challenge", challenge.success === true && /HANDSHAKE|SIGNAL TRACE/i.test(replyText(challenge)), first(challenge));
    check("suggestedCommand arrives (REST rebuilt the result without it)",
      challenge.suggestedCommand === "handshake.ack" || challenge.suggestedCommand === "signal.trace", String(challenge.suggestedCommand));
    check("soundEvent arrives (likewise)", challenge.soundEvent === "alert", String(challenge.soundEvent));
    check("data still arrives", !!challenge.data?.connectionChallenge, Object.keys(challenge.data ?? {}).join(","));
    await run("connect.abort");
    await run("connect home");

    console.log("\nSC-3 — refusals are replies too");
    // The allowlist covers the command NAME since 2026-12-22 (free text may
    // carry any printable character), so the forbidden character is in it.
    // `;` is a shell operator since pipes (2026-12-25), so the forbidden
    // character goes in a name; a chained line is a refusal of its own.
    const bad = await run("b@d -rf");
    check("a command with a forbidden character is refused through the ack",
      bad.success === false && /invalid characters/i.test(replyText(bad)) && wellFormed(bad) === null, first(bad));
    await sleep(gap);
    const chained = await run("ls;rm -rf");
    check("a chained line is refused through the ack too",
      chained.success === false && /Chaining commands/.test(replyText(chained)) && wellFormed(chained) === null, first(chained));
    await sleep(gap);
    const badServer = await runSocketCommand(s, "pwd", { serverId: "../../etc" });
    check("a malformed server id is refused (the REST route validated it; the socket did not)",
      badServer.success === false && /Invalid server id/.test(replyText(badServer)), first(badServer));
    // Spend more than the socket budget at once: every command still gets
    // exactly one reply, and the overflow is refused rather than dropped.
    await sleep(11_000);
    const burst = await Promise.all(Array.from({ length: 25 }, () => runSocketCommand(s, "pwd", { timeoutMs: 15_000 })));
    const limited = burst.filter((b) => /rate limit/i.test(replyText(b))).length;
    const silent = burst.filter((b) => b.timedOut).length;
    check("an over-budget burst: every command is answered", silent === 0, `${silent} unanswered`);
    check("and the overflow is refused, not run", limited >= 5, `${limited}/25 rate-limited`);
    // An ack-less send has nowhere to be answered; it must not be run either.
    // Counted AFTER the window: the burst's log writes are fire-and-forget,
    // and counting while they landed read 1 → 11 (the first run of this).
    await sleep(11_000);
    const before = await prisma.auditLog.count({ where: { userId: reg.user.id, action: "command:pwd" } }).catch(() => -1);
    s.emit("command:execute", { command: "pwd" });
    await sleep(1500);
    const after = await prisma.auditLog.count({ where: { userId: reg.user.id, action: "command:pwd" } }).catch(() => -1);
    check("a send without an acknowledgement is not executed", before >= 0 && after === before, `${before} → ${after} logged`);
    const control = await run("pwd");
    await sleep(800);
    const afterControl = await prisma.auditLog.count({ where: { userId: reg.user.id, action: "command:pwd" } }).catch(() => -1);
    check("POSITIVE CONTROL: the same command WITH an ack is executed and logged",
      control.success === true && afterControl > after, `${after} → ${afterControl} logged`);

    console.log("\nSC-5 — the audit log records the caller's address");
    // It recorded `command.serverId` in ipAddress: the processor was never
    // given the caller's IP. The socket knows it (handlers.ts clientIp).
    const row = await prisma.auditLog.findFirst({
      where: { userId: reg.user.id, action: "command:pwd" },
      orderBy: { timestamp: "desc" },
      select: { ipAddress: true, resource: true },
    });
    check("PRECONDITION: the command was logged", !!row);
    const IP = /^(::ffff:)?\d{1,3}(\.\d{1,3}){3}$|^[0-9a-f:]+$/i;
    check("ipAddress is an IP address, not a server id",
      !!row?.ipAddress && IP.test(row.ipAddress) && row.ipAddress !== row.resource,
      `ipAddress=${row?.ipAddress} resource=${row?.resource}`);

    console.log("\nSC-4 — the REST command route is gone");
    // With a CSRF token, or the CSRF guard answers 403 before routing and
    // the check proves nothing (its first version did exactly that).
    const csrf: any = await (await fetch(`${BASE}/api/csrf-token`, { headers: { Authorization: `Bearer ${reg.token}` } })).json().catch(() => null);
    check("PRECONDITION: a CSRF token, so the request gets as far as routing", typeof csrf?.csrfToken === "string");
    const rest = await fetch(`${BASE}/api/command/execute`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${reg.token}`, "X-CSRF-Token": csrf?.csrfToken ?? "" },
      body: JSON.stringify({ command: "pwd" }),
    });
    check("POST /api/command/execute is not served", rest.status === 404, `${rest.status}`);
  } finally {
    s.close();
    await deleteRegisteredUsers(prisma).catch((e: unknown) => { fail++; console.log(`  [FAIL] cleanup — fixture users: ${(e as Error).message}`); });
  }

  console.log(`\n=== ${pass} PASS / ${fail} FAIL ===`);
  await prisma.$disconnect();
  process.stdout.write("", () => process.exit(fail > 0 ? 1 : 0));
}

main().catch(async (e) => {
  console.error(e);
  await deleteRegisteredUsers(prisma).catch((err: unknown) => console.error("cleanup — fixture users:", err));
  process.exit(1);
});
