/**
 * Phase 9 step 4 — the text utilities: grep, wc, head, tail, sort, uniq, find
 * (SHELL_DESIGN.md §11; PLAN "Phase 9 step 4").
 *
 *   U1  the matcher (services/shell/safeRegex.ts): the ERE dialect players
 *       type, malformed patterns refused, and the property it exists for —
 *       `(a+)+$` is linear, and every match is charged to a budget
 *   U2  getopt: `-n 5`, `-n5`, `-5`, permuted options, errors
 *   U3  globMatch (shared/shell/glob.ts) for `find -name`
 *   U4  every utility over a FAKE filesystem — exact output, stderr, exit code
 *   U5  stream behaviour: stdin (step 5's input), `head` stops reading early,
 *       Ctrl+C → 130, the standalone runner's output cap and exit codes
 *   U6  wiring: one module owns the seven names, completion kinds, the client
 *       knows the names
 *   U7  the security property, in-process with stubs: a utility shows exactly
 *       what `cat` shows — redacted off the home server, censored, FAIL CLOSED
 *       when censorship is down — and matches against THAT text, so `grep -c`
 *       cannot count what redaction hid. Also `cat`'s name triggers firing on
 *       an absolute path (found while extracting the shared read path).
 *   U8  end to end on the dev server: a registered player's home, compared
 *       with what `ls` / `cat` / readFile see.
 *
 * U8 needs the dev server. U7's stubs live in this process's container only.
 * The registered player is deleted by deleteRegisteredUsers.
 */
import "reflect-metadata";
import { readFileSync } from "node:fs";
import { io as ioClient } from "../../client/node_modules/socket.io-client/build/esm/index.js";
import { PrismaClient } from "@prisma/client";
import { deleteRegisteredUsers } from "./lib/fixture-users";
import { stripComments } from "./lib/strip-comments";
import type { ShellFs, StreamCommand } from "../src/services/shell/stream";

const BASE = "http://localhost:3001";
const prisma = new PrismaClient();
let pass = 0, fail = 0;
function check(n: string, ok: boolean, d = "") {
  if (ok) { pass++; console.log(`  [PASS] ${n}${d ? ` — ${d}` : ""}`); }
  else { fail++; console.log(`  [FAIL] ${n}${d ? ` — ${d}` : ""}`); }
}
const root = new URL("../..", import.meta.url).pathname;
const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

// ── a fake filesystem ────────────────────────────────────────────────────
type FakeNode =
  | { type: "file"; text: string; code?: "ENCRYPTED" }
  | { type: "directory"; children: Record<string, FakeNode>; deny?: boolean };
const file = (text: string): FakeNode => ({ type: "file", text });
const dir = (children: Record<string, FakeNode>, deny = false): FakeNode => ({ type: "directory", children, deny });

function normalize(path: string): string {
  const out: string[] = [];
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return "/" + out.join("/");
}

function fakeFs(tree: FakeNode, cwd = "/"): ShellFs & { reads: string[] } {
  const lookup = (path: string): FakeNode | undefined => {
    let node: FakeNode | undefined = tree;
    for (const part of normalize(path).split("/").filter(Boolean)) {
      node = node?.type === "directory" ? node.children[part] : undefined;
    }
    return node;
  };
  const reads: string[] = [];
  return {
    reads,
    resolve: (word) => normalize(word.startsWith("/") ? word : `${cwd}/${word}`),
    async readText(path) {
      const n = lookup(path);
      if (!n) return { ok: false, message: "No such file or directory", code: "NOT_FOUND" };
      if (n.type === "directory") return { ok: false, message: "Is a directory", code: "IS_DIRECTORY" };
      reads.push(path);
      if (n.code === "ENCRYPTED") return { ok: false, message: "File is encrypted. Crack it to reveal the contents.", code: "ENCRYPTED" };
      return { ok: true, value: n.text };
    },
    async list(path) {
      const n = lookup(path);
      if (!n) return { ok: false, message: "No such file or directory" };
      if (n.type !== "directory") return { ok: false, message: "Not a directory" };
      if (n.deny) return { ok: false, message: "Permission denied" };
      // listDirectory's order: directories first, then by name.
      const entries = Object.entries(n.children).map(([name, c]) => ({ name, type: c.type }));
      entries.sort((a, b) => (a.type === b.type ? (a.name < b.name ? -1 : 1) : a.type === "directory" ? -1 : 1));
      return { ok: true, value: entries };
    },
    async stat(path) {
      const n = lookup(path);
      if (!n) return { ok: false, message: "No such file or directory" };
      return { ok: true, value: { isDirectory: n.type === "directory" } };
    },
  };
}

async function run(cmd: StreamCommand, argv: string[], fs: ShellFs, stdin: AsyncIterable<string> | null = null, signal?: AbortSignal) {
  const out: string[] = [];
  const err: string[] = [];
  const code = await cmd.run(argv, {
    stdin, fs,
    stdout: { write: (l) => out.push(l) },
    stderr: { write: (l) => err.push(l) },
    signal: signal ?? new AbortController().signal,
  });
  return { code, out, err };
}

const PASSWD = "root:x:0:0:root:/root:/bin/bash\ndaemon:x:1:1::/usr/sbin:/usr/sbin/nologin\nalice:x:1000:1000::/home/alice:/bin/sh\n";
const AUTH = [
  "Dec 24 10:01 sshd: Failed password for root from 10.0.0.9",
  "Dec 24 10:02 sshd: Accepted password for alice from 10.0.0.7",
  "Dec 24 10:03 cron: job started",
].join("\n");
const TREE = dir({
  etc: dir({ passwd: file(PASSWD), hosts: file("127.0.0.1 localhost\n10.0.0.5 gateway\n") }),
  var: dir({
    log: dir({ "auth.log": file(AUTH), "vault.enc": { type: "file", text: "x", code: "ENCRYPTED" } }),
    locked: dir({ "secret.txt": file("key") }, true),
  }),
  home: dir({ "notes.txt": file("Password: hunter2\nmonkey keys\nkey\n--flag\n") }),
  "nums.txt": file("10\n9\n100\n-1\n9\n"),
  "dup.txt": file("a\na\nb\nA\na\n"),
  "lines.txt": file(Array.from({ length: 15 }, (_, i) => String(i + 1)).join("\n") + "\n"),
  ".hidden": file("secret key"),
});
const range = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => String(a + i));

async function main() {
  console.log("\n=== Phase 9 step 4: text utilities ===");
  const { compilePattern, PatternError, BudgetExceeded, MAX_STATES, LINE_STEPS, SLICE_STEPS, Paused, LITERAL_CHARS_PER_STEP } = await import("../src/services/shell/safeRegex");
  const { getopt } = await import("../src/services/shell/getopt");
  const { globMatch, cursorContext } = await import("../../shared/shell");
  const T = await import("../src/services/shell/textUtils");
  const { runStandalone, MAX_OUTPUT_LINES, EXIT_TIMED_OUT, STDERR_RESERVE } = await import("../src/services/shell/stream");

  // ── U1 ──
  console.log("\nU1 — the matcher");
  const reCases: Array<[string, { ignoreCase?: boolean; fixed?: boolean; word?: boolean }, string, boolean]> = [
    ["root", {}, "user root here", true], ["root", {}, "user ROOT here", false], ["root", { ignoreCase: true }, "ROOT", true],
    ["^root", {}, "root:x:0", true], ["^root", {}, "xroot", false], ["conf$", {}, "a.conf", true], ["\\.conf$", {}, "aXconf", false],
    ["a|b", {}, "xxbx", true], ["^(root|admin):", {}, "admin:x", true], ["^(root|admin):", {}, "sysadmin:x", false],
    ["colou?r", {}, "color", true], ["colou?r", {}, "colouur", false],
    ["[0-9]{1,3}\\.[0-9]{1,3}", {}, "ip 10.0.0.5", true], ["^[0-9]{3}$", {}, "1234", false], ["^[0-9]{3}$", {}, "123", true],
    ["^(ab)+$", {}, "ababab", true], ["^(ab)+$", {}, "ababa", false], ["^a{0,2}$", {}, "aaa", false], ["^a{0,2}$", {}, "", true],
    ["a{2,}", {}, "aaa", true], ["a{2}", {}, "a", false],
    ["[^a]", { ignoreCase: true }, "aA", false], ["[^a]", {}, "aA", true], ["[[:digit:]]+", {}, "n=4", true], ["[\\d.]+x", {}, "1.5x", true],
    ["key", { word: true }, "monkey key", true], ["key", { word: true }, "monkey keys", false], ["-k", { word: true }, "a -k b", true],
    ["a.b", { fixed: true }, "axb", false], ["a.b", { fixed: true }, "a.b", true], ["A.B", { fixed: true, ignoreCase: true }, "xa.bx", true],
    ["\\bpass\\b", {}, "password", false], ["\\<pass", {}, "a password", true], ["\\d+", {}, "abc", false],
    ["x)", {}, "ax)", true], ["*a", {}, "*a", true], ["a{x", {}, "a{x", true], ["()", {}, "", true],
    ["(a*)*b", {}, "a".repeat(40) + "c", false],
  ];
  const badRe = reCases.filter(([p, o, l, w]) => compilePattern(p, o).test(l, { steps: 1e6 }) !== w).map(([p, o, l]) => `${p} ${JSON.stringify(o)} ${JSON.stringify(l)}`);
  check(`ERE dialect: ${reCases.length} pattern/line cases`, badRe.length === 0, badRe.join(" | "));
  const malformed = ["(a", "[a", "a\\", "[[:nope:]]", "a{300}", "a{3,1}", "[z-a]"];
  const notRefused = malformed.filter((p) => { try { compilePattern(p); return true; } catch (e) { return !(e instanceof PatternError); } });
  check("malformed patterns are refused with a PatternError", notRefused.length === 0, notRefused.join(" "));
  let tooBig = false;
  try { compilePattern("(((a{200}){200}))"); } catch (e) { tooBig = e instanceof PatternError && /complex/.test(e.message); }
  check(`a pattern that would compile past MAX_STATES (${MAX_STATES}) is refused, not built`, tooBig);
  let t0 = Date.now();
  const evil = compilePattern("(a+)+$").test("a".repeat(20000) + "!", { steps: 1e9 });
  const evilMs = Date.now() - t0;
  check("(a+)+$ over 20,000 a's: correct and fast (a backtracking engine never returns)", evil === false && evilMs < 1000, `${evilMs}ms`);
  let charged = false;
  try { compilePattern("(a|b)*c").test("ab".repeat(5000), { steps: 1000 }); } catch (e) { charged = e instanceof BudgetExceeded; }
  check("every step is charged: a small budget throws BudgetExceeded", charged);
  // Code review 2026-12-24 (second): the literal path was charged at NFA rates,
  // length + LINE_STEPS, for `includes` work ~100× cheaper. It is charged in
  // time units now: 1 per line + 1 per LITERAL_CHARS_PER_STEP characters.
  // Caught, not thrown: under the old NFA-rate charge this line overruns the
  // budget, and an uncaught throw here ended the harness with no summary.
  const lit = { steps: 100 };
  try { compilePattern("needle").test("x".repeat(200), lit); } catch (e) { if (!(e instanceof BudgetExceeded)) throw e; }
  const litEmpty = { steps: 100 };
  try { compilePattern("needle").test("", litEmpty); } catch (e) { if (!(e instanceof BudgetExceeded)) throw e; }
  check(`the literal fast path is charged in time units: 1 a line + 1 per ${LITERAL_CHARS_PER_STEP} chars (an empty line still costs 1)`,
    lit.steps === 100 - 1 - Math.ceil(200 / LITERAL_CHARS_PER_STEP) && litEmpty.steps === 99, `${lit.steps} / ${litEmpty.steps} left`);
  // A match the matcher already found stands even if its closure overran the
  // budget; the overrun stops the NEXT line. Charging in a finally threw over it.
  const costB = { steps: 1e9 };
  const winM = compilePattern("a(b|c)+d");
  winM.test("xxabcbd", costB);
  const cost = 1e9 - costB.steps;
  const tight = { steps: cost - 1 };
  let won: unknown;
  try { won = winM.test("xxabcbd", tight); } catch (e) { won = e instanceof BudgetExceeded ? "BudgetExceeded" : e; }
  const leftAfter = tight.steps;
  let nextThrows = false;
  try { winM.test("xxabcbd", tight); } catch (e) { nextThrows = e instanceof BudgetExceeded; }
  check("a found match wins over a budget its last closure overran; the next line then stops",
    won === true && leftAfter === -1 && nextThrows, `${String(won)} with ${cost - 1} for a ${cost}-step line, then ${leftAfter}; next throws: ${nextThrows}`);

  // Code review 2026-12-24: only char states were charged. This pattern is
  // ~3000 split/assert states and one char state, so the old charge was 2 per
  // position — 4000 for this line — while the closure walked ~6M states.
  let closureCharged = false;
  try { compilePattern("((\\b|\\B){250}){4}x").test("ab ".repeat(700), { steps: 200_000 }); } catch (e) { closureCharged = e instanceof BudgetExceeded; }
  check("the epsilon closure is charged: ((\\b|\\B){250}){4}x on a 2100-char line exhausts a 200k budget", closureCharged);
  const emptyB = { steps: 1e9 };
  const emptyM = compilePattern("(a|b)z");
  for (let i = 0; i < 1000; i++) emptyM.test("", emptyB);
  check(`an empty line is not free: each costs at least LINE_STEPS (${LINE_STEPS})`, 1e9 - emptyB.steps >= 1000 * LINE_STEPS, `${(1e9 - emptyB.steps) / 1000} per line`);
  // One matcher serves every line of a grep, its mark table reused across
  // lines by generation; a generation bug shows up as a wrong answer on a
  // LATER line, which fresh-matcher cases cannot see.
  const reused = new Map<string, ReturnType<typeof compilePattern>>();
  const reuseBad: string[] = [];
  for (let round = 0; round < 3; round++) {
    for (const [p, o, l, w] of reCases) {
      const key = p + JSON.stringify(o);
      if (!reused.has(key)) reused.set(key, compilePattern(p, o));
      if (reused.get(key)!.test(l, { steps: 1e6 }) !== w) reuseBad.push(`r${round} ${p} ${JSON.stringify(l)}`);
    }
  }
  const shared = compilePattern("^(ab)+$");
  const seq = ["ababab", "", "abab", "aba", "ab", "ba", "ababab"].map((l) => shared.test(l, { steps: 1e6 }));
  check("one matcher reused across many lines answers as a fresh one does (3 rounds of every case, plus a sequence)",
    reuseBad.length === 0 && JSON.stringify(seq) === JSON.stringify([true, false, true, false, true, false, true]), `${reuseBad.join(" | ")} ${JSON.stringify(seq)}`);
  // start(): pauses at the slice and resumes to the same answer.
  const pm = compilePattern("[a-z]+[0-9]+x");
  const pLine = "abc123 ".repeat(3000) + "abc123x";
  const pB = { steps: 1e9, sinceYield: 0 };
  let pr = pm.start(pLine, pB);
  let pauses = 0;
  while (pr instanceof Paused) { pauses++; pB.sinceYield = 0; pr = pr.resume(); }
  const pRef = compilePattern("[a-z]+[0-9]+x").test(pLine, { steps: 1e9 });
  check(`start() pauses every SLICE_STEPS (${SLICE_STEPS}) and resumes to test()'s answer`, pauses >= 3 && pr === true && pRef === true, `${pauses} pauses, ${pr}`);

  // ── U2 ──
  console.log("\nU2 — getopt");
  const g = (argv: string[], spec: Parameters<typeof getopt>[1]) => {
    const r = getopt(argv, spec);
    return { f: [...r.flags].sort().join(""), v: Object.fromEntries(r.values), p: r.positionals, e: r.error };
  };
  const optCases: Array<[string[], Parameters<typeof getopt>[1], ReturnType<typeof g>]> = [
    [["-in", "x", "f"], { flags: "in" }, { f: "in", v: {}, p: ["x", "f"], e: undefined }],
    [["-n", "5", "f"], { flags: "q", values: "n" }, { f: "", v: { n: "5" }, p: ["f"], e: undefined }],
    [["-n5", "f"], { flags: "q", values: "n" }, { f: "", v: { n: "5" }, p: ["f"], e: undefined }],
    [["-5", "f"], { flags: "q", values: "n", numeric: "n" }, { f: "", v: { n: "5" }, p: ["f"], e: undefined }],
    [["-5"], { flags: "q" }, { f: "", v: {}, p: ["-5"], e: undefined }],
    [["root", "-i", "f"], { flags: "i" }, { f: "i", v: {}, p: ["root", "f"], e: undefined }],
    [["--", "-i"], { flags: "i" }, { f: "", v: {}, p: ["-i"], e: undefined }],
    [["-"], { flags: "i" }, { f: "", v: {}, p: ["-"], e: undefined }],
    [["-iZ"], { flags: "i" }, { f: "i", v: {}, p: [], e: "invalid option -- 'Z'" }],
    [["-n"], { flags: "", values: "n" }, { f: "", v: {}, p: [], e: "option requires an argument -- 'n'" }],
    [["--long"], { flags: "" }, { f: "", v: {}, p: [], e: "unrecognized option '--long'" }],
  ];
  const badOpt = optCases.filter(([a, s, w]) => !eq(g(a, s), w)).map(([a, s]) => `${a.join(" ")} → ${JSON.stringify(g(a, s))}`);
  check(`getopt: ${optCases.length} argv cases`, badOpt.length === 0, badOpt.join(" | "));
  const multi = getopt(["-e", "a", "x", "-eb", "-n", "1", "-n", "2"], { flags: "", values: "en" });
  check("getopt keeps every value of a repeated option in order (all), and the last in values",
    eq(multi.all.get("e"), ["a", "b"]) && multi.values.get("e") === "b" && multi.values.get("n") === "2" && eq(multi.positionals, ["x"]),
    JSON.stringify({ all: Object.fromEntries(multi.all), v: Object.fromEntries(multi.values), p: multi.positionals }));

  // ── U3 ──
  console.log("\nU3 — globMatch");
  const globCases: Array<[string, string, boolean, boolean?]> = [
    ["*.log", "auth.log", true], ["*.log", "auth.log.1", false], ["*.LOG", "auth.log", false], ["*.LOG", "auth.log", true, true],
    ["a?c", "abc", true], ["a?c", "ac", false], ["[ab]*", "beta", true], ["[!ab]*", "beta", false], ["[a-c]x", "bx", true],
    ["*", ".hidden", true], ["*key*", "monkey_keys", true], ["*a*b*c", "aXbYc", true], ["*a*b*c", "aXbY", false],
    ["\\*", "*", true], ["\\*", "a", false], ["[", "[", true], ["", "", true], ["", "a", false],
  ];
  const badGlob = globCases.filter(([p, n, w, ic]) => globMatch(p, n, { ignoreCase: ic === true }) !== w).map(([p, n]) => `${p} ~ ${n}`);
  check(`globMatch: ${globCases.length} cases`, badGlob.length === 0, badGlob.join(" | "));
  t0 = Date.now();
  globMatch("*a*a*a*a*a*a*a*a*b", "a".repeat(5000));
  check("a many-star glob against a long name stays fast (resumes from the last * only)", Date.now() - t0 < 500, `${Date.now() - t0}ms`);

  // ── U4 ──
  console.log("\nU4 — the utilities, over a fake filesystem");
  const fs = fakeFs(TREE);
  type Case = [string, StreamCommand, string[], string[], string[], number];
  const cases: Case[] = [
    // grep
    ["grep: a match", T.grep, ["root", "etc/passwd"], ["root:x:0:0:root:/root:/bin/bash"], [], 0],
    ["grep -c", T.grep, ["-c", "x", "etc/passwd"], ["3"], [], 0],
    ["grep -n", T.grep, ["-n", "alice", "etc/passwd"], ["3:alice:x:1000:1000::/home/alice:/bin/sh"], [], 0],
    ["grep -v", T.grep, ["-v", "root", "etc/passwd"], PASSWD.split("\n").slice(1, 3), [], 0],
    ["grep -i", T.grep, ["-i", "ROOT", "etc/passwd"], ["root:x:0:0:root:/root:/bin/bash"], [], 0],
    ["grep: no match → 1, nothing printed", T.grep, ["zzz", "etc/passwd"], [], [], 1],
    ["grep: a missing file → 2", T.grep, ["root", "nosuch"], [], ["grep: nosuch: No such file or directory"], 2],
    ["grep: several files are prefixed", T.grep, ["gateway", "etc/passwd", "etc/hosts"], ["etc/hosts:10.0.0.5 gateway"], [], 0],
    ["grep -h drops the prefix", T.grep, ["-h", "gateway", "etc/passwd", "etc/hosts"], ["10.0.0.5 gateway"], [], 0],
    ["grep -l", T.grep, ["-l", "root", "etc/passwd", "etc/hosts"], ["etc/passwd"], [], 0],
    ["grep -L", T.grep, ["-L", "root", "etc/passwd", "etc/hosts"], ["etc/hosts"], [], 0],
    ["grep -w", T.grep, ["-w", "key", "home/notes.txt"], ["key"], [], 0],
    ["grep: a regex . matches any character", T.grep, ["gate.ay", "etc/hosts"], ["10.0.0.5 gateway"], [], 0],
    ["grep -F: the same . is literal", T.grep, ["-F", "gate.ay", "etc/hosts"], [], [], 1],
    ["grep -E alternation", T.grep, ["-E", "^(root|alice):", "etc/passwd"], ["root:x:0:0:root:/root:/bin/bash", "alice:x:1000:1000::/home/alice:/bin/sh"], [], 0],
    ["grep -e for a pattern starting with -", T.grep, ["-e", "--flag", "home/notes.txt"], ["--flag"], [], 0],
    // Code review 2026-12-24: each -e replaced the last, so this printed only alice.
    ["grep -e a -e b: a line matching EITHER is selected", T.grep, ["-e", "^root", "-e", "^alice", "etc/passwd"], ["root:x:0:0:root:/root:/bin/bash", "alice:x:1000:1000::/home/alice:/bin/sh"], [], 0],
    ["grep -F -e -e: every -e literal, any may match; with -e the operand is a FILE", T.grep, ["-F", "-e", "10.0.0.5", "-e", "127.0", "etc/hosts"], ["127.0.0.1 localhost", "10.0.0.5 gateway"], [], 0],
    ["grep -v -e -e: a line is kept only when NO pattern matches", T.grep, ["-v", "-e", "root", "-e", "alice", "etc/passwd"], ["daemon:x:1:1::/usr/sbin:/usr/sbin/nologin"], [], 0],
    ["grep -q: silent, 0 on a match even after an error", T.grep, ["-q", "root", "nosuch", "etc/passwd"], [], ["grep: nosuch: No such file or directory"], 0],
    ["grep -r: walks, prefixes, skips encrypted (counted once), reports a locked dir",
      T.grep, ["-r", "password", "var"],
      ["var/log/auth.log:Dec 24 10:01 sshd: Failed password for root from 10.0.0.9", "var/log/auth.log:Dec 24 10:02 sshd: Accepted password for alice from 10.0.0.7"],
      ["grep: var/locked: Permission denied", "grep: 1 encrypted file skipped — crack to search it"], 2],
    ["grep -r without an operand searches . (hidden files too)", T.grep, ["-rl", "key"], ["./home/notes.txt", "./.hidden"],
      ["grep: ./var/locked: Permission denied", "grep: 1 encrypted file skipped — crack to search it"], 2],
    ["grep -s silences file errors (the status still says so)", T.grep, ["-rls", "key", "."], ["./home/notes.txt", "./.hidden"], [], 2],
    ["grep -r on a clean tree → 0", T.grep, ["-r", "gateway", "etc"], ["etc/hosts:10.0.0.5 gateway"], [], 0],
    // Code review 2026-12-24: -r alone forced a name prefix; GNU grep shows
    // names for a walked directory or several operands, not for one file.
    ["grep -r on one regular file: no name prefix", T.grep, ["-r", "root", "etc/passwd"], ["root:x:0:0:root:/root:/bin/bash"], [], 0],
    ["grep -rH on one file: the prefix on request", T.grep, ["-rH", "root", "etc/passwd"], ["etc/passwd:root:x:0:0:root:/root:/bin/bash"], [], 0],
    ["grep -rh on a directory: no prefix on request", T.grep, ["-rh", "gateway", "etc"], ["10.0.0.5 gateway"], [], 0],
    // -l stopped at the first hit, so -c printed `name:1` beside the name.
    ["grep -lc: -l wins, names only", T.grep, ["-lc", "x", "etc/passwd", "etc/hosts"], ["etc/passwd"], [], 0],
    ["grep -Lc: -L wins, names only", T.grep, ["-Lc", "x", "etc/passwd", "etc/hosts"], ["etc/hosts"], [], 0],
    ["grep: a directory without -r", T.grep, ["x", "etc"], [], ["grep: etc: Is a directory"], 2],
    ["grep: a malformed pattern → 2", T.grep, ["(", "etc/passwd"], [], ["grep: unmatched ( or \\("], 2],
    ["grep: no file and nothing piped in → usage, 2", T.grep, ["root"], [], ["grep: no file given", "usage: grep [-icvnlLrwFHhsq] [-e PATTERN] PATTERN [FILE...]"], 2],
    ["grep: an unknown option → 2", T.grep, ["-Z", "x", "f"], [], ["grep: invalid option -- 'Z'", "usage: grep [-icvnlLrwFHhsq] [-e PATTERN] PATTERN [FILE...]"], 2],
    // wc
    ["wc: lines, words, characters", T.wc, ["etc/passwd"], ["  3   3 113 etc/passwd"], [], 0],
    ["wc -l: one count, no padding", T.wc, ["-l", "etc/passwd"], ["3 etc/passwd"], [], 0],
    ["wc -l: several files and a total", T.wc, ["-l", "etc/passwd", "etc/hosts"], ["3 etc/passwd", "2 etc/hosts", "5 total"], [], 0],
    ["wc -w on a file without a final newline", T.wc, ["-w", "var/log/auth.log"], ["26 var/log/auth.log"], [], 0],
    ["wc: a missing file → 1", T.wc, ["-l", "nosuch"], [], ["wc: nosuch: No such file or directory"], 1],
    // head
    ["head: 10 by default", T.head, ["lines.txt"], range(1, 10), [], 0],
    ["head -n 3", T.head, ["-n", "3", "lines.txt"], range(1, 3), [], 0],
    ["head -3", T.head, ["-3", "lines.txt"], range(1, 3), [], 0],
    ["head -n3", T.head, ["-n3", "lines.txt"], range(1, 3), [], 0],
    ["head -n 0", T.head, ["-n", "0", "lines.txt"], [], [], 0],
    ["head -n -12: all but the last 12", T.head, ["-n", "-12", "lines.txt"], range(1, 3), [], 0],
    // Number("-0") >= 0 took the print-nothing branch (code review, 2026-12-24).
    ["head -n -0: all but the last 0 — the whole file", T.head, ["-n", "-0", "lines.txt"], range(1, 15), [], 0],
    ["head: several files get headers", T.head, ["-n", "1", "etc/hosts", "etc/passwd"], ["==> etc/hosts <==", "127.0.0.1 localhost", "", "==> etc/passwd <==", "root:x:0:0:root:/root:/bin/bash"], [], 0],
    ["head: a bad count", T.head, ["-n", "x", "lines.txt"], [], ["head: invalid number of lines: 'x'", "usage: head [-n N] FILE..."], 1],
    ["head: a directory → 1", T.head, ["etc"], [], ["head: etc: Is a directory"], 1],
    // tail
    ["tail: 10 by default", T.tail, ["lines.txt"], range(6, 15), [], 0],
    ["tail -n 2", T.tail, ["-n", "2", "lines.txt"], range(14, 15), [], 0],
    ["tail -3", T.tail, ["-3", "lines.txt"], range(13, 15), [], 0],
    ["tail -n +14: from line 14", T.tail, ["-n", "+14", "lines.txt"], range(14, 15), [], 0],
    ["tail -n 0", T.tail, ["-n", "0", "lines.txt"], [], [], 0],
    // sort
    ["sort: byte order", T.sort, ["nums.txt"], ["-1", "10", "100", "9", "9"], [], 0],
    ["sort -n", T.sort, ["-n", "nums.txt"], ["-1", "9", "9", "10", "100"], [], 0],
    ["sort -rn", T.sort, ["-rn", "nums.txt"], ["100", "10", "9", "9", "-1"], [], 0],
    ["sort -nu", T.sort, ["-nu", "nums.txt"], ["-1", "9", "10", "100"], [], 0],
    ["sort: uppercase first (C order)", T.sort, ["dup.txt"], ["A", "a", "a", "a", "b"], [], 0],
    ["sort -f: equal folded keys fall back to the whole line", T.sort, ["-f", "dup.txt"], ["A", "a", "a", "a", "b"], [], 0],
    ["sort -fu: the first of each folded key", T.sort, ["-fu", "dup.txt"], ["a", "b"], [], 0],
    ["sort -t : -k 3,3 -rn: by uid, descending", T.sort, ["-t", ":", "-k", "3,3", "-rn", "etc/passwd"], [PASSWD.split("\n")[2], PASSWD.split("\n")[1], PASSWD.split("\n")[0]] as string[], [], 0],
    ["sort: a bad key → 2", T.sort, ["-k", "x", "nums.txt"], [], ["sort: invalid key 'x'", "usage: sort [-rnuf] [-k N[,M]] [-t SEP] FILE..."], 2],
    ["sort: a missing file → 2, no output", T.sort, ["nums.txt", "nosuch"], [], ["sort: nosuch: No such file or directory"], 2],
    // uniq
    ["uniq: adjacent repeats", T.uniq, ["dup.txt"], ["a", "b", "A", "a"], [], 0],
    ["uniq -c", T.uniq, ["-c", "dup.txt"], ["      2 a", "      1 b", "      1 A", "      1 a"], [], 0],
    ["uniq -d", T.uniq, ["-d", "dup.txt"], ["a"], [], 0],
    ["uniq -u", T.uniq, ["-u", "dup.txt"], ["b", "A", "a"], [], 0],
    ["uniq -i", T.uniq, ["-i", "dup.txt"], ["a", "b", "A"], [], 0],
    ["uniq: a second operand is refused (it would be an output file)", T.uniq, ["dup.txt", "out"], [], ["uniq: extra operand 'out'", "usage: uniq [-cdui] FILE"], 1],
    // find
    ["find: a directory, pre-order", T.find, ["etc"], ["etc", "etc/hosts", "etc/passwd"], [], 0],
    ["find . -maxdepth 1 (hidden entries included)", T.find, [".", "-maxdepth", "1"], [".", "./etc", "./home", "./var", "./.hidden", "./dup.txt", "./lines.txt", "./nums.txt"], [], 0],
    ["find -name", T.find, [".", "-name", "*.txt"], ["./home/notes.txt", "./dup.txt", "./lines.txt", "./nums.txt"],
      ["find: './var/locked': Permission denied"], 1],
    ["find -type d: a locked dir is printed, then reported", T.find, ["/", "-type", "d"], ["/", "/etc", "/home", "/var", "/var/locked", "/var/log"], ["find: '/var/locked': Permission denied"], 1],
    ["find -iname", T.find, ["var", "-iname", "*.LOG"], ["var/log/auth.log"], ["find: 'var/locked': Permission denied"], 1],
    ["find -mindepth 2 -maxdepth 2", T.find, [".", "-mindepth", "2", "-maxdepth", "2", "-type", "d"], ["./var/locked", "./var/log"], [], 0],
    ["find: a file as the start", T.find, ["etc/passwd"], ["etc/passwd"], [], 0],
    ["find: a missing start", T.find, ["nosuch"], [], ["find: 'nosuch': No such file or directory"], 1],
    ["find: an unknown predicate", T.find, [".", "-bogus", "x"], [], ["find: unknown predicate '-bogus'", "usage: find [PATH...] [-name GLOB] [-iname GLOB] [-type f|d] [-maxdepth N] [-mindepth N]"], 1],
    ["find: a predicate without its argument", T.find, [".", "-name"], [], ["find: missing argument to '-name'", "usage: find [PATH...] [-name GLOB] [-iname GLOB] [-type f|d] [-maxdepth N] [-mindepth N]"], 1],
    ["find: a path after the expression", T.find, [".", "-type", "f", "x"], [], ["find: paths must precede expression: 'x'", "usage: find [PATH...] [-name GLOB] [-iname GLOB] [-type f|d] [-maxdepth N] [-mindepth N]"], 1],
  ];
  for (const [what, cmd, argv, wantOut, wantErr, wantCode] of cases) {
    const r = await run(cmd, argv, fs);
    const ok = eq(r.out, wantOut) && eq(r.err, wantErr) && r.code === wantCode;
    check(`${what}  (${cmd.name} ${argv.join(" ")})`, ok, ok ? "" : JSON.stringify(r));
  }
  // Code review 2026-12-24: splitLines drops a CRLF file's \r, and wc -c lost
  // a character a line ("a\r\nb\r\n" counted 4).
  const crlf = await run(T.wc, ["crlf.txt"], fakeFs(dir({ "crlf.txt": file("a b\r\nc\r\n") })));
  const crlfHead = await run(T.head, ["crlf.txt"], fakeFs(dir({ "crlf.txt": file("a b\r\nc\r\n") })));
  check("wc counts a CRLF file's characters as stored (\r included), and its lines and words as shown; other commands still drop the \r",
    eq(crlf.out, ["2 3 8 crlf.txt"]) && eq(crlfHead.out, ["a b", "c"]), JSON.stringify([crlf.out, crlfHead.out]));
  // Code review 2026-12-24 (fourth): every line was charged a newline, so a
  // file without a final one counted one character too many ("abc" → 4).
  const exactFs = fakeFs(dir({ "abc": file("abc"), "two": file("a\nbc"), "blank": file("\n\n"), "empty": file(""), "crlfnoend": file("x\r\ny") }));
  const exact = await Promise.all(["abc", "two", "blank", "empty", "crlfnoend"].map(async (n) => (await run(T.wc, [n], exactFs)).out[0]));
  check("wc counts characters exactly as stored: a last line without a newline adds none (GNU: abc → 3)",
    eq(exact, ["1 1 3 abc", "2 2 4 two", "2 0 2 blank", "0 0 0 empty", "2 2 4 crlfnoend"]), JSON.stringify(exact));
  // Decision A: grep tells the filesystem which reads a walk made.
  const walkLog: Array<[string, boolean]> = [];
  const logFs: ShellFs = { ...fs, readText: (p, o) => { walkLog.push([p, o?.walked === true]); return fs.readText(p, o); } };
  await run(T.grep, ["-r", "zzz", "etc", "home/notes.txt"], logFs);
  check("grep -r marks the files its walk reaches as walked, and a file named on the command line as not",
    eq(walkLog, [["/etc/hosts", true], ["/etc/passwd", true], ["/home/notes.txt", false]]), JSON.stringify(walkLog));
  const cwdFs = fakeFs(TREE, "/home");
  const rel = await run(T.find, ["..", "-maxdepth", "1", "-name", "e*"], cwdFs);
  check("relative paths resolve against the cwd: find .. from /home", eq(rel.out, ["../etc"]) && rel.code === 0, JSON.stringify(rel));

  const many: Record<string, FakeNode> = {};
  for (let i = 0; i < T.GREP_MAX_FILES + 5; i++) many[`f${String(i).padStart(3, "0")}`] = file("x");
  const capRun = await run(T.grep, ["-rc", "x", "many"], fakeFs(dir({ many: dir(many) })));
  check(`grep -r stops after GREP_MAX_FILES (${T.GREP_MAX_FILES}) reads, and says so (2)`,
    capRun.out.length === T.GREP_MAX_FILES && eq(capRun.err, [`grep: stopped after ${T.GREP_MAX_FILES} files`]) && capRun.code === 2,
    `${capRun.out.length} lines, ${JSON.stringify(capRun.err)}, ${capRun.code}`);
  const wide: Record<string, FakeNode> = {};
  for (let i = 0; i < T.WALK_MAX_DIRS + 5; i++) wide[`d${String(i).padStart(3, "0")}`] = dir({});
  const wideFs = fakeFs(dir({ wide: dir(wide) }));
  const walkCap = await run(T.find, ["wide"], wideFs);
  check(`find stops after listing WALK_MAX_DIRS (${T.WALK_MAX_DIRS}) directories, and says so (1)`,
    walkCap.code === 1 && eq(walkCap.err, [`find: stopped after listing ${T.WALK_MAX_DIRS} directories`]) && walkCap.out.length <= T.WALK_MAX_DIRS + 1,
    `${walkCap.out.length} printed, ${JSON.stringify(walkCap.err)}`);

  // A pattern whose NFA keeps several threads live, over ~12M characters: the
  // whole-command budget must stop it, with a message, well before it is done.
  const heavy = fakeFs(dir({ big: file(("ab".repeat(1500) + "\n").repeat(4000)) }));
  t0 = Date.now();
  // A throw must become a FAIL line, not a crash that prints no verdict.
  const budgetRun = await run(T.grep, ["(a|b)*c", "big"], heavy).catch((e) => ({ code: -1, out: [] as string[], err: [String(e)] }));
  const budgetMs = Date.now() - t0;
  check("grep's MATCH_BUDGET stops an expensive search with a message (2), in bounded time",
    budgetRun.code === 2 && budgetRun.err.length === 1 && /too expensive/.test(budgetRun.err[0]!) && budgetMs < 15000, `${budgetMs}ms ${JSON.stringify(budgetRun.err)}`);

  // The review's attack, through grep itself: a 30k-char line under a pattern
  // whose cost is all epsilon closure. Before: charged 2 per position, never
  // exhausted, ~90M state visits in ONE synchronous call (seconds of a frozen
  // server). Now: the budget ends it, and the event loop is never held long.
  const closureFs = fakeFs(dir({ one: file("ab ".repeat(10000) + "\n") }));
  let maxLag = 0;
  let lastTick = Date.now();
  let ticking = true;
  const tick = () => {
    const now = Date.now();
    maxLag = Math.max(maxLag, now - lastTick);
    lastTick = now;
    if (ticking) setImmediate(tick);
  };
  setImmediate(tick);
  t0 = Date.now();
  const closureRun = await run(T.grep, ["((\\b|\\B){250}){4}x", "one"], closureFs).catch((e) => ({ code: -1, out: [] as string[], err: [String(e)] }));
  const closureMs = Date.now() - t0;
  // Let the pending tick run before reading maxLag: a grep that never yields
  // finishes before the FIRST tick fires, and reading maxLag then saw 0 — the
  // control that replaced start() with test() stayed green that way.
  await new Promise((r) => setImmediate(r));
  ticking = false;
  check("grep on the review's attack: stopped by the budget, never holding the event loop over 150ms",
    closureRun.code === 2 && /too expensive/.test(closureRun.err.join(" ")) && maxLag < 150 && closureMs < 5000,
    `${closureMs}ms total, longest hold ${maxLag}ms, ${JSON.stringify(closureRun.err)}`);

  // ── U5 ──
  console.log("\nU5 — streams");
  let produced = 0, closed = false;
  async function* endless() {
    try { for (;;) { produced++; yield `l${produced}`; } } finally { closed = true; }
  }
  const h = await run(T.head, ["-n", "2"], fs, endless());
  check("head on an endless stdin: two lines, and it stops reading (the producer is closed)", eq(h.out, ["l1", "l2"]) && h.code === 0 && closed && produced === 2, `${produced} produced, closed=${closed}`);
  async function* lines(...ls: string[]) { yield* ls; }
  const gs = await run(T.grep, ["b"], fs, lines("a", "b", "c"));
  check("grep reads stdin when no file is given", eq(gs.out, ["b"]) && gs.code === 0);
  const ws = await run(T.wc, ["-l"], fs, lines("a", "b", "c"));
  check("wc -l on stdin: a count with no name", eq(ws.out, ["3"]));
  const wcs = await run(T.wc, [], fs, lines("ab", "c"));
  check("wc on stdin: each piped line is a whole line, so it counts its newline (ab⏎c⏎ = 5 chars)", eq(wcs.out, ["2 2 5"]), JSON.stringify(wcs.out));
  const ss = await run(T.sort, ["-r"], fs, lines("a", "c", "b"));
  check("sort on stdin", eq(ss.out, ["c", "b", "a"]));
  const mixed = await run(T.head, ["-n", "1", "-", "etc/hosts"], fs, lines("piped"));
  check("`-` names stdin among files", eq(mixed.out, ["==> standard input <==", "piped", "", "==> etc/hosts <==", "127.0.0.1 localhost"]), JSON.stringify(mixed.out));
  const dash = await run(T.head, ["-"], fs);
  check("`-` with nothing piped in is an error, not a hang", eq(dash.err, ["head: -: nothing is piped in"]) && dash.code === 1);
  const ac = new AbortController();
  ac.abort();
  const aborted = await Promise.all([run(T.grep, ["x", "lines.txt"], fs, null, ac.signal), run(T.find, ["."], fs, null, ac.signal), run(T.sort, ["nums.txt"], fs, null, ac.signal)]);
  check("an aborted signal (Ctrl+C) ends a command with 130", aborted.every((r) => r.code === 130), aborted.map((r) => r.code).join(","));

  const bigFs = fakeFs(dir({ big: file(range(1, MAX_OUTPUT_LINES + 500).join("\n")) }));
  const capped = await runStandalone(T.head, ["-n", String(MAX_OUTPUT_LINES + 1000), "big"], bigFs);
  const cappedLines = String(capped.output).split("\n");
  check(`runStandalone caps output at MAX_OUTPUT_LINES (${MAX_OUTPUT_LINES}) and says how much it hid`,
    cappedLines.length === MAX_OUTPUT_LINES + 1 && cappedLines[MAX_OUTPUT_LINES] === "[500 more lines not shown]" && capped.success && capped.exitCode === 0);
  // Code review 2026-12-24 (second): past the cap, stderr was dropped and
  // counted as hidden output, so the diagnostics that end a search cut short
  // vanished. stderr passes the cap now, up to STDERR_RESERVE rows.
  const errFs = fakeFs(dir({ big: file(range(1, MAX_OUTPUT_LINES + 500).map((n) => `x${n}`).join("\n")) }));
  const pastCap = await runStandalone(T.grep, ["x", "big", "nosuch"], errFs);
  const pastLines = String(pastCap.output).split("\n");
  check("a diagnostic written after the cap is still shown and marked stderr; the hidden-lines trailer counts only what was hidden",
    pastLines.length === MAX_OUTPUT_LINES + 2 && pastLines[MAX_OUTPUT_LINES] === "grep: nosuch: No such file or directory"
      && eq(pastCap.stderrLines, [MAX_OUTPUT_LINES]) && pastLines.at(-1) === "[500 more lines not shown]" && pastCap.exitCode === 2,
    JSON.stringify([pastLines.length, pastLines.slice(MAX_OUTPUT_LINES), pastCap.stderrLines]));
  const missing = range(1, STDERR_RESERVE + 10).map((n) => `missing${n}`);
  const flood = await runStandalone(T.grep, ["x", "big", ...missing], errFs);
  const floodLines = String(flood.output).split("\n");
  check(`…but stderr past the cap is bounded too: STDERR_RESERVE (${STDERR_RESERVE}) rows, the rest counted as hidden`,
    floodLines.length === MAX_OUTPUT_LINES + STDERR_RESERVE + 1 && flood.stderrLines?.length === STDERR_RESERVE && floodLines.at(-1) === "[510 more lines not shown]",
    JSON.stringify([floodLines.length, flood.stderrLines?.length, floodLines.at(-1)]));
  // The literal re-pricing, end to end: three plain words over a grep -r at
  // the file cap, 300 lines of 40 chars each, fit the budget. At NFA rates
  // they cost ~11.7M steps against 5M and failed "pattern too expensive".
  const logTree: Record<string, FakeNode> = {};
  const logBody = range(1, 300).map((n) => `2026-12-24 10:00:${String(Number(n) % 60).padStart(2, "0")} sshd: session opened`.padEnd(40, ".")).join("\n");
  for (let i = 0; i < T.GREP_MAX_FILES; i++) logTree[`l${String(i).padStart(3, "0")}`] = file(logBody);
  const logRun = await runStandalone(T.grep, ["-rc", "-e", "password", "-e", "key", "-e", "token", "logs"], fakeFs(dir({ logs: dir(logTree) })));
  check(`plain words: grep -r -e a -e b -e c over ${T.GREP_MAX_FILES} files of 300 lines fits MATCH_BUDGET (no "too expensive")`,
    logRun.exitCode === 1 && !String(logRun.output).includes("too expensive"), `${logRun.exitCode}: ${String(logRun.output).split("\n").slice(-1)[0]}`);
  const noMatch = await runStandalone(T.grep, ["zzz", "etc/passwd"], fs);
  const trouble = await runStandalone(T.grep, ["zzz", "nosuch"], fs);
  check("runStandalone carries the exit code: no match = 1, trouble = 2 (both unsuccessful)",
    noMatch.exitCode === 1 && !noMatch.success && noMatch.output === "" && trouble.exitCode === 2 && !trouble.success,
    `${noMatch.exitCode} / ${trouble.exitCode}`);
  // Code review 2026-12-24: the signal was a fresh AbortController nothing
  // could fire. A grep -r over slow reads must now stop at the time limit.
  const slowTree: Record<string, FakeNode> = {};
  for (let i = 0; i < 40; i++) slowTree[`f${String(i).padStart(2, "0")}`] = file("needle\n");
  const slowBase = fakeFs(dir({ slow: dir(slowTree) }));
  const slowFs: ShellFs = { ...slowBase, readText: async (p) => { await new Promise((r) => setTimeout(r, 25)); return slowBase.readText(p); } };
  t0 = Date.now();
  const timed = await runStandalone(T.grep, ["-rc", "needle", "slow"], slowFs, { timeLimitMs: 300 });
  const timedMs = Date.now() - t0;
  const timedLines = String(timed.output).split("\n");
  check("runStandalone's time limit stops a slow grep -r: exit 124, says so last, stops early (not all 40 files)",
    timed.exitCode === EXIT_TIMED_OUT && !timed.success && timedLines.at(-1) === "grep: stopped after 0.3s (time limit)" && timedLines.length < 40 && timedMs < 1500,
    `${timed.exitCode} in ${timedMs}ms, ${timedLines.length} lines, last: ${timedLines.at(-1)}`);
  const quick = await runStandalone(T.grep, ["root", "etc/passwd"], fs, { timeLimitMs: 300 });
  await new Promise((r) => setTimeout(r, 350));
  check("…and a command that finishes in time is untouched (no message, its own exit code)", quick.exitCode === 0 && quick.output === "root:x:0:0:root:/root:/bin/bash");
  const interleave = await runStandalone(T.grep, ["root", "nosuch", "etc/passwd"], fs);
  check("runStandalone marks which rows are stderr (the missing file), and none for a plain no-match",
    eq(interleave.stderrLines, [0]) && eq(noMatch.stderrLines, []) && eq(timed.stderrLines, [timedLines.length - 1]),
    JSON.stringify([interleave.stderrLines, noMatch.stderrLines, timed.stderrLines]));
  const { remapLineIndices } = await import("../src/services/commandModules/outputFormatter");
  const wrapBefore = ["short", "x ".repeat(60).trim(), "err", "╔" + "═".repeat(90)];
  check("remapLineIndices follows a word-wrap: a wrapped row keeps its mark on every piece, later rows shift, box rows stay whole",
    eq(remapLineIndices(wrapBefore, [1, 2, 3], 50), [1, 2, 3, 4, 5]) && eq(remapLineIndices(wrapBefore, [0], 50), [0]) && eq(remapLineIndices(wrapBefore, [9], 50), []),
    JSON.stringify(remapLineIndices(wrapBefore, [1, 2, 3], 50)));
  check("runStandalone interleaves stderr with stdout in order written", interleave.output === "grep: nosuch: No such file or directory\netc/passwd:root:x:0:0:root:/root:/bin/bash", String(interleave.output).replace(/\n/g, "⏎"));

  // ── U6 ──
  console.log("\nU6 — wiring");
  const { createAllModules } = await import("../src/services/commandModules/registry");
  const owners = new Map<string, string[]>();
  for (const m of createAllModules()) for (const c of m.commands) owners.set(c, [...(owners.get(c) ?? []), m.category]);
  const names = Object.keys(T.TEXT_COMMANDS);
  check("each of the seven names is owned by exactly one module, category text", names.length === 7 && names.every((n) => eq(owners.get(n), ["text"])),
    names.map((n) => `${n}:${owners.get(n)?.join("+")}`).join(" "));
  const { argKindAt } = await import("../src/services/shellCompletion");
  const kind = (line: string) => { const c = cursorContext(line, line.length); return c ? argKindAt(c) : null; };
  const kinds = { "grep ": kind("grep "), "grep x ": kind("grep x "), "grep -i x ": kind("grep -i x "), "find ": kind("find "), "find . -name ": kind("find . -name "), "head -n 5 ": kind("head -n 5 "), "uniq a ": kind("uniq a ") };
  check("completion: grep's pattern is not a path, its files are; find completes its start dir only",
    eq(kinds, { "grep ": null, "grep x ": "path", "grep -i x ": "path", "find ": "dir", "find . -name ": null, "head -n 5 ": "path", "uniq a ": null }), JSON.stringify(kinds));
  // Code review 2026-12-24: the word after a value option was completed as a
  // path — `find -name <Tab>` became `find -name logs/`, `head -n <Tab>` a file.
  const valueLines = ["find -name ", "find -iname ", "find -type ", "find -maxdepth ", "find -mindepth ", "head -n ", "tail -n ", "sort -k ", "sort -t ", "grep -e "];
  const valueKinds = Object.fromEntries(valueLines.map((l) => [l, kind(l)]));
  const afterValue = { "head -n 5 f": kind("head -n 5 f"), "grep -e pat ": kind("grep -e pat "), "sort -k 2 ": kind("sort -k 2 "), "head -n5 ": kind("head -n5 ") };
  check("completion: the word after a value option (find -name/-type/…, head -n, sort -k, grep -e) is not a path; the word after its value is",
    valueLines.every((l) => valueKinds[l] === null) && eq(afterValue, { "head -n 5 f": "path", "grep -e pat ": "path", "sort -k 2 ": "path", "head -n5 ": "path" }),
    JSON.stringify({ ...valueKinds, ...afterValue }));
  // After `--` the word before is an operand, not an option: `grep -- -e <Tab>`
  // searches for "-e", so the next word is a file (code review, 2026-12-24).
  const dashed = { "grep -- -e ": kind("grep -- -e "), "head -- -n ": kind("head -- -n "), "grep -e ": kind("grep -e ") };
  check("completion: after --, a value option's name is an operand, so the next word completes as a path",
    eq(dashed, { "grep -- -e ": "path", "head -- -n ": "path", "grep -e ": null }), JSON.stringify(dashed));
  // Code review 2026-12-24 (fourth): a value option clustered after flags was
  // missed (`sort -rk <Tab>` offered files), and a pattern attached to -e was
  // counted as no pattern (`grep -epat <Tab>` completed nothing). Completion
  // now parses with each command's own getopt spec.
  const clustered = Object.fromEntries(["head -qn ", "tail -vn ", "sort -rk ", "sort -nt ", "grep -ie ", "grep -rie "].map((l) => [l, kind(l)]));
  const attached = Object.fromEntries(["grep -epat ", "grep -iepat ", "grep -epat a ", "grep -e pat -e q ", "sort -rk2 ", "head -qn5 ", "head -5 ", "grep -ie pat ", "grep -i pat "].map((l) => [l, kind(l)]));
  check("completion: a value option clustered after flags (head -qn, sort -rk, grep -ie) is waiting for its value, not a path",
    Object.values(clustered).every((k) => k === null), JSON.stringify(clustered));
  check("completion: a pattern given through -e (attached or not) leaves every positional a file; attached values are not positionals",
    Object.values(attached).every((k) => k === "path"), JSON.stringify(attached));
  const termFile = `${root}client/src/components/Terminal.svelte`;
  const term = stripComments(readFileSync(termFile, "utf8"), termFile);
  const known = /const KNOWN_COMMANDS = \[([\s\S]*?)\];/.exec(term)?.[1] ?? "";
  check("the client's command list has all seven (Tab completes their names)", names.every((n) => known.includes(`"${n}"`)), names.filter((n) => !known.includes(`"${n}"`)).join(" ") || "all");

  check("client: a failure with no output (grep, no match) draws nothing and makes no error sound",
    /const silentFailure = !result\.success && resultOutput === "";/.test(term)
      && /if \(silentFailure\) \{\s*\} else if \(stderrRows\)/.test(term)
      && /else if \(wroteError && !silentFailure\) \{\s*sound\.error\(\);/.test(term));
  // Found in the browser 2026-12-24: the input line's prompt was {getPrompt()},
  // which Svelte's legacy markup never re-evaluates; and a suggestion was
  // never cleared, so `TAB handshake.ack` outlived the handshake.
  check("client: the input prompt is reactive (follows connect and cd), not a function call in markup",
    /\$: inputPrompt = `\$\{username\}@\$\{currentServer\}:\$\{currentDir\}\$`;/.test(term) && /<span class="prompt" aria-hidden="true">\{inputPrompt\}<\/span>/.test(term)
      && !/<span class="prompt"[^>]*>\{getPrompt\(\)\}/.test(term));
  check("client: running a command spends the pending suggestion",
    /sound\.submit\(\);\s*suggestedCommand = "";/.test(term));
  // Code review 2026-12-24: `grep -c x f` with no match printed a red "0"
  // with the error beep, and `grep x a missing` painted a's matches red.
  check("client: with stderrLines, rows are coloured one by one (stderr red, the rest plain) and only stderr beeps",
    /const stderrRows = Array\.isArray\(result\.stderrLines\) \? new Set\(result\.stderrLines\) : null;/.test(term)
      && /const type: OutputLine\["type"\] = stderrRows\.has\(i\) \? "error" : "output";/.test(term)
      && /const wroteError = stderrRows \? stderrRows\.size > 0 : !result\.success;/.test(term)
      && /for \(const seg of segments\) \{[\s\S]{0,400}addOutputWithTypewriter\(seg\.text, seg\.type, renderSpeed\)/.test(term));

  // ── U7 / U8 need the container ──
  const { setupContainer, getService } = await import("../src/di/container");
  const TOKENS = await import("../src/di/tokens");
  const { Server: SocketIOServer } = await import("socket.io");
  const loggerMod: any = await import("../src/logger");
  setupContainer(new SocketIOServer() as any, prisma as any, (loggerMod.default ?? loggerMod) as any);
  getService<any>(TOKENS.MISSION_GENERATOR_SERVICE).stopMidnightScheduler?.();
  // U8 compares against the REAL fileService, so grab it before U7 stubs anything.
  const realFileService = getService<any>(TOKENS.FILE_SERVICE);

  console.log("\nU7 — a utility shows exactly what cat shows (in-process, stubbed services)");
  const { container } = await import("tsyringe");
  let censorDown = false;
  /** Down only for text matching this: the filter failing on the reward notices alone. */
  let censorFailOn: RegExp | null = null;
  container.register(TOKENS.CENSORSHIP_SERVICE, { useValue: {
    ensureRulesLoaded: async () => {},
    filterAndAlert: async (text: string) => {
      if (censorDown || censorFailOn?.test(text)) throw new Error("censorship down");
      return text.replace(/FORBIDDEN/g, "[CENSORED]");
    },
  } });
  const discoveries: any[] = [];
  let conquests = 0;
  // The reward services answer "nothing earned" until a check switches them on
  // (`rewarding`), so the parity checks above compare text alone.
  let rewarding = false;
  let fragmentCalls = 0;
  container.register(TOKENS.DARKNET_DISCOVERY_SERVICE, { useValue: { checkDiscoveryTrigger: async (_u: string, t: any) => { discoveries.push(t); return rewarding; } } });
  container.register(TOKENS.DARKNET_DUNGEON_SERVICE, { useValue: { conquerVault: async () => { conquests++; return rewarding ? { conquered: true, reward: { type: "credit_cache" } } : { conquered: false }; } } });
  container.register(TOKENS.KEY_FRAGMENT_SERVICE, { useValue: { checkServerFragment: async () => { fragmentCalls++; return rewarding ? { claimed: false, currentHolder: "FORBIDDEN_crew" } : { claimed: false }; } } });

  const INTEL = "Contact AIDA via agent@corp.example\nthe FORBIDDEN word\nnothing here\n";
  const listCalls: Array<{ path: string; user: string; hidden: string | undefined; extra: unknown }> = [];
  const files: Record<string, string> = { "/data/intel.txt": INTEL, "/data/.aida_probe": "hi", "/vault_payload.enc": "payload", "/data/keys.txt": "KEY-7731 opens 10.0.0.9" };
  /** What each read asked readFile for: `earns: false` is a read the player did not aim at. */
  const readOpts: Array<{ path: string; earns: boolean | undefined }> = [];
  /** Files whose read was credited (fileService.creditRead): what the player was shown. */
  const credited: string[] = [];
  let rootListed = false; // `/` lists /data and the vault payload once a check switches it on
  const stubFileService = {
    readFile: async (_s: string, _u: string, path: string, _key?: string, opts?: { earns?: boolean }) => {
      readOpts.push({ path, earns: opts?.earns });
      return path in files
        ? { success: true, data: { content: files[path], credit: { id: path, name: path, isEncrypted: false, isHidden: false, size: files[path]!.length } } }
        : { success: false, message: `File not found: ${path}`, error: "NOT_FOUND" };
    },
    creditRead: async (_u: string, _s: string, credit: { id: string }) => { credited.push(credit.id); },
    listDirectory: async (_s: string, user: string, path: string, hidden?: string, extra?: unknown) => {
      listCalls.push({ path, user, hidden, extra });
      const entries = path === "/data" ? [{ name: ".aida_probe", type: "file" }, { name: "intel.txt", type: "file" }]
        : path === "/" && rootListed ? [{ name: "data", type: "directory" }, { name: "vault_payload.enc", type: "file" }] : [];
      return { success: true, data: { entries } };
    },
    statPath: async (_s: string, _u: string, path: string) =>
      path === "/data" || (path === "/" && rootListed) ? { success: true, data: { isDirectory: true } }
        : path in files ? { success: true, data: { isDirectory: false } } : { success: false, message: "x", error: "NOT_FOUND" },
    scanForAccessKeys: async (raw: string) => (rewarding && raw.includes("KEY-") ? ["10.0.0.9"] : []),
  };
  const session: any = { userId: "u7", currentServerId: "srv-remote", homeServerId: "srv-home", currentDirectory: "/data" };
  const ctx: any = {
    userId: "u7", role: "player", terminalWidth: 120, commandHistory: new Map(), modules: [],
    fileService: stubFileService,
    gameStateManager: { getSession: () => session },
    playerProgress: { get: async () => ({ cryptography: 0 }) },
  };
  const { SystemCommandsModule } = await import("../src/services/commandModules/systemCommands");
  const { TextCommandsModule } = await import("../src/services/commandModules/textCommands");
  const sys = new SystemCommandsModule();
  const text = new TextCommandsModule();
  // As the processor shows a command typed on its own: what a read earned
  // (`notices`, kept apart since step 5 so a pipe never carries it) after
  // the output — foldNotices is the processor's own call.
  const { foldNotices } = await import("../src/services/commandModules/fileView");
  const exec = async (mod: any, command: string, args: string[]): Promise<any> =>
    foldNotices(await mod.execute({ id: "c", userId: "u7", command, args, timestamp: new Date(), rawInput: [command, ...args].join(" ") }, ctx));

  // `cat` returns the text as stored, final newline included (exactOutput);
  // the utilities print LINES. On the screen (foldNotices, as `exec` folds)
  // cat drops that one final "\n", so the two must then be identical.
  const execRaw = async (mod: any, command: string, args: string[]): Promise<any> =>
    mod.execute({ id: "c", userId: "u7", command, args, timestamp: new Date(), rawInput: [command, ...args].join(" ") }, ctx);
  const asLines = (catOutput: string) => catOutput.replace(/\n$/, "");
  const catRemote = await exec(sys, "cat", ["intel.txt"]);
  const headRemote = await exec(text, "head", ["-n", "100", "intel.txt"]);
  check("PRECONDITION: off the home server cat redacts and censors", catRemote.success && !catRemote.output.includes("AIDA") && !catRemote.output.includes("@corp") && catRemote.output.includes("[CENSORED]"), catRemote.output.replace(/\n/g, "⏎"));
  check("head shows byte-for-byte what cat shows (remote: redacted, footer, censored)", headRemote.success && headRemote.output === asLines(catRemote.output), headRemote.output.replace(/\n/g, "⏎"));
  const grepCount = await exec(text, "grep", ["-c", "AIDA", "intel.txt"]);
  const grepAt = await exec(text, "grep", ["-c", "@", "intel.txt"]);
  const grepForbidden = await exec(text, "grep", ["-l", "FORBIDDEN", "intel.txt"]);
  check("grep matches the redacted, censored text: it cannot count or locate what was hidden",
    grepCount.output === "0" && grepAt.output === "0" && grepForbidden.output === "" && grepForbidden.exitCode === 1,
    `${grepCount.output} / ${grepAt.output} / ${JSON.stringify(grepForbidden.output)}`);
  session.currentServerId = "srv-home";
  const catHome = await exec(sys, "cat", ["intel.txt"]);
  const headHome = await exec(text, "head", ["-n", "100", "intel.txt"]);
  const grepHome = await exec(text, "grep", ["-c", "AIDA", "intel.txt"]);
  const rawCatHome = await execRaw(sys, "cat", ["intel.txt"]);
  check("on the home server: no redaction, and identical to cat on the screen (cat's raw text keeps its final newline)",
    headHome.output === catHome.output && rawCatHome.output.endsWith("\n") && rawCatHome.exactOutput === true && headHome.output.includes("AIDA") && grepHome.output === "1",
    `${grepHome.output} ${headHome.output.replace(/\n/g, "⏎")}`);
  session.currentServerId = "srv-remote";
  censorDown = true;
  const catDown = await exec(sys, "cat", ["intel.txt"]);
  const grepDown = await exec(text, "grep", ["nothing", "intel.txt"]);
  censorDown = false;
  check("censorship down: cat refuses, and so does grep — fail closed, nothing printed but the reason",
    !catDown.success && !grepDown.success && grepDown.exitCode === 2 && grepDown.output === "grep: intel.txt: Unable to verify file contents right now. Try again shortly." && catDown.output.includes("Unable to verify"),
    `${catDown.output} | ${grepDown.output}`);

  const findData = await exec(text, "find", ["/data"]);
  check("find lists through listDirectory as ls -a does: hidden entries this player's sweeps revealed (\"revealed\", for the player, nothing from the session)",
    findData.output === "/data\n/data/.aida_probe\n/data/intel.txt" && listCalls.length === 1 && listCalls[0]?.hidden === "revealed" && listCalls[0]?.user === "u7" && listCalls[0]?.extra === undefined,
    `${JSON.stringify(listCalls)} ${findData.output.replace(/\n/g, " ")}`);
  await exec(sys, "cat", ["/data/.aida_probe"]);
  await exec(sys, "cat", ["/vault_payload.enc"]);
  check("cat's name triggers fire on an absolute path: .aida discovery (by basename), vault conquest",
    discoveries.length === 1 && discoveries[0]?.metadata?.filename === ".aida_probe" && conquests === 1, `${JSON.stringify(discoveries)} vault=${conquests}`);

  // Maintainer, 2026-12-24: "if head and cat do the same work they should get
  // the same result". Every reward cat fires, a utility reading the file fires.
  rewarding = true;
  discoveries.length = 0;
  conquests = 0;
  const catProbe = await exec(sys, "cat", ["/data/.aida_probe"]);
  const headProbe = await exec(text, "head", ["/data/.aida_probe"]);
  check("head on a .aida file: discovery fires, and the output is cat's, notice and all",
    discoveries.length === 2 && headProbe.output === catProbe.output && headProbe.output.includes("[SYSTEM] Something shifted"),
    `${discoveries.length} triggers | ${headProbe.output.replace(/\n/g, "⏎")}`);
  const catVault = await exec(sys, "cat", ["/vault_payload.enc"]);
  const tailVault = await exec(text, "tail", ["/vault_payload.enc"]);
  check("tail on the vault payload: conquered, with cat's VAULT CONQUERED box",
    conquests === 2 && tailVault.output === catVault.output && tailVault.output.includes("VAULT CONQUERED") && tailVault.output.includes("CREDIT CACHE"),
    `${conquests} conquests`);
  check("the fragment notice is censored like cat's (FORBIDDEN in the holder's name)",
    headProbe.output.includes("held by [CENSORED]_crew") && catProbe.output.includes("held by [CENSORED]_crew"));
  fragmentCalls = 0;
  const grepAll = await exec(text, "grep", ["-c", "zz", "/data/intel.txt", "/data/.aida_probe", "/data/keys.txt"]);
  const intelCount = grepAll.output.split("[INTEL]").length - 1;
  check("grep over several NAMED files: the server's fragment is checked ONCE, its notice shown once",
    fragmentCalls === 1 && intelCount === 1, `${fragmentCalls} checks, ${intelCount} notices`);
  // Maintainer's decision A (code review, 2026-12-24): only a file the player
  // named earns. One `grep -r zzz /` conquered a vault, discovered .aida files
  // and completed read objectives for up to 200 files never opened.
  rootListed = true;
  discoveries.length = 0;
  conquests = 0;
  fragmentCalls = 0;
  readOpts.length = 0;
  credited.length = 0;
  const walkAll = await exec(text, "grep", ["-rc", "zzz", "/"]);
  const walkedPaths = readOpts.map((r) => r.path).sort();
  check("grep -r: the files a walk reaches earn nothing — no vault conquest, no .aida discovery, no fragment check, no notices",
    conquests === 0 && discoveries.length === 0 && fragmentCalls === 0 && !walkAll.output.includes("[") && !walkAll.output.includes("VAULT")
      && eq(walkedPaths, ["/data/.aida_probe", "/data/intel.txt", "/vault_payload.enc"]),
    `${conquests} conquests, ${discoveries.length} discoveries, ${fragmentCalls} fragment checks; read ${walkedPaths.join(" ")}`);
  check("…and the walk counts no read (readFile earns: false, no creditRead — no read stat, no read objective, no faction discovery)",
    readOpts.length === 3 && readOpts.every((r) => r.earns === false) && credited.length === 0, `${JSON.stringify(readOpts)} credited ${JSON.stringify(credited)}`);
  readOpts.length = 0;
  const namedVault = await exec(text, "grep", ["-c", "zzz", "/vault_payload.enc"]);
  check("…while a file named on the command line earns what cat earns (the vault is conquered, its read credited once it was shown)",
    conquests === 1 && namedVault.output.includes("VAULT CONQUERED") && readOpts.length === 1 && readOpts[0]!.earns === false && eq(credited, ["/vault_payload.enc"]),
    `${conquests} conquests; ${JSON.stringify(readOpts)} credited ${JSON.stringify(credited)}`);
  rootListed = false;
  const catKeys = await exec(sys, "cat", ["/data/keys.txt"]);
  const wcKeys = await exec(text, "wc", ["-l", "keys.txt"]);
  const grepBox = await exec(text, "grep", ["-c", "CREDENTIALS", "keys.txt"]);
  check("credentials: the hint follows wc's output, but is not data — wc counts 1 line, grep cannot match the box",
    wcKeys.output.startsWith("1 keys.txt\n") && wcKeys.output.includes("CREDENTIALS DETECTED") && wcKeys.output.includes("download keys.txt")
      && grepBox.output.startsWith("0\n") && catKeys.output.endsWith(wcKeys.output.slice("1 keys.txt".length)),
    wcKeys.output.replace(/\n/g, "⏎"));
  discoveries.length = 0;
  fragmentCalls = 0;
  const findProbe = await exec(text, "find", ["/data"]);
  check("find reads no file content, so it earns nothing", discoveries.length === 0 && fragmentCalls === 0 && !findProbe.output.includes("["), findProbe.output.replace(/\n/g, " "));
  // Fifth review (2026-12-24): rewards were granted BEFORE the censorship
  // check, so a filter that was down conquered the vault and then hid the box;
  // and a filter failing on the notices threw away the whole command's output.
  conquests = 0;
  credited.length = 0;
  censorDown = true;
  const catVaultDown = await exec(sys, "cat", ["/vault_payload.enc"]);
  const tailVaultDown = await exec(text, "tail", ["/vault_payload.enc"]);
  censorDown = false;
  // Maintainer (2026-12-25): "if the file is withheld the player should not be
  // able to read it" — so a withheld read is not a read either.
  check("censorship down: a withheld file is not READ — no read stat, no read objective, no discovery (cat and tail)",
    credited.length === 0 && readOpts.slice(-2).every((r) => r.earns === false), `credited ${JSON.stringify(credited)}`);
  check("censorship down: the vault is NOT conquered by cat or tail — the file is checked before anything is earned",
    conquests === 0 && !catVaultDown.success && /Unable to verify/.test(catVaultDown.output) && tailVaultDown.exitCode !== 0,
    `${conquests} conquests | ${catVaultDown.output} | ${tailVaultDown.output}`);
  await exec(sys, "cat", ["/vault_payload.enc"]);
  check("POSITIVE: with the filter up, the same cat credits the read", eq(credited, ["/vault_payload.enc"]), JSON.stringify(credited));
  conquests = 0; // that cat conquered the vault; the next check counts its own
  const { NOTICES_WITHHELD } = await import("../src/services/commandModules/fileView");
  censorFailOn = /VAULT CONQUERED/;
  const grepNotices = await exec(text, "grep", ["-c", "nothing", "/data/intel.txt", "/vault_payload.enc"]);
  const catNotices = await exec(sys, "cat", ["/vault_payload.enc"]);
  censorFailOn = null;
  check("the filter failing on the notices alone: the output stays, the notices are withheld with a line saying so",
    conquests === 2 && grepNotices.output.startsWith("/data/intel.txt:1\n/vault_payload.enc:0") && grepNotices.output.endsWith(NOTICES_WITHHELD) && !grepNotices.output.includes("VAULT CONQUERED")
      && catNotices.success && catNotices.output === "payload" + NOTICES_WITHHELD,
    `${conquests} conquests | ${JSON.stringify(grepNotices.output)} | ${JSON.stringify(catNotices.output)}`);
  rewarding = false;

  // ── U8 ──
  console.log("\nU8 — end to end, on the dev server");
  let socket: any = null;
  try {
    const name = `p9t${Date.now().toString(36)}`;
    const res = await fetch(`${BASE}/api/auth/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: name, email: `${name}@example.test`, password: "Passw0rd!p9t" }) });
    const body: any = await res.json();
    if (!res.ok) throw new Error(`register failed ${res.status}: ${JSON.stringify(body)}`);
    socket = ioClient(BASE, { auth: { token: body.token }, transports: ["websocket"] });
    await new Promise<void>((ok, bad) => { socket.on("connect", () => ok()); socket.on("connect_error", (e: Error) => bad(e)); setTimeout(() => bad(new Error("connect timeout")), 15000); });
    await new Promise((ok) => socket.emit("authenticated", (x: any) => ok(x)));
    // Paced: the server allows 10 commands per second per player.
    const run8 = async (command: string, args: string[] = []) => { await new Promise((r) => setTimeout(r, 120)); return new Promise<any>((ok) => {
      const t = setTimeout(() => ok({ output: "<timeout>", exitCode: -1 }), 20000);
      socket.emit("command:execute", { command, args, terminalCols: 200 }, (r: any) => { clearTimeout(t); ok(r); });
    }); };
    const textOf = (r: any) => (Array.isArray(r?.output) ? r.output.join("\n") : String(r?.output ?? ""));
    await run8("pwd");
    const me = await prisma.user.findUniqueOrThrow({ where: { username: name }, select: { id: true, homeServerId: true } });
    const home = me.homeServerId!;

    const top = await realFileService.listDirectory(home, me.id, "/", "revealed");
    const wantTop = ["/", ...(top.data?.entries ?? []).map((e: any) => `/${e.name}`)];
    const findTop = await run8("find", ["/", "-maxdepth", "1"]);
    check("find / -maxdepth 1 = / plus exactly what ls -a lists there, in its order", textOf(findTop) === wantTop.join("\n") && findTop.exitCode === 0, textOf(findTop).replace(/\n/g, " "));

    const findFiles = await run8("find", ["/", "-type", "f"]);
    const paths = textOf(findFiles).split("\n").filter((p: string) => p.startsWith("/"));
    let target: { path: string; content: string } | null = null;
    for (const p of paths) {
      const r = await realFileService.readFile(home, me.id, p);
      const content = String(r.data?.content ?? "");
      if (r.success && /[A-Za-z]{4,}/.test(content)) {
        const catOut = textOf(await run8("cat", [p]));
        if (!catOut.includes("CREDENTIALS DETECTED")) { target = { path: p, content }; break; }
      }
    }
    check("PRECONDITION: the new player's home has a readable text file", target !== null, `${paths.length} files: ${paths.slice(0, 5).join(" ")}`);
    if (target) {
      const { path, content } = target;
      const catOut = await run8("cat", [path]);
      const headOut = await run8("head", ["-n", "100000", path]);
      check("head -n <all> prints exactly what cat prints (bar cat's final newline)", textOf(headOut) === asLines(textOf(catOut)) && headOut.exitCode === 0, path);
      const lineCount = T.splitLines(content).length;
      const wcOut = await run8("wc", ["-l", path]);
      check("wc -l counts the file's lines as readFile holds them", textOf(wcOut) === `${lineCount} ${path}`, textOf(wcOut));
      // Decision A, on the real FileService: a read with earns:false (what a
      // grep -r walk asks for) counts toward no read stat, no read objective,
      // no faction discovery; the default read still counts all three.
      const svc: any = realFileService;
      const savedHooks = { m: svc.missionIntegration, f: svc.factionKnowledge };
      const hookCalls = { mission: 0, faction: 0 };
      svc.missionIntegration = { onFileOperation: async () => { hookCalls.mission++; } };
      svc.factionKnowledge = { getPlayerFactionId: async () => { hookCalls.faction++; return null; } };
      try {
        const stat = async () => (await prisma.playerProgress.findUniqueOrThrow({ where: { userId: me.id }, select: { filesAccessed: true } })).filesAccessed;
        const settle = () => new Promise((r) => setTimeout(r, 400)); // the stat is fire-and-forget
        const s0 = await stat();
        const quiet = await svc.readFile(home, me.id, path, undefined, { earns: false });
        await settle();
        const s1 = await stat();
        const quietHooks = { ...hookCalls };
        const loud = await svc.readFile(home, me.id, path);
        await settle();
        const s2 = await stat();
        check("readFile earns:false (a grep -r walk) reads the file but counts nothing; the default read counts the stat, the objective hook and faction discovery",
          quiet.success && loud.success && s1 === s0 && quietHooks.mission === 0 && quietHooks.faction === 0
            && s2 === s0 + 1 && hookCalls.mission === 1 && hookCalls.faction === 1,
          `stat ${s0}→${s1}→${s2}; hooks quiet ${JSON.stringify(quietHooks)} then ${JSON.stringify(hookCalls)}`);
        // A censoring reader (cat) reads with earns:false and credits the read
        // itself once the text was shown: creditRead is the default read's earning.
        await svc.creditRead(me.id, home, quiet.data.credit);
        await settle();
        const s3 = await stat();
        check("creditRead(data.credit) earns exactly what the default read earns: the stat, the objective hook, faction discovery",
          quiet.data.credit?.id === quiet.data.nodeId && s3 === s2 + 1 && hookCalls.mission === 2 && hookCalls.faction === 2,
          `stat ${s2}→${s3}; hooks ${JSON.stringify(hookCalls)}`);
      } finally {
        svc.missionIntegration = savedHooks.m;
        svc.factionKnowledge = savedHooks.f;
      }
      const word = /[A-Za-z]{4,}/.exec(content)![0];
      const want = T.splitLines(content).filter((l) => l.includes(word)).length;
      const gc = await run8("grep", ["-cF", word, path]);
      check(`grep -cF ${word}: the number of lines containing it`, textOf(gc) === String(want) && gc.exitCode === 0, textOf(gc));
      const grl = await run8("grep", ["-rlF", word, "/"]);
      check("grep -rl over the whole home finds that file", textOf(grl).split("\n").includes(path), textOf(grl).replace(/\n/g, " "));
      const slash = path.lastIndexOf("/");
      const parent = path.slice(0, slash) || "/";
      const cdReply = await run8("cd", [parent]);
      // The client's prompt reads data.directory.path (Terminal.updateContextFromData);
      // cd sent data.currentDirectory, so the prompt never followed it.
      check("cd's reply carries the new cwd where the client's prompt reads it (data.directory.path)",
        cdReply?.data?.directory?.path === parent && /if \(data\.directory\) currentDir = data\.directory\.path/.test(term),
        JSON.stringify(cdReply?.data));
      const relHead = await run8("head", ["-n", "1", path.slice(slash + 1)]);
      check("a relative path resolves against the session's cwd (after cd)", textOf(relHead) === (T.splitLines(content)[0] ?? ""), `${parent} → ${textOf(relHead)}`);
      await run8("cd", ["/"]);
      const nm = await run8("grep", ["zzqqxxnotthere", path]);
      check("grep with no match: unsuccessful, exit code 1, no output", nm.success === false && nm.exitCode === 1 && textOf(nm) === "", JSON.stringify({ s: nm.success, c: nm.exitCode, o: textOf(nm) }));
    }
    // End to end: stderrLines reach the client, remapped past the wrap.
    const mixed = await run8("grep", ["-c", "zzqqxxnotthere", "nosuchfile", target?.path ?? "/nope"]);
    const mixedRows = Array.isArray(mixed.output) ? mixed.output : [];
    const zero = await run8("grep", ["-c", "zzqqxxnotthere", target?.path ?? "/nope"]);
    check("over the socket: only grep's error row is in stderrLines (the count row is not); grep -c with no match is a plain 0, no stderr rows",
      eq(mixed.stderrLines, [0]) && eq(mixedRows, ["grep: nosuchfile: No such file or directory", `${target?.path}:0`])
        && textOf(zero) === "0" && zero.exitCode === 1 && eq(zero.stderrLines, []),
      JSON.stringify({ mixed: [mixedRows, mixed.stderrLines], zero: [textOf(zero), zero.exitCode, zero.stderrLines] }));
    const longName = "q".repeat(230);
    const wrapped = await run8("head", [longName]);
    const wrappedRows = Array.isArray(wrapped.output) ? wrapped.output : [];
    check("over the socket at 200 columns: a wrapped error row is marked on every piece",
      wrappedRows.length >= 2 && eq(wrapped.stderrLines, wrappedRows.map((_: string, i: number) => i)), JSON.stringify([wrappedRows.length, wrapped.stderrLines]));
    const missing = await run8("head", ["nosuchfile"]);
    check("a missing file: the shell's wording, exit code 1", textOf(missing) === "head: nosuchfile: No such file or directory" && missing.exitCode === 1, textOf(missing));
    const helpAll = textOf(await run8("help"));
    const helpText = textOf(await run8("help", ["text"]));
    const helpBad = textOf(await run8("help", ["nosuchcategory"]));
    check("help lists the text category, and help text lists all seven", helpAll.includes("help text") && names.every((n) => helpText.includes(n)), helpAll.includes("help text") ? "" : helpAll);
    check("an unknown help category names every real one (file_access was missing)", ["text", "file_access", "system"].every((c) => helpBad.includes(c)), helpBad);
  } finally {
    socket?.disconnect();
    await deleteRegisteredUsers(prisma).catch((e) => { fail++; console.log(`  [FAIL] cleanup — registered users: ${e}`); });
  }

  console.log(`\n=== ${pass} PASS / ${fail} FAIL ===`);
  await prisma.$disconnect();
  process.exit(fail > 0 ? 1 : 0);
}

main().catch(async (e) => {
  console.error(e);
  await prisma.$disconnect();
  process.exit(1);
});
