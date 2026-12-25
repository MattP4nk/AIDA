/**
 * Phase 9 step 3 (2026-12-24) — tab completion for command arguments.
 *
 * Tab completed only command NAMES, from a list in Terminal.svelte; `cd doc<Tab>`
 * did nothing. Now the argument under the cursor is completed by the server
 * (`shell:complete`, services/shellCompletion.ts): paths, known hosts, PIDs,
 * shop and inventory items — each only what the player could already see.
 *
 *   C1  cursor context (shared/shell/cursor.ts): the word under the cursor,
 *       open quotes, escapes, flags, `--`, pipes, redirection; quoteWord
 *       round-trips through the real lexer
 *   C2  completeLine on fake services: each kind, the prefix filter, dirs only
 *       for `cd`, hidden entries only for a dot, the directory part kept,
 *       the cap, nothing for unknown commands / flags / the command word
 *   C3  every command in ARG_KINDS is a registered command (no stale names)
 *   C4  knownServerIps: discovered links (both ends), servers connected to,
 *       home — and NOT a server one hop further that was never discovered
 *   C5  end to end on the dev server: a registered player's `cd <Tab>` lists
 *       exactly the directories `ls` lists; `connect <Tab>` offers their home;
 *       a malformed request gets an empty answer
 *   C6  the client: Tab routing, the line edit, command-name spans in a
 *       pipeline, refusals that leave the caret alone; Terminal's wiring
 *
 * Review fixes (2026-12-24): a refusal acked {from:0,to:0} and pulled the caret
 * to column 0; `renice -10 <Tab>` read -10 as a flag; a command-name cycle broke
 * on its second Tab once the line had arguments; command names after `|` / `;`
 * completed the FIRST command; a trailing backslash read as an open quote; an
 * answer landed after the caret had moved.
 *
 * C5 needs the dev server. Fixtures deleted by id; the registered player by
 * deleteRegisteredUsers.
 */
import "reflect-metadata";
import { readFileSync } from "node:fs";
import { io as ioClient } from "../../client/node_modules/socket.io-client/build/esm/index.js";
import { PrismaClient } from "@prisma/client";
import { deleteFixtureUsers } from "./lib/delete-fixture-user";
import { deleteRegisteredUsers } from "./lib/fixture-users";
import { freeIp } from "./lib/free-ip";
import { stripComments } from "./lib/strip-comments";

const BASE = "http://localhost:3001";
const prisma = new PrismaClient();
let pass = 0, fail = 0;
function check(n: string, ok: boolean, d = "") {
  if (ok) { pass++; console.log(`  [PASS] ${n}${d ? ` — ${d}` : ""}`); }
  else { fail++; console.log(`  [FAIL] ${n}${d ? ` — ${d}` : ""}`); }
}
const root = new URL("../..", import.meta.url).pathname;

async function main() {
  console.log("\n=== Phase 9 step 3: tab completion ===");
  const { cursorContext, quoteWord, tokenize, wordText } = await import("../../shared/shell");
  const { completeLine, ARG_KINDS, MAX_CANDIDATES } = await import("../src/services/shellCompletion");

  // ── C1 ──
  console.log("\nC1 — what the cursor is on");
  const ctxCases: Array<[string, number | undefined, string | null, number, string, string | null, boolean]> = [
    // line, cursor, command, argIndex, word text, open quote, redirect
    ["cat ", undefined, "cat", 0, "", null, false],
    ["cat fo", undefined, "cat", 0, "fo", null, false],
    ['cat "my fi', undefined, "cat", 0, "my fi", '"', false],
    ["cat my\\ fi", undefined, "cat", 0, "my fi", null, false],
    ["cat 'it", undefined, "cat", 0, "it", "'", false],
    ["cp a.txt ", undefined, "cp", 1, "", null, false],
    ["ls -l do", undefined, "ls", 0, "do", null, false],
    ["ls -l", undefined, "ls", -1, "-l", null, false],
    ["cat -", undefined, "cat", 0, "-", null, false], // a lone "-" is an argument (stdin), not a flag
    ["rm -- -wei", undefined, "rm", 0, "-wei", null, false],
    ["cat", undefined, null, -1, "cat", null, false],
    ["", undefined, null, -1, "", null, false],
    ["scan | grep ga", undefined, "grep", 0, "ga", null, false],
    ["cat a; ls d", undefined, "ls", 0, "d", null, false],
    ["cat x > ou", undefined, "cat", -1, "ou", null, true],
    ["CD do", undefined, "cd", 0, "do", null, false],
    ["echo foo", 2, null, -1, "ec", null, false],
    ["renice -10 ", undefined, "renice", 1, "", null, false], // -<digits> is a value, as in parseArgs
    ["renice -1", undefined, "renice", 0, "-1", null, false],
    ["cat 'my\\", undefined, "cat", 0, "my\\", "'", false], // a backslash is literal in single quotes
  ];
  const wrong = ctxCases.filter(([line, cur, cmd, idx, text, q, redir]) => {
    const c = cursorContext(line, cur ?? line.length);
    return !c || c.command !== cmd || c.argIndex !== idx || c.word.text !== text || c.word.openQuote !== q || c.redirect !== redir;
  }).map(([l]) => l);
  check(`all ${ctxCases.length} cursor cases (quotes, escapes, flags, --, pipes, ;, redirection, mid-word)`, wrong.length === 0, wrong.join(" | "));
  check("a dangling backslash is unreadable (null), not an invented open quote",
    cursorContext("cat my\\", 7) === null && cursorContext("cat my\\ ", 8)?.word.text === "my ",
    JSON.stringify(cursorContext("cat my\\", 7)));
  const spans = cursorContext('cat "my fi', 10)!;
  check("the span starts at the opening quote and ends at the cursor", spans.word.from === 4 && spans.word.to === 10, `${spans.word.from}..${spans.word.to}`);
  const round: Array<[string, '"' | "'" | null]> = [["my file.txt", null], ["it's", "'"], ['say "hi"', '"'], ["a$b`c", '"'], ["x|y;z&w", null], ["(tmp)#1", null]];
  const badRound = round.filter(([v, q]) => wordText(tokenize(`cat ${quoteWord(v, q, true)}`)[1]!.word!) !== v).map(([v]) => v);
  check("quoteWord round-trips through the lexer (spaces, quotes, operators, $ and backticks)", badRound.length === 0, badRound.join(" | "));

  // ── C2 ──
  console.log("\nC2 — completeLine, on fake services");
  // isHidden as listDirectory reports it: the flag, not the name. In "revealed"
  // mode the fake returns them as revealed; in "none" mode it drops them.
  const dirs: Record<string, Array<{ name: string; type: string; isHidden?: boolean }>> = {
    "/home/p": [{ name: "docs", type: "directory" }, { name: "downloads", type: "directory" }, { name: "dossier.txt", type: "file" }, { name: "my notes.txt", type: "file" },
      { name: ".vault", type: "directory", isHidden: true }, { name: "trace_0.dat", type: "file", isHidden: true }],
    "/home/p/docs": [{ name: "report.txt", type: "file" }, { name: "recon", type: "directory" }],
  };
  const listCalls: Array<{ dir: string; user: string; hidden: string; extra: unknown }> = [];
  let session: any = { currentServerId: "srv", currentDirectory: "/home/p" };
  const deps: any = {
    gameStateManager: { getSession: () => session },
    fileService: {
      listDirectory: async (_s: string, user: string, dir: string, hidden: string, extra?: unknown) => {
        listCalls.push({ dir, user, hidden, extra });
        const entries = (dirs[dir] ?? []).filter((e) => hidden !== "none" || !e.isHidden);
        return dirs[dir] ? { success: true, data: { entries } } : { success: false, message: "nope" };
      },
    },
    topology: { knownServerIps: async () => ["10.10.10.1", "10.10.10.40", "172.16.0.5"] },
    memory: { getGameProcesses: () => [{ pid: 101 }, { pid: 102 }, { pid: 230 }] },
    shop: {
      getAllItems: () => [{ id: "basic_scanner" }, { id: "basic_cracker" }, { id: "quantum_charge" }],
      getPlayerInventory: async () => [{ itemId: "basic_scanner" }, { itemId: "lockpick" }],
    },
  };
  const values = async (line: string) => (await completeLine(deps, "u", line, line.length)).candidates.map((c: any) => c.value + (c.dir ? "[d]" : ""));
  const same = (a: string[], b: string[]) => JSON.stringify(a) === JSON.stringify(b);
  let v = await values("cat do");
  check("cat do<Tab>: files and dirs starting with it, dirs marked", same(v, ["docs/[d]", "dossier.txt", "downloads/[d]"]), v.join(","));
  v = await values("cd do");
  check("cd do<Tab>: directories only", same(v, ["docs/[d]", "downloads/[d]"]), v.join(","));
  v = await values("cat docs/re");
  check("cat docs/re<Tab>: the directory part is kept, its entries listed", same(v, ["docs/recon/[d]", "docs/report.txt"]) && listCalls.at(-1)?.dir === "/home/p/docs", `${v.join(",")} (listed ${listCalls.at(-1)?.dir})`);
  v = await values("cd /home/p/docs/r");
  check("an absolute path resolves as-is", same(v, ["/home/p/docs/recon/[d]"]), v.join(","));
  // Decision A (fourth review, 2026-12-24): hidden is a flag, not a dot name,
  // so completion always lists what `ls -a` lists (revealed entries); a
  // revealed DOT entry still waits for the dot, as dotfiles do.
  const blank = await values("cat ");
  const plain = listCalls.at(-1)!;
  v = await values("cat .");
  check("completion lists revealed entries (like ls -a): one without a dot on a blank Tab, a dot entry only after the dot",
    plain.hidden === "revealed" && listCalls.at(-1)!.hidden === "revealed" && same(v, [".vault/[d]"]) && blank.includes("trace_0.dat") && !blank.includes(".vault/[d]"),
    `${blank.join(",")} | ${v.join(",")}`);
  // Reveals are stored per player (RevealedFile), not on the session, which a
  // page reload destroys: listDirectory gets the player and nothing else.
  check("…which hidden entries are offered is decided by the player's stored reveals (their id, nothing from the session)",
    listCalls.at(-1)!.user === "u" && listCalls.at(-1)!.extra === undefined, JSON.stringify(listCalls.at(-1)));
  const quoted = await completeLine(deps, "u", 'cat "my', 7);
  check("an open quote is reported back with the span", quoted.openQuote === '"' && quoted.from === 4 && quoted.candidates[0]?.value === "my notes.txt", JSON.stringify(quoted));
  v = await values("cat nothing/x");
  check("a directory that does not list gives nothing (no error)", v.length === 0);
  session = undefined;
  v = await values("cat d");
  check("no session: no paths", v.length === 0);
  session = { currentServerId: "srv", currentDirectory: "/home/p" };
  v = await values("connect 10.10");
  check("connect 10.10<Tab>: known hosts matching", same(v, ["10.10.10.1", "10.10.10.40"]), v.join(","));
  v = await values("connect h");
  check("connect also offers `home`", same(v, ["home"]), v.join(","));
  v = await values("hack 1");
  check("hack takes a host too (no `home` there)", same(v, ["10.10.10.1", "10.10.10.40", "172.16.0.5"]), v.join(","));
  v = await values("kill 1");
  check("kill 1<Tab>: the player's PIDs", same(v, ["101", "102"]), v.join(","));
  v = await values("renice 5 2");
  check("renice: the PID is the SECOND argument", same(v, ["230"]) && (await values("renice ")).length === 0, v.join(","));
  v = await values("renice -10 1");
  check("renice -10 <pid>: a negative priority is the first argument, not a flag", same(v, ["101", "102"]), v.join(","));
  v = await values("buy basic_");
  check("buy: shop item ids", same(v, ["basic_cracker", "basic_scanner"]), v.join(","));
  v = await values("sell ");
  check("sell: only what the player holds", same(v, ["basic_scanner", "lockpick"]), v.join(","));
  v = await values("cat x > do");
  check("a redirection target completes as a path whatever the command", same(v, ["docs/[d]", "dossier.txt", "downloads/[d]"]), v.join(","));
  const nothing = [await values("whoami "), await values("ls -l"), await values("ca"), await values("write notes.txt hel")];
  check("nothing for: an unlisted command, a flag, the command word, write's content", nothing.every((x) => x.length === 0), nothing.map((x) => x.length).join(","));
  dirs["/home/p"] = Array.from({ length: MAX_CANDIDATES + 50 }, (_, i) => ({ name: `f${String(i).padStart(4, "0")}`, type: "file" }));
  const many = await completeLine(deps, "u", "cat f", 5);
  check(`at most ${MAX_CANDIDATES} candidates, flagged truncated`, many.candidates.length === MAX_CANDIDATES && many.truncated === true, `${many.candidates.length}`);

  // ── C3 ──
  console.log("\nC3 — the table names real commands");
  const { createAllModules } = await import("../src/services/commandModules/registry");
  const registered = new Set(createAllModules().flatMap((m) => [...m.commands]));
  const stale = Object.keys(ARG_KINDS).filter((c) => !registered.has(c));
  check("every command in ARG_KINDS is registered", stale.length === 0 && Object.keys(ARG_KINDS).length > 30, stale.join(", ") || `${Object.keys(ARG_KINDS).length} commands`);

  // ── C4 / C5 need the container and the DB ──
  const { setupContainer, getService } = await import("../src/di/container");
  const TOKENS = await import("../src/di/tokens");
  const { Server: SocketIOServer } = await import("socket.io");
  const loggerMod: any = await import("../src/logger");
  setupContainer(new SocketIOServer() as any, prisma as any, (loggerMod.default ?? loggerMod) as any);
  getService<any>(TOKENS.MISSION_GENERATOR_SERVICE).stopMidnightScheduler?.();
  const topology = getService<any>(TOKENS.NETWORK_TOPOLOGY_SERVICE);

  const tag = `p9c${Date.now().toString(36)}`;
  const userIds: string[] = [], serverIds: string[] = [], linkIds: string[] = [];
  let socket: any = null;
  try {
    console.log("\nC4 — the hosts a player knows");
    const mkServer = async (s: string) => {
      const srv = await prisma.gameServer.create({ data: { name: `${tag} ${s}`, ipAddress: await freeIp(prisma), type: "corporate", securityLevel: 1 } });
      serverIds.push(srv.id);
      return srv;
    };
    const [a, b, c, d, home] = [await mkServer("a"), await mkServer("b"), await mkServer("c"), await mkServer("d"), await mkServer("home")];
    const u = await prisma.user.create({ data: { username: `${tag}u`, email: `${tag}u@p9.test`, password: "x", homeIp: home.ipAddress, homeServerId: home.id, progress: { create: {} } } });
    userIds.push(u.id);
    const ab = await prisma.serverLink.create({ data: { sourceId: a.id, targetId: b.id } });
    const bc = await prisma.serverLink.create({ data: { sourceId: b.id, targetId: c.id } });
    linkIds.push(ab.id, bc.id);
    await prisma.discoveredLink.create({ data: { userId: u.id, linkId: ab.id, source: "scan" } });
    await prisma.serverConnection.create({ data: { userId: u.id, serverId: d.id, isActive: false, disconnectedAt: new Date() } });
    const known = new Set<string>(await topology.knownServerIps(u.id));
    check("both ends of a discovered link, a server once connected to, and home",
      [a, b, d, home].every((s) => known.has(s.ipAddress)), [...known].join(","));
    check("…and NOT the server one hop further, never discovered", !known.has(c.ipAddress) && known.size === 4, `${known.size} known`);

    console.log("\nC5 — end to end, on the dev server");
    const name = `${tag}e`;
    const res = await fetch(`${BASE}/api/auth/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: name, email: `${name}@example.test`, password: "Passw0rd!p9c" }) });
    const body: any = await res.json();
    if (!res.ok) throw new Error(`register failed ${res.status}: ${JSON.stringify(body)}`);
    socket = ioClient(BASE, { auth: { token: body.token }, transports: ["websocket"] });
    await new Promise<void>((ok, bad) => { socket.on("connect", () => ok()); socket.on("connect_error", (e: Error) => bad(e)); setTimeout(() => bad(new Error("connect timeout")), 15000); });
    await new Promise((ok) => socket.emit("authenticated", (x: any) => ok(x)));
    const complete = (line: string, cursor = line.length) => new Promise<any>((ok) => {
      const t = setTimeout(() => ok(null), 8000);
      socket.emit("shell:complete", { line, cursor }, (r: any) => { clearTimeout(t); ok(r); });
    });
    const exec = (command: string, args: string[] = []) => new Promise<any>((ok) => {
      const t = setTimeout(() => ok({ output: "<timeout>" }), 20000);
      socket.emit("command:execute", { command, args, terminalCols: 200 }, (r: any) => { clearTimeout(t); ok(r); });
    });
    await exec("pwd");
    const me = await prisma.user.findUniqueOrThrow({ where: { username: name }, select: { id: true, homeServerId: true, homeIp: true } });
    const pwd = String((await exec("pwd")).output).trim();
    // What `ls` sees — the same call, in-process, against the same database.
    const fileService = getService<any>(TOKENS.FILE_SERVICE);
    const listed = await fileService.listDirectory(me.homeServerId, me.id, pwd, "none");
    const lsDirs = (listed.data?.entries ?? []).filter((e: any) => e.type === "directory").map((e: any) => `${e.name}/`).sort();
    const cdTab = await complete("cd ");
    const got = (cdTab?.candidates ?? []).map((x: any) => x.value).sort();
    check("PRECONDITION: the new player's home has directories", lsDirs.length > 0, `${pwd}: ${lsDirs.join(" ")}`);
    check("cd <Tab> offers exactly the directories ls lists there", JSON.stringify(got) === JSON.stringify(lsDirs), got.join(" "));
    const first = lsDirs[0]!.slice(0, 2);
    const partial = await complete(`cat ${first}`);
    check("a partial word: only matching entries, span = the word", (partial?.candidates ?? []).every((x: any) => x.value.startsWith(first)) && partial?.from === 4 && partial?.to === 4 + first.length,
      JSON.stringify({ from: partial?.from, to: partial?.to, n: partial?.candidates?.length }));
    const conn = await complete("connect ");
    const connVals = (conn?.candidates ?? []).map((x: any) => x.value);
    check("connect <Tab> offers home and the player's home IP", connVals.includes("home") && connVals.includes(me.homeIp), connVals.join(" "));
    // "cd " has candidates at any cursor the server might clamp to, so an
    // empty answer here means the request was refused, not that nothing matched.
    const long = "cd " + " ".repeat(1000);
    const bad = [await complete("cd ", 99), await complete("cd ", 1.5), await complete(long)];
    check("a cursor past the line, a fractional cursor, an oversized line: empty answers", bad.every((r) => r && r.candidates.length === 0), bad.map((r) => r?.candidates?.length).join(","));
    check("…marked refused, pointing at the (clamped) cursor — never at column 0",
      bad.every((r) => r?.refused === true) && bad[0]?.from === 3 && bad[0]?.to === 3 && bad[1]?.from === 3 && bad[2]?.from === long.length,
      bad.map((r) => `${r?.from}..${r?.to}${r?.refused ? " refused" : ""}`).join(", "));
    const cmdWord = await complete("ca");
    check("the command word is not completed by the server (the client does it)", cmdWord && cmdWord.candidates.length === 0);
    // Last in C5: it spends this player's completion budget (30 / 10s).
    const burst = await Promise.all(Array.from({ length: 40 }, () => complete("cd ")));
    const limited = burst.filter((r) => r?.refused);
    check("past the rate limit: refused at the cursor (the caret stays), answered before it",
      limited.length > 0 && limited.every((r) => r.from === 3 && r.to === 3 && r.candidates.length === 0)
        && burst.filter((r) => r && !r.refused).every((r) => r.candidates.length > 0),
      `${limited.length}/40 refused`);
  } finally {
    socket?.disconnect();
    await deleteRegisteredUsers(prisma).catch((e) => { fail++; console.log(`  [FAIL] cleanup — registered users: ${e}`); });
    await deleteFixtureUsers(prisma, userIds).catch((e) => { fail++; console.log(`  [FAIL] cleanup — users: ${e}`); });
    await prisma.serverLink.deleteMany({ where: { id: { in: linkIds } } }).catch((e) => { fail++; console.log(`  [FAIL] cleanup — links: ${e}`); });
    await prisma.gameServer.deleteMany({ where: { id: { in: serverIds } } }).catch((e) => { fail++; console.log(`  [FAIL] cleanup — servers: ${e}`); });
  }

  // ── C6 ──
  console.log("\nC6 — the client");
  // The routing and the line edit live in shared/shell/complete.ts
  // so they RUN here. (A structural check on Terminal.svelte alone stayed
  // green with the server path disabled by `&& false` — the browser caught it.)
  const { tabTarget, applyCompletion, commandWordSpan, fillCommandWord } = await import("../../shared/shell");
  const routes = [["cd do", "server"], ["cat x > o", "server"], ["scan | grep x", "server"], ["con", "local"], ["", "local"], ["scan | gr", "local"], ["ls -l", "none"], ["rm -rf", "none"]] as const;
  const badRoute = routes.filter(([l, want]) => tabTarget(l, l.length) !== want).map(([l, want]) => `${l}: ${tabTarget(l, l.length)} (want ${want})`);
  check("Tab: an argument or redirection target -> server; the command word -> local list; a flag -> nothing", badRoute.length === 0, badRoute.join(" | "));
  const r = (from: number, to: number, openQuote: '"' | "'" | null, candidates: Array<{ value: string; dir?: boolean }>, extra: { truncated?: boolean; refused?: true } = {}) =>
    ({ from, to, openQuote, candidates, ...extra });
  const cases: Array<[string, string, ReturnType<typeof r>, string, number | null, string]> = [
    // what, line, reply, expected line, expected caret (null = untouched), expected hint
    ["one file: written out, word ended", "cat do", r(4, 6, null, [{ value: "dossier.txt" }]), "cat dossier.txt ", 16, ""],
    ["one directory: left open for the next Tab", "cd do", r(3, 5, null, [{ value: "docs/", dir: true }]), "cd docs/", 8, ""],
    ["a space in the name is escaped", "cat my", r(4, 6, null, [{ value: "my notes.txt" }]), "cat my\\ notes.txt ", 18, ""],
    ["inside an open quote: kept, then closed", 'cat "my', r(4, 7, '"', [{ value: "my notes.txt" }]), 'cat "my notes.txt" ', 19, ""],
    ["several: extended to what they share, listed by name", "cat d", r(4, 5, null, [{ value: "docs/", dir: true }, { value: "dossier.txt" }]), "cat do", 6, "docs/  dossier.txt"],
    ["several, nothing more shared: line unchanged", "ls ", r(3, 3, null, [{ value: "bin/", dir: true }, { value: "data/", dir: true }]), "ls ", 3, "bin/  data/"],
    ["the rest of the line after the cursor is kept", "cp do x", r(3, 5, null, [{ value: "dossier.txt" }]), "cp dossier.txt  x", 15, ""],
    ["none: line and caret untouched, said so", "cat zz", r(4, 6, null, []), "cat zz", null, "(no matches)"],
    ["refused: line and caret untouched, no false '(no matches)'", "cat zz", r(6, 6, null, [], { refused: true }), "cat zz", null, ""],
    ["truncated: the hint says there is more", "cat f", r(4, 5, null, [{ value: "f1" }, { value: "f2" }], { truncated: true }), "cat f", 5, "f1  f2  …"],
  ];
  const badApply = cases.filter(([, line, reply, want, caret, hint]) => {
    const a = applyCompletion(line, reply as any);
    return a.line !== want || a.hint !== hint || a.caret !== caret;
  }).map(([what, line, reply]) => `${what}: ${JSON.stringify(applyCompletion(line, reply as any))}`);
  check(`applyCompletion: ${cases.length} cases (one file, one dir, escaping, open quote, common prefix, none, refused, truncated)`, badApply.length === 0, badApply.join(" | "));
  const spanCases: Array<[string, number, [number, number, string] | null, string, string, number]> = [
    // line, cursor, expected span, name to fill, expected line, expected caret
    ["crack x | gr", 12, [10, 12, "gr"], "grep", "crack x | grep", 14],
    ["scan; con", 9, [6, 9, "con"], "connect", "scan; connect", 13],
    ["cr 10.0.0.5", 2, [0, 2, "cr"], "crack", "crack 10.0.0.5", 5],
    ["conXnect x", 3, [0, 8, "conXnect"], "connect", "connect x", 7], // the whole word, past the cursor
    ["  sc", 4, [2, 4, "sc"], "scan", "  scan", 6],
  ];
  const badSpan = spanCases.filter(([line, cur, want, name, wantLine, wantCaret]) => {
    const sp = commandWordSpan(line, cur);
    if (!sp || !want || sp.from !== want[0] || sp.to !== want[1] || sp.prefix !== want[2]) return true;
    const f = fillCommandWord(line, sp, name);
    return f.line !== wantLine || f.caret !== wantCaret;
  }).map(([line, cur]) => `${line}@${cur}: ${JSON.stringify(commandWordSpan(line, cur))}`);
  const noSpan = ["", "ls -l", "cat x"].filter((l) => commandWordSpan(l, l.length) !== null);
  check("command names complete the word under the cursor — after | and ; too — and the caret lands after it",
    badSpan.length === 0 && noSpan.length === 0, [...badSpan, ...noSpan].join(" | "));
  const term = stripComments(readFileSync(root + "client/src/components/Terminal.svelte", "utf8"), "Terminal.svelte");
  const tabAt = term.indexOf('event.key === "Tab"');
  // The Tab branch ends where the handler does: the reset helper follows it (comments are stripped, so anchor on code).
  const tabEnd = term.indexOf("function resetTabState()", tabAt);
  const tabBlock = tabAt > 0 && tabEnd > tabAt ? term.slice(tabAt, tabEnd) : "";
  // The cycle check must come straight after the suggested-command block, and
  // nothing else in the branch may reset the list it tests: a `tabMatches = []`
  // slipped in front of it routed every Tab again and kept the shape intact.
  const tabMatchesWrites = tabBlock.match(/\btabMatches\s*=(?!=)/g) ?? [];
  check("Terminal: the cycle test is the first thing after the suggested command; the only write to tabMatches there is the filter",
    /suggestedCommand = "";\s*tabHint = "";\s*return;\s*\}\s*\}\s*if \(tabMatches\.length === 0 \|\| inputValue !== tabCycleLine\) \{/.test(tabBlock)
      && tabMatchesWrites.length === 1 && /tabMatches = knownCommands\.filter/.test(tabBlock),
    `${tabMatchesWrites.length} write(s)`);
  check("Terminal: a running command-name cycle keeps cycling; otherwise route by tabTarget (exact shape)",
    /if \(tabMatches\.length === 0 \|\| inputValue !== tabCycleLine\) \{\s*const cursor = [^;]+;\s*const target = tabTarget\(inputValue, cursor\);\s*if \(target === "server"\) \{\s*void completeArgument\(inputValue, cursor\);\s*return;\s*\}\s*if \(target === "none"\) return;\s*const span = commandWordSpan\(inputValue, cursor\);/.test(tabBlock),
    tabAt > 0 ? "" : "no Tab handler");
  // Browser, 2026-12-24: after Ctrl+U (which returns before the reset) every
  // later Tab went on cycling the old list. The cycle now continues only on
  // the exact line it last wrote.
  check("…the cycle fills the command word's span in the original line, remembers the line it wrote, places the caret after it",
    /const filled = fillCommandWord\(tabOriginalInput, tabSpan!, match\);\s*inputValue = filled\.line;\s*tabCycleLine = filled\.line;\s*void placeCaret\(filled\.caret\);/.test(tabBlock));
  // Ctrl+U, Ctrl+C, Enter and history return early, so a reset at the END of
  // the handler never ran for them and the old hint stayed on screen.
  const kd = term.indexOf("function handleKeyDown(event: KeyboardEvent) {");
  const firstReturn = term.indexOf("return", kd);
  const resetAt = term.indexOf('if (event.key !== "Tab" && event.key !== "Shift") resetTabState();', kd);
  const resetBody = term.slice(term.indexOf("function resetTabState()"), term.indexOf("}", term.indexOf("function resetTabState()")));
  check("Terminal: every key but Tab/Shift resets the Tab state BEFORE any early return, hint included",
    kd > 0 && resetAt > kd && resetAt < firstReturn
      && ["tabMatches = []", 'tabHint = ""', 'tabCycleLine = ""', "tabSpan = null"].every((x) => resetBody.includes(x)),
    `handler ${kd}, reset ${resetAt}, first return ${firstReturn}`);
  check("…asks through socketService.complete, drops an answer if the line OR the caret changed, leaves the caret on a null",
    /socketService\.complete\(line, cursor\)/.test(term)
      && /if \(!reply \|\| inputValue !== line \|\| \(inputElement && inputElement\.selectionStart !== cursor\)\) return;/.test(term)
      && /applyCompletion\(line, reply\)/.test(term) && /if \(applied\.caret !== null\) await placeCaret\(applied\.caret\);/.test(term));
  const sock = stripComments(readFileSync(root + "client/src/services/socket.ts", "utf8"), "socket.ts");
  check("the socket service emits shell:complete with an ack", /emit\("shell:complete", \{ line, cursor \}/.test(sock));

  console.log(`\n=== ${pass} PASS / ${fail} FAIL ===`);
  await prisma.$disconnect();
  process.stdout.write("", () => process.exit(fail > 0 ? 1 : 0));
}

main().catch(async (e) => {
  console.error(e);
  await deleteRegisteredUsers(prisma).catch((err) => console.error("cleanup — registered users:", err));
  await prisma.$disconnect();
  process.exit(1);
});
