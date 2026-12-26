/**
 * Phase 9 step 5 — pipes and redirection (SHELL_DESIGN.md §6.3–6.5, §11;
 * PLAN "Phase 9 step 5").
 *
 *   P1  the line planner (services/shell/lineSyntax.ts): plain command,
 *       pipeline, redirects; raw-text commands keep their text (`msg a | b`,
 *       `calc 5 > 3`); an unclosed quote elsewhere is a syntax error; `;`
 *       `&&` `||` `&` are refused; `<` first stage only, `>` last only, one each
 *   P2  the executor (services/shell/pipeline.ts) over fakes: what goes where
 *       (stdout to the next stage, stderr and notices to the screen, a failed
 *       legacy command's text is stderr), exit code = last stage, a file's
 *       exact text survives a pipe (`cat f | wc -c` = `wc -c f`), the pipe cap
 *       is loud, the time limit stops it
 *   P3  captured mode (services/shell/captured.ts): refusals inside a stage
 *       only, recorded; canSpawnProcess refuses there; `ls` is plain only
 *       when its stdout is captured
 *   P4  every minigame start site refuses inside a pipe: each method that
 *       hands the client a NEW challenge guards itself, or every caller does
 *   P5  end to end on the dev server: a registered player's home
 *   P6  fileService: the size cap on writes, the append join
 *
 * P5/P6 need the dev server. The registered player (and its home, with every
 * file written here) is deleted by deleteRegisteredUsers.
 */
import "reflect-metadata";
import type { RawTextLayout } from "../src/services/shell/lineSyntax";
import { readdirSync, readFileSync } from "node:fs";
import ts from "typescript";
import { io as ioClient } from "../../client/node_modules/socket.io-client/build/esm/index.js";
import { PrismaClient } from "@prisma/client";
import { deleteRegisteredUsers } from "./lib/fixture-users";
import { stripComments } from "./lib/strip-comments";
import type { CommandResult } from "../../shared/types";
import type { ShellFs, StreamCommand } from "../src/services/shell/stream";

const BASE = "http://localhost:3001";
const prisma = new PrismaClient();
let pass = 0, fail = 0;
function check(n: string, ok: boolean, d = "") {
  if (ok) { pass++; console.log(`  [PASS] ${n}${d ? ` — ${d}` : ""}`); }
  else { fail++; console.log(`  [FAIL] ${n}${d ? ` — ${d}` : ""}`); }
}
const eq = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const show = (x: unknown) => JSON.stringify(x);

async function main() {
  const L = await import("../src/services/shell/lineSyntax");
  const L_REFUSED = (c: string) => `${c}: runs in the background, so its output can't go into a pipe or a file yet. Run it on its own.`;
  const P = await import("../src/services/shell/pipeline");
  const T = await import("../src/services/shell/textUtils");
  const C = await import("../src/services/shell/captured");

  // ── P1 ──
  console.log("\nP1 — the line planner");
  const plan = L.planLine;
  check("a plain command stays a plain command", eq(plan("ls -l /etc"), { kind: "command", command: "ls", args: ["-l", "/etc"] }));
  check("a pipeline: stages in order, quotes removed, names lowercased",
    eq(plan(`CAT "a b.txt" | grep -i 'x y' | wc -l`), { kind: "pipeline", plan: { stages: [
      { command: "cat", args: ["a b.txt"] }, { command: "grep", args: ["-i", "x y"] }, { command: "wc", args: ["-l"] }] } }),
    show(plan(`CAT "a b.txt" | grep -i 'x y' | wc -l`)));
  check("> and >> are the last stage's stdout; < the first stage's stdin",
    eq(plan("echo hi > notes.txt"), { kind: "pipeline", plan: { stages: [{ command: "echo", args: ["hi"], textFrom: 0 }], stdout: { path: "notes.txt", append: false } } })
      && eq(plan("sort < in.txt | uniq >> out.txt"), { kind: "pipeline", plan: { stages: [{ command: "sort", args: [] }, { command: "uniq", args: [] }], stdinPath: "in.txt", stdout: { path: "out.txt", append: true } } }),
    show(plan("sort < in.txt | uniq >> out.txt")));
  check("raw text: `msg` keeps | as words of the message",
    eq(plan("msg alice use ls | grep x"), { kind: "command", command: "msg", args: ["alice", "use", "ls", "|", "grep", "x"], textFrom: 1 }));
  check("raw text: `calc 5 > 3` compares — no redirect", eq(plan("calc 5 > 3"), { kind: "command", command: "calc", args: ["5", ">", "3"], textFrom: 0 }));
  check("raw text: an apostrophe in a message still splits on spaces, as before pipes",
    eq(plan("MSG bob it's fine; really"), { kind: "command", command: "msg", args: ["bob", "it's", "fine;", "really"], textFrom: 1 }));
  check("raw text: a quoted message is one argument, as before", eq(plan(`mail bob "hi there" body`), { kind: "command", command: "mail", args: ["bob", "hi there", "body"], textFrom: 2 }));
  check("raw text: `write` keeps its prose — an apostrophe, and > as a character (code review 2026-12-25)",
    eq(plan("write todo.txt don't forget a > b"), { kind: "command", command: "write", args: ["todo.txt", "don't", "forget", "a", ">", "b"], textFrom: 1 }));
  const args = (l: string) => { const p = plan(l); return p.kind === "command" ? p.args : `<${p.kind}>`; };
  check("raw text: quotes group a VALUE word, either kind, with an apostrophe later on the line (was: `\"my`, then `'my`, as a filename)",
    eq(args(`write "my notes.txt" don't forget`), ["my notes.txt", "don't", "forget"]) && eq(args(`write 'my notes.txt' don't forget`), ["my notes.txt", "don't", "forget"])
      && eq(args(`msg "The Architect" hi there`), ["The Architect", "hi", "there"]),
    show([args(`write 'my notes.txt' don't forget`), args(`msg "The Architect" hi there`)]));
  check("raw text: FREE TEXT keeps its apostrophes, however many (was: an even count paired them and removed them — \"I cant, wont\")",
    eq(args(`msg bob I can't, won't do it`), ["bob", "I", "can't,", "won't", "do", "it"])
      && eq(args(`msg bob 'cause the admins' logs`), ["bob", "'cause", "the", "admins'", "logs"])
      && eq(args(`msg bob 'cause the admins' logs don't lie`), ["bob", "'cause", "the", "admins'", "logs", "don't", "lie"]),
    show([args(`msg bob I can't, won't do it`), args(`msg bob 'cause the admins' logs`)]));
  check("raw text: free text keeps its quote marks (was: `write f it's \"quoted\"` wrote no quotes); the expression engine gets its own quotes",
    eq(args(`write notes.txt it's "quoted" here`), ["notes.txt", "it's", `"quoted"`, "here"]) && eq(args(`calc "a" + 'b'`), [`"a"`, "+", `'b'`])
      && eq(args(`set x "hi there"`), ["x", `"hi`, `there"`]),
    show([args(`write notes.txt it's "quoted" here`), args(`calc "a" + 'b'`)]));
  check("raw text: value words follow the subcommand — forum post's title groups, its body does not; admin broadcast is all text after it",
    eq(plan(`forum post general "My title" body 'text' --tags a,b`), { kind: "command", command: "forum", args: ["post", "general", "My title", "body", "'text'"], flags: { "--tags": "a,b" }, textFrom: 3 })
      && eq(args(`forum reply general p1 hi "yes" 'no'`), ["reply", "general", "p1", "hi", `"yes"`, "'no'"])
      && eq(args(`admin broadcast 'cause it's down`), ["broadcast", "'cause", "it's", "down"])
      && eq(args(`admin kick "Bad Guy" 'cause spam'`), ["kick", "Bad Guy", "'cause", "spam'"])
      && eq(args(`contact add "Some One"`), ["add", "Some One"]),
    show([args(`forum post general "My title" body 'text' --tags a,b`), args(`admin kick "Bad Guy" 'cause spam'`)]));
  check("raw text: free text that STARTS with a double-quoted span — the dialogs' and the forum rules' form — has it unquoted, escapes read; words after it stay (was: kept its quotes and doubled backslashes)",
    // MailDialog's form: `\` → `\\`, `"` → `\"` inside the quotes.
    eq(plan(String.raw`mail bob "bs \"x\"" "path C:\\temp \"q\" y" --encrypt`), { kind: "command", command: "mail", args: ["bob", `bs "x"`, String.raw`path C:\temp "q" y`], flags: { "--encrypt": true }, textFrom: 2 })
      && eq(args(`forum post junction "meet at the gateway" "tonight, 10.10.10.1"`), ["post", "junction", "meet at the gateway", "tonight, 10.10.10.1"])
      && eq(args(`forum reply general p1 "yes" 'no'`), ["reply", "general", "p1", "yes", "'no'"])
      && eq(plan(`msg bob "hello there" --encrypt`), { kind: "command", command: "msg", args: ["bob", "hello there"], flags: { "--encrypt": true }, textFrom: 1 }),
    show([args(String.raw`mail bob "bs \"x\"" "path C:\\temp \"q\" y" --encrypt`), args(`forum reply general p1 "yes" 'no'`)]));
  // The dialogs quote every value, ids included (quoteText, ninth review
  // 2026-12-26): each id must reach the handler bare, whatever the layout.
  check("ids the dialogs quote reach the handler unquoted — forum read/access/vote/reply, mail read/report, chat history",
    eq(args(`forum read "general" "p1"`), ["read", "general", "p1"]) && eq(args(`forum access "general"`), ["access", "general"])
      && eq(args(`forum vote "general" "p1" up`), ["vote", "general", "p1", "up"]) && eq(args(`forum reply "general" "p1" "hi there"`), ["reply", "general", "p1", "hi there"])
      && eq(args(`forum search "general" "a b"`), ["search", "general", "a b"]) && eq(args(`mail read "m1"`), ["read", "m1"])
      && eq(args(`mail report "m1" "spam bot"`), ["report", "m1", "spam bot"]) && eq(args(`chat history "c1"`), ["history", "c1"]),
    show([args(`forum read "general" "p1"`), args(`mail report "m1" "spam bot"`), args(`chat history "c1"`)]));
  const cut = (l: string) => { const p = plan(l); return p.kind === "command" ? { args: p.args, flags: p.flags ?? {} } : `<${p.kind}>`; };
  check("raw text: a declared flag before the values is taken out into flags — the recipient, subject and title stay where the handler reads them (was: `msg -e bob \"hi\"` sent the quotes)",
    eq(cut(`msg -e bob "hello there"`), { args: ["bob", "hello there"], flags: { "-e": true } })
      && eq(cut(`mail -e bob "my subject" "the body"`), { args: ["bob", "my subject", "the body"], flags: { "-e": true } })
      && eq(cut(`forum post general --tags a,b "title" "body"`), { args: ["post", "general", "title", "body"], flags: { "--tags": "a,b" } }),
    show([cut(`msg -e bob "hello there"`), cut(`forum post general --tags a,b "title" "body"`)]));
  check("…and in a run of flags that ENDS the line (the dialogs append --encrypt); in the middle of the text a flag is a word of it (sixth review: `msg bob use -e to encrypt` went encrypted as \"use to encrypt\")",
    eq(cut(`msg bob "hi" -e`), { args: ["bob", "hi"], flags: { "-e": true } }) && eq(cut(`msg bob hi there --encrypt`), { args: ["bob", "hi", "there"], flags: { "--encrypt": true } })
      && eq(cut(`msg bob use -e to encrypt`), { args: ["bob", "use", "-e", "to", "encrypt"], flags: {} })
      && eq(cut(`msg bob I said -e is "fine"`), { args: ["bob", "I", "said", "-e", "is", `"fine"`], flags: {} }),
    show([cut(`msg bob use -e to encrypt`), cut(`msg bob "hi" -e`)]));
  check("forum flags are per subcommand: a reply, an edit, a search keep `--tags x` and `--proxy` as text; only post takes --tags, only scan/access take --proxy (sixth review)",
    eq(cut(`forum reply junction p1 use --tags rdv to label posts`), { args: ["reply", "junction", "p1", "use", "--tags", "rdv", "to", "label", "posts"], flags: {} })
      && eq(cut(`forum edit junction p1 now behind --proxy`), { args: ["edit", "junction", "p1", "now", "behind", "--proxy"], flags: {} })
      && eq(cut(`forum --proxy access junction`), { args: ["access", "junction"], flags: { "--proxy": true } })
      && eq(cut(`forum scan --proxy`), { args: ["scan"], flags: { "--proxy": true } })
      && eq(cut(`forum post junction "--proxy" body`), { args: ["post", "junction", "--proxy", "body"], flags: {} }),
    show([cut(`forum reply junction p1 use --tags rdv to label posts`), cut(`forum post junction "--proxy" body`)]));
  check("a value flag's value is grouped by quotes like a value (sixth review: `--tags \"a b\"` split the post apart); mail's report keeps -e in its reason",
    eq(cut(`forum post f --tags "a b" title body`), { args: ["post", "f", "title", "body"], flags: { "--tags": "a b" } })
      && eq(cut(`mail report 5 spam -e`), { args: ["report", "5", "spam", "-e"], flags: {} }) && eq(cut(`mail bob s body -e`), { args: ["bob", "s", "body"], flags: { "-e": true } }),
    show([cut(`forum post f --tags "a b" title body`), cut(`mail report 5 spam -e`)]));
  {
    const p = plan(`echo hi | msg bob there -e`);
    const stage = p.kind === "pipeline" ? p.plan.stages[1] : undefined;
    check("a raw-text command LATER in a pipeline gets the same flags (the lexer split it; the same walk takes them out)",
      eq(stage, { command: "msg", args: ["bob", "there"], flags: { "-e": true }, textFrom: 1 }), show(stage));
  }
  check("…but not for an expression: `calc \"a\"` keeps its quotes, the engine's string; a single-quoted opening is free text as typed",
    eq(args(`calc "a"`), [`"a"`]) && eq(args(`set x "hi"`), ["x", `"hi"`]) && eq(args(`msg bob 'cause it's late`), ["bob", "'cause", "it's", "late"]),
    show([args(`calc "a"`), args(`set x "hi"`)]));
  check("raw text: a quote that does not close where a word ends is a character, even in a value word",
    eq((L.splitRawText(`a "b c"d e"`) as { argv: string[] }).argv, ["a", `"b`, `c"d`, `e"`]) && eq(args(`msg 'bob hi`), ["'bob", "hi"]), show(L.splitRawText(`a "b c"d e"`)));
  check("every raw-text command named in the decision is raw",
    ["msg", "dm", "message", "mail", "forum", "chat", "contact", "calc", "expr", "math", "set"].every((c) => L.RAW_TEXT_COMMANDS.has(c)));
  const syn = plan("grep it's notes.txt");
  check("elsewhere an unclosed quote is a syntax error that says how to type an apostrophe",
    syn.kind === "error" && /unterminated single quote/.test(syn.message) && /it\\'s/.test(syn.message), syn.kind === "error" ? syn.message : show(syn));
  check("`;` `&&` `||` `&` are refused until chaining exists",
    ["ls; pwd", "ls && pwd", "ls || pwd", "scan &"].every((l) => eq(plan(l), { kind: "error", message: L.CHAINING_NOT_YET })));
  check("POSITIVE: a trailing `;` alone is one command (the parser drops it)", eq(plan("ls;"), { kind: "command", command: "ls", args: [] }));
  const err = (l: string) => { const p = plan(l); return p.kind === "error" ? p.message : `<${p.kind}>`; };
  check("< only on the first stage", /first command/.test(err("cat a | grep x < f")), err("cat a | grep x < f"));
  check("> only on the last stage", /last command/.test(err("ls > a | wc")), err("ls > a | wc"));
  check("one > and one < per line", /Only one >/.test(err("ls > a >> b")) && /Only one </.test(err("wc < a < b")));
  check("an empty command name or file name is an error", /empty command/.test(err(`"" | wc`)) && /empty file name/.test(err(`ls > ""`)));
  check("a redirect with no command is a syntax error", /^syntax error/.test(err("> f")), err("> f"));

  // ── P2 ──
  console.log("\nP2 — the executor, over fakes");
  const noFs: ShellFs = {
    resolve: (w) => w,
    readText: async () => ({ ok: false, message: "no fs" }),
    list: async () => ({ ok: false, message: "no fs" }),
    stat: async () => ({ ok: false, message: "no fs" }),
  };
  const legacy = (name: string, r: Partial<CommandResult>) =>
    ({ kind: "legacy" as const, name, run: async () => ({ success: true, output: "", timestamp: new Date(), ...r }) });
  const stream = (name: string, argv: string[] = []) => ({ kind: "stream" as const, name, cmd: T.TEXT_COMMANDS[name]!, argv });
  const screenOf = (o: { screen: { line: string; err: boolean }[] }) => o.screen.map((s) => (s.err ? `!${s.line}` : s.line));

  const o1 = await P.runPipeline([legacy("ls", { output: "alpha\nbeta\ngamma" }), stream("grep", ["et"])], { stdin: null, fs: noFs });
  check("legacy → stream: grep sees ls's lines; only the last stage's stdout reaches the screen",
    eq(screenOf(o1), ["beta"]) && o1.exitCode === 0 && eq(o1.stdout.lines, ["beta"]), show(screenOf(o1)));
  const o2 = await P.runPipeline([legacy("ls", { output: "alpha" }), stream("grep", ["zzz"])], { stdin: null, fs: noFs });
  check("exit code is the last stage's (grep: 1, no match)", o2.exitCode === 1 && eq(screenOf(o2), []));
  const o3 = await P.runPipeline([legacy("cat", { success: false, output: "cat: x: File not found" }), stream("wc", ["-l"])], { stdin: null, fs: noFs });
  check("a failed legacy stage: its text is stderr on the screen, the pipe gets nothing",
    eq(screenOf(o3), ["!cat: x: File not found", "0"]) && o3.exitCode === 0, show(screenOf(o3)));
  const exactCat = legacy("cat", { output: "one\ntwo", exactOutput: true });
  const wc = async (stages: any[], stdin: any = null) => screenOf(await P.runPipeline(stages, { stdin, fs: noFs }))[0];
  // wc -l counts a last line without a newline (step 4's rule, as the player
  // sees lines); -c is where the exact text shows.
  check("a file's exact text survives the pipe: `cat f | wc -c` of \"one\\ntwo\" is 7 (as wc on the file), `wc -l` 2",
    (await wc([exactCat, stream("wc", ["-c"])])) === "7" && (await wc([exactCat, stream("wc", ["-l"])])) === "2");
  check("…and so does `< f`: fileToPipe keeps the text exact, CRLF included",
    (await wc([stream("wc", ["-c"])], P.fileToPipe("a\r\nb\r\n"))) === "6" && (await wc([stream("wc", ["-c"])], P.fileToPipe("one\ntwo"))) === "7");
  check("POSITIVE: command output is whole lines — `ls | wc -c` counts a newline after its last line too",
    (await wc([legacy("ls", { output: "one\ntwo" }), stream("wc", ["-c"])])) === "8");
  check("a stream stage writes whole lines, so the exact text stops there (`cat f | grep x | wc -c` counts newlines)",
    (await wc([exactCat, stream("grep", ["o"]), stream("wc", ["-c"])])) === "8");
  const o4 = await P.runPipeline([legacy("cat", { output: "payload", exactOutput: true, notices: "\n[+] VAULT CONQUERED", data: { hackResolved: true } as any }), stream("wc", ["-l"])], { stdin: null, fs: noFs });
  check("notices are returned apart, never piped: wc counts the file only", eq(screenOf(o4), ["1"]) && eq(o4.notices, ["\n[+] VAULT CONQUERED"]), show(screenOf(o4)));
  check("a stage's data still reaches the client (a panel's state)", (o4.data as any)?.hackResolved === true);
  const big = Array.from({ length: P.MAX_PIPE_LINES + 50 }, (_, i) => `l${i}`).join("\n");
  const o5 = await P.runPipeline([legacy("ls", { output: big }), stream("wc", ["-l"])], { stdin: null, fs: noFs });
  check("the pipe cap is loud: wc gets MAX_PIPE_LINES lines, and the screen says the output was cut",
    screenOf(o5).includes(String(P.MAX_PIPE_LINES)) && screenOf(o5).some((l) => l.startsWith("!ls: output cut at")), show(screenOf(o5).slice(0, 3)));
  const o6 = await P.runPipeline([legacy("ls", { output: big })], { stdin: null, fs: noFs });
  check("a cut LAST stage says nothing on the screen (it has its own cap) but tells the caller", o6.stdoutCut === true && !screenOf(o6).some((l) => l.includes("output cut")));
  const forever: StreamCommand = {
    streaming: true, name: "forever",
    run: (_argv, io) => new Promise((ok) => { io.signal.addEventListener("abort", () => ok(130)); }),
  };
  let ranAfter = false;
  const o7 = await P.runPipeline([{ kind: "stream", name: "forever", cmd: forever, argv: [] }, { kind: "legacy", name: "after", run: async () => { ranAfter = true; return { success: true, output: "", timestamp: new Date() }; } }],
    { stdin: null, fs: noFs, timeLimitMs: 50 });
  check("the time limit stops it: exit 124, a notice, later stages not run", o7.exitCode === 124 && /time limit/.test(o7.timeoutNotice ?? "") && !ranAfter, o7.timeoutNotice ?? "");
  let ranThird = false;
  let asked = 0;
  const o8 = await P.runPipeline([legacy("a", { output: "x" }), legacy("b", { success: false, output: "b: refused" }), { kind: "legacy", name: "c", run: async () => { ranThird = true; return { success: true, output: "0", timestamp: new Date() }; } }],
    { stdin: null, fs: noFs, stopAfter: () => ++asked === 2 });
  check("stopAfter ends the line after the stage it answers true for: that stage's exit code, nothing after it runs",
    !ranThird && o8.exitCode === 1 && eq(screenOf(o8), ["!b: refused"]) && eq(o8.stdout.lines, []), show({ ranThird, code: o8.exitCode, s: screenOf(o8) }));
  const thrower: StreamCommand = { streaming: true, name: "boom", run: async (_argv, io) => { io.stdout.write("partial"); throw new Error("kaboom"); } };
  const errs: string[] = [];
  // Run so that a throw escaping runPipeline is a printed FAIL, not a crash.
  const settle = <T,>(p: Promise<T>) => p.then((v) => ({ v, e: null as unknown }), (e: unknown) => ({ v: null, e }));
  const o9 = await settle(P.runPipeline([legacy("ls", { output: "a" }), { kind: "stream", name: "boom", cmd: thrower, argv: [] }, stream("wc", ["-l"])],
    { stdin: null, fs: noFs, onStageError: (n, e) => errs.push(`${n}:${(e as Error).message}`) }));
  check("a stage that throws: \"boom: command failed\" on stderr, reported to onStageError, the line goes on (was: the whole line failed)",
    o9.v !== null && eq(screenOf(o9.v), ["!boom: command failed", "1"]) && eq(errs, ["boom:kaboom"]) && o9.v.exitCode === 0,
    o9.v ? show({ s: screenOf(o9.v), errs }) : `threw: ${o9.e}`);
  const o10 = await settle(P.runPipeline([{ kind: "legacy", name: "lx", run: async () => { throw new Error("legacy kaboom"); } }, stream("wc", ["-l"])], { stdin: null, fs: noFs }));
  check("…a legacy stage too", o10.v !== null && eq(screenOf(o10.v), ["!lx: command failed", "0"]), o10.v ? show(screenOf(o10.v)) : `threw: ${o10.e}`);
  const o11 = await P.runPipeline([{ kind: "legacy", name: "slow", run: async () => { await new Promise((r) => setTimeout(r, 80)); return { success: true, output: "unfiltered", timestamp: new Date() }; } }, stream("grep", ["zzz"])],
    { stdin: null, fs: noFs, timeLimitMs: 30 });
  check("stopped before the last stage: the line's stdout is EMPTY, not the middle stage's (it went to the > file)",
    o11.exitCode === 124 && eq(o11.stdout.lines, []), show(o11.stdout));
  const o12 = await P.runPipeline([legacy("a", { output: "x", soundEvent: "alert", suggestedCommand: "hack 1" }), legacy("b", { output: "y", soundEvent: "connected", renderMode: "cinematic", suggestedCommand: "scan" })], { stdin: null, fs: noFs });
  const o13 = await P.runPipeline([legacy("a", { output: "x", soundEvent: "alert" }), stream("wc", ["-l"])], { stdin: null, fs: noFs });
  check("the last legacy stage's suggestion, sound and render mode come through (were dropped); an earlier stage's do not",
    eq(o12.extras, { suggestedCommand: "scan", soundEvent: "connected", renderMode: "cinematic" }) && eq(o13.extras, {}), show([o12.extras, o13.extras]));
  const lateOut = await P.runPipeline([{ kind: "legacy", name: "late", run: async () => { await new Promise((r) => setTimeout(r, 80)); return { success: true, output: "all of it", timestamp: new Date() }; } }],
    { stdin: null, fs: noFs, timeLimitMs: 30 });
  const cutStream = await P.runPipeline([{ kind: "stream", name: "forever", cmd: forever, argv: [] }], { stdin: null, fs: noFs, timeLimitMs: 30 });
  check("lastCompleted: a legacy last stage that returned past the limit HAS completed (its output is whole); a stream cut off, a throw, a stop before it, have not",
    lateOut.lastCompleted && eq(lateOut.stdout.lines, ["all of it"]) && !cutStream.lastCompleted
      && o9.v !== null && o9.v.lastCompleted === true && o10.v !== null && o10.v.lastCompleted === true
      && !o11.lastCompleted && !o8.lastCompleted && o1.lastCompleted,
    show({ late: lateOut.lastCompleted, cut: cutStream.lastCompleted, o11: o11.lastCompleted, o8: o8.lastCompleted }));
  const lastThrows = await P.runPipeline([legacy("ls", { output: "a" }), { kind: "stream", name: "boom", cmd: thrower, argv: [] }], { stdin: null, fs: noFs });
  check("…and a last stage that threw has not", !lastThrows.lastCompleted && lastThrows.exitCode === 1, show(lastThrows.lastCompleted));
  check("a legacy last stage that returned late was not STOPPED: no time-limit notice, its own exit code (was: \"stopped\", 124, with its file saved)",
    lateOut.timeoutNotice === null && lateOut.exitCode === 0 && cutStream.timeoutNotice !== null && cutStream.exitCode === 124 && o11.timeoutNotice !== null,
    show({ late: [lateOut.timeoutNotice, lateOut.exitCode], cut: [cutStream.timeoutNotice, cutStream.exitCode] }));
  const lateThrow = await P.runPipeline([legacy("ls", { output: "a" }), { kind: "legacy", name: "lt", run: async () => { await new Promise((r) => setTimeout(r, 80)); throw new Error("late kaboom"); } }],
    { stdin: null, fs: noFs, timeLimitMs: 30 });
  check("a last stage that THREW after the limit passed crashed — \"lt: command failed\", exit 1, no time-limit notice (was: reported stopped, 124)",
    lateThrow.timeoutNotice === null && lateThrow.exitCode === 1 && eq(screenOf(lateThrow), ["!lt: command failed"]) && !lateThrow.lastCompleted,
    show({ n: lateThrow.timeoutNotice, code: lateThrow.exitCode, s: screenOf(lateThrow) }));
  const starts = async (stages: Parameters<typeof P.runPipeline>[0], timeLimitMs?: number) => {
    const seen: number[] = [];
    await P.runPipeline(stages, { stdin: null, fs: noFs, ...(timeLimitMs ? { timeLimitMs } : {}), onStageStart: (i) => seen.push(i) });
    return seen;
  };
  const slowFirst: Parameters<typeof P.runPipeline>[0] = [{ kind: "legacy", name: "slow", run: async () => { await new Promise((r) => setTimeout(r, 80)); return { success: true, output: "x", timestamp: new Date() }; } }, stream("grep", ["zzz"])];
  let stopNow = false;
  const refusedSecond = [] as number[];
  await P.runPipeline([legacy("a", { output: "x" }), { kind: "legacy", name: "b", run: async () => { stopNow = true; return { success: false, output: "b: refused", timestamp: new Date() }; } }, legacy("c", { output: "y" })],
    { stdin: null, fs: noFs, stopAfter: () => stopNow, onStageStart: (i) => refusedSecond.push(i) });
  const s1 = await starts([legacy("ls", { output: "a" }), stream("grep", ["a"])]), s2 = await starts(slowFirst, 30);
  check("onStageStart: each stage that starts — all of a finished line; up to the refused one; up to the one the limit stopped after",
    eq(s1, [0, 1]) && eq(refusedSecond, [0, 1]) && eq(s2, [0]), show({ s1, refusedSecond, s2 }));
  const legacyFails = await P.runPipeline([legacy("ls", { output: "a" }), legacy("lf", { success: false, output: "lf: database error" })], { stdin: null, fs: noFs });
  const grepMiss = await P.runPipeline([legacy("ls", { output: "a" }), stream("grep", ["zzz"])], { stdin: null, fs: noFs });
  check("lastFailed: a legacy last stage that RETURNED a failure; not a stream's non-zero exit (grep's no-match), not a success",
    legacyFails.lastFailed && legacyFails.lastCompleted && !grepMiss.lastFailed && grepMiss.exitCode === 1 && !o1.lastFailed && !lateOut.lastFailed,
    show({ lf: legacyFails.lastFailed, grep: [grepMiss.lastFailed, grepMiss.exitCode], o1: o1.lastFailed }));
  check("pipeToFile: exact text as is; lines end in \\n; nothing is empty",
    P.pipeToFile({ lines: ["one", "two"], exact: "one\ntwo" }) === "one\ntwo" && P.pipeToFile({ lines: ["a", "b"] }) === "a\nb\n" && P.pipeToFile({ lines: [] }) === "");

  // ── P3 ──
  console.log("\nP3 — captured mode");
  check("outside a pipeline nothing refuses", C.refuseIfCaptured("background") === false && C.outputCaptured() === false);
  let late: boolean | null = null;
  const r1 = await C.runCaptured(async () => {
    setTimeout(() => { late = C.refuseIfCaptured("minigame"); }, 20);
    return C.refuseIfCaptured("minigame");
  }, { stdoutCaptured: false });
  await new Promise((ok) => setTimeout(ok, 60));
  check("inside a stage a refusal is recorded; a timer the stage left behind is not captured after it returns",
    r1.value === true && r1.refused === "minigame" && late === false, show({ r1, late }));
  const r2 = await C.runCaptured(async () => C.outputCaptured(), { stdoutCaptured: false });
  const r3 = await C.runCaptured(async () => C.outputCaptured(), { stdoutCaptured: true });
  check("outputCaptured: only when the stage's stdout feeds a pipe or a file", r2.value === false && r3.value === true);

  const { setupContainer, getService } = await import("../src/di/container");
  const TOKENS = await import("../src/di/tokens");
  const { Server: SocketIOServer } = await import("socket.io");
  const loggerMod: any = await import("../src/logger");
  setupContainer(new SocketIOServer() as any, prisma as any, (loggerMod.default ?? loggerMod) as any);
  const memory = getService<any>(TOKENS.MEMORY_SERVICE);
  const r4 = await C.runCaptured(async () => memory.canSpawnProcess("p9-nobody", "scan"), { stdoutCaptured: false });
  check("canSpawnProcess refuses inside a stage, and the refusal is recorded as background",
    r4.value.allowed === false && r4.refused === "background", show(r4));
  check("POSITIVE: outside a stage it answers on resources, never with the pipe refusal",
    !/pipe/.test(memory.canSpawnProcess("p9-nobody", "scan").reason ?? ""));

  // The processor's own handling of a pipeline's result, in-process: a fake
  // command registered on the real CommandProcessor, a stub file service.
  console.log("\nP3b — the processor passes the last stage's extras on");
  const proc = getService<any>(TOKENS.COMMAND_PROCESSOR);
  const fakeModule = { category: "p9", commands: new Set(["p9x"]), getCommandInfo: () => [],
    execute: async () => ({ success: true, output: "body", timestamp: new Date(), soundEvent: "connected", suggestedCommand: "scan", renderMode: "cinematic" }) };
  const savedLimit = proc.pipelineTimeLimitMs;
  proc.commandMap.set("p9x", fakeModule);
  // The LAST stage cut off by the time limit: its partial output is not the line's.
  proc.commandMap.set("p9slow", { ...fakeModule, commands: new Set(["p9slow"]),
    execute: async () => { await new Promise((r) => setTimeout(r, 150)); return { success: true, output: "late", timestamp: new Date() }; } });
  proc.commandMap.set("p9boom", { ...fakeModule, commands: new Set(["p9boom"]), execute: async () => { throw new Error("p9 kaboom"); } });
  // The last stage crashing AFTER the time limit passed.
  proc.commandMap.set("p9late", { ...fakeModule, commands: new Set(["p9late"]),
    execute: async () => { await new Promise((r) => setTimeout(r, 150)); throw new Error("p9 late kaboom"); } });
  // An error RETURNED, as safeExecute's fallback returns one.
  proc.commandMap.set("p9err", { ...fakeModule, commands: new Set(["p9err"]), execute: async () => ({ success: false, output: "p9err: database error", timestamp: new Date() }) });
  const written: Array<{ path: string; text: string }> = [];
  const stubFs = {
    // Every write but checkRedirectTarget's pure check (append nothing).
    updateFileContent: async (_s: string, _u: string, path: string, text: string, append = false) => { if (!(append && text === "")) written.push({ path, text }); return { success: true, message: "ok" }; },
    checkCreatable: async () => ({ success: true, message: "ok" }),
    createFile: async () => ({ success: true, message: "ok" }),
    readFile: async () => ({ success: false, message: "File not found", error: "NOT_FOUND" }),
  };
  const pctx: any = { userId: "u-p3b", role: "player", terminalWidth: 120, commandHistory: new Map(), modules: [], fileService: stubFs,
    gameStateManager: { getSession: () => ({ userId: "u-p3b", currentServerId: "srv-p3b", currentDirectory: "/" }) } };
  const rec = (command: string, args: string[] = []) => ({ id: "c", userId: "u-p3b", command, args, timestamp: new Date(), rawInput: command });
  // A line as executeCommand runs it: preparePipeline's checks, then the stages.
  const runLine = async (plan: any, recs: any[], ctx: any) => {
    const prepared = await proc.preparePipeline(plan, ctx);
    if (!prepared.ok) return { ...prepared.refusal, ran: 0, refusedBefore: true };
    let ran = 0;
    const result = await proc.executePipeline(plan, recs, ctx, prepared.line, (n: number) => { ran = n; });
    return { ...result, ran, refusedBefore: false };
  };
  try {
    const toFile = await runLine({ stages: [{ command: "p9x", args: [] }], stdout: { path: "out.txt", append: false } }, [rec("p9x")], pctx);
    const toScreen = await runLine({ stages: [{ command: "echo", args: ["x"] }, { command: "p9x", args: [] }] }, [rec("echo", ["x"]), rec("p9x")], pctx);
    check("the suggestion and the sound reach the reply (were dropped); render mode only when the output is on the screen",
      toFile.soundEvent === "connected" && toFile.suggestedCommand === "scan" && toFile.renderMode === undefined && eq(written, [{ path: "/out.txt", text: "body\n" }])
        && toScreen.soundEvent === "connected" && toScreen.renderMode === "cinematic" && toScreen.output === "body",
      show({ f: [toFile.soundEvent, toFile.suggestedCommand, toFile.renderMode], s: [toScreen.soundEvent, toScreen.renderMode, toScreen.output], written }));
    written.length = 0;
    proc.pipelineTimeLimitMs = 50;
    const slow = await runLine({ stages: [{ command: "p9slow", args: [] }], stdout: { path: "out.txt", append: false } }, [rec("p9slow")], pctx);
    check("a last command that finished past the time limit IS written — its output is whole (was: thrown away) — and the line is not reported stopped",
      eq(written, [{ path: "/out.txt", text: "late\n" }]) && slow.exitCode === 0 && slow.success && !/not written|time limit/.test(slow.output), show({ written, out: slow.output, code: slow.exitCode }));
    written.length = 0;
    const stopped = await runLine({ stages: [{ command: "p9slow", args: [] }, { command: "grep", args: ["l"] }], stdout: { path: "out.txt", append: false } },
      [rec("p9slow"), rec("grep", ["l"])], pctx);
    check("a line stopped before its last command writes nothing, and says so",
      eq(written, []) && /out\.txt: not written — the line was stopped/.test(stopped.output), show({ written, out: stopped.output }));
    written.length = 0;
    const lateCrash = await runLine({ stages: [{ command: "p9late", args: [] }], stdout: { path: "out.txt", append: false } }, [rec("p9late")], pctx);
    check("a last command that crashed after the limit passed says it failed, not that the line was stopped",
      eq(written, []) && lateCrash.exitCode === 1 && /out\.txt: not written — the last command failed/.test(lateCrash.output) && !/time limit/.test(lateCrash.output),
      show({ written, out: lateCrash.output }));
    proc.pipelineTimeLimitMs = savedLimit;
    written.length = 0;
    const crashed = await runLine({ stages: [{ command: "echo", args: ["x"] }, { command: "p9boom", args: [] }], stdout: { path: "out.txt", append: false } },
      [rec("echo", ["x"]), rec("p9boom")], pctx);
    check("a last command that crashed writes nothing (was: the file replaced by what came before the crash)",
      eq(written, []) && crashed.exitCode === 1 && /p9boom: command failed/.test(crashed.output) && /out\.txt: not written — the last command failed/.test(crashed.output),
      show({ written, out: crashed.output }));
    written.length = 0;
    const errored = await runLine({ stages: [{ command: "p9err", args: [] }], stdout: { path: "out.txt", append: false } }, [rec("p9err")], pctx);
    const grepMissed = await runLine({ stages: [{ command: "echo", args: ["x"] }, { command: "grep", args: ["zzz"] }], stdout: { path: "out.txt", append: false } },
      [rec("echo", ["x"]), rec("grep", ["zzz"])], pctx);
    check("a last command that RETURNED an error writes nothing (was: `>` emptied the file); grep's no-match still empties it, as in a shell",
      eq(written, [{ path: "/out.txt", text: "" }]) && /p9err: database error/.test(errored.output) && /out\.txt: not written — the last command failed/.test(errored.output)
        && grepMissed.exitCode === 1 && !/not written/.test(grepMissed.output),
      show({ written, err: errored.output, grep: grepMissed.output }));
    check("`ran`: every command of a line that ran all of them", toFile.ran === 1 && toScreen.ran === 2 && grepMissed.ran === 2 && crashed.ran === 2, show([toFile.ran, toScreen.ran, grepMissed.ran, crashed.ran]));
    const noStdin = await runLine({ stages: [{ command: "p9x", args: [] }], stdinPath: "nope.txt" }, [rec("p9x")], pctx);
    const noCtx = await runLine({ stages: [{ command: "p9x", args: [] }], stdout: { path: "out.txt", append: false } }, [rec("p9x")],
      { ...pctx, gameStateManager: { getSession: () => null } });
    const badTarget = await runLine({ stages: [{ command: "p9x", args: [] }], stdout: { path: "out.txt", append: false } }, [rec("p9x")],
      { ...pctx, fileService: { ...stubFs, updateFileContent: async () => ({ success: false, message: "Permission denied", error: "PERMISSION_DENIED" }) } });
    check("a line refused before any command runs — missing `<` file, no file system, unwritable `>` — ran nothing (executeCommand then gives back its slots and logs nothing)",
      [noStdin, noCtx, badTarget].every((r) => r.refusedBefore && r.ran === 0 && !r.success) && /out\.txt: /.test(badTarget.output),
      show({ stdin: noStdin.output, ctx: noCtx.output, target: badTarget.output }));
    let reads = 0;
    const both = await runLine({ stages: [{ command: "p9x", args: [] }], stdinPath: "in.txt", stdout: { path: "out.txt", append: false } }, [rec("p9x")],
      { ...pctx, fileService: { ...stubFs, readFile: async () => { reads++; return { success: true, data: { content: "x" } }; },
        updateFileContent: async () => ({ success: false, message: "Permission denied", error: "PERMISSION_DENIED" }) } });
    check("the `>` target is checked BEFORE `<` is read: a refused line has read, and earned, nothing (was: the read credit, then the refusal)",
      both.refusedBefore && reads === 0, show({ reads, out: both.output }));
  } finally {
    proc.pipelineTimeLimitMs = savedLimit;
    proc.commandMap.delete("p9x");
    proc.commandMap.delete("p9slow");
    proc.commandMap.delete("p9boom");
    proc.commandMap.delete("p9err");
    proc.commandMap.delete("p9late");
  }

  // ── P7 ── the RULE, not an example (fifth review 2026-12-26: five rounds
  // each found one cost charged at one site and not at another).
  console.log("\nP7 — what a line costs: slots = audit rows = counter = stats stages = the commands that RAN, over many kinds of line");
  {
    const { minigameRefusal } = await import("../src/services/commandModules/helpers");
    const uid = "cp7ledger0000000000000000";
    const progressRepo = getService<any>(TOKENS.PLAYER_PROGRESS_REPOSITORY);
    const saved = {
      validate: proc.validateAfterRateLimit, build: proc.buildCommandContext, log: proc.logCommandExecution, inc: progressRepo.incrementCounter,
    };
    const audit: string[] = [];
    let counter = 0;
    type FsMode = "ok" | "deny" | "throwOnWrite";
    let fsMode = "ok" as FsMode;
    const p7Fs = {
      updateFileContent: async (_s: string, _u: string, _p: string, text: string, append = false) => {
        if (fsMode === "deny") return { success: false, message: "Permission denied", error: "PERMISSION_DENIED" };
        if (fsMode === "throwOnWrite" && !(append && text === "")) throw new Error("p7 disk on fire");
        return { success: true, message: "ok" };
      },
      checkCreatable: async () => ({ success: true, message: "ok" }),
      createFile: async () => ({ success: true, message: "ok" }),
      readFile: async () => ({ success: false, message: "File not found", error: "NOT_FOUND" }),
    };
    const p7ctx: any = { ...pctx, userId: uid, fileService: p7Fs,
      gameStateManager: { getSession: () => ({ userId: uid, currentServerId: "srv-p7", currentDirectory: "/" }) } };
    const p7mods = ["p7ok", "p7refuse", "p7throw", "p7gate", "p7peek"];
    // What `stats` would count at the moment this command runs.
    let peeked = -1;
    proc.commandMap.set("p7peek", { ...fakeModule, commands: new Set(["p7peek"]), execute: async () => {
      peeked = ((proc.commandHistory.get(uid) ?? []) as any[]).reduce((n, c) => n + (c.stages ?? [c.command]).length, 0);
      return { success: true, output: "peek", timestamp: new Date() };
    } });
    proc.commandMap.set("p7ok", { ...fakeModule, commands: new Set(["p7ok"]), execute: async () => ({ success: true, output: "ok", timestamp: new Date() }) });
    proc.commandMap.set("p7refuse", { ...fakeModule, commands: new Set(["p7refuse"]),
      execute: async (cmd: any) => minigameRefusal(cmd) ?? { success: true, output: "played", timestamp: new Date() } });
    proc.commandMap.set("p7throw", { ...fakeModule, commands: new Set(["p7throw"]), execute: async () => { throw new Error("p7 kaboom"); } });
    proc.commandMap.set("p7gate", { ...fakeModule, commands: new Set(["p7gate"]), execute: async () => ({ success: true, output: "never", timestamp: new Date() }) });
    // The skill gate: a refusal from validateCommand's later checks.
    proc.validateAfterRateLimit = async (_u: string, parsed: any) =>
      [parsed.command, ...(parsed.pipeline?.stages ?? []).map((s: any) => s.command)].includes("p7gate") ? { valid: false, error: "p7gate: skill too low" } : { valid: true };
    proc.buildCommandContext = async () => p7ctx;
    proc.logCommandExecution = async (_u: string, record: any) => { audit.push(record.command); };
    progressRepo.incrementCounter = async () => { counter++; };
    try {
      const lines: Array<{ line: string; ran: number; mode?: FsMode; why: string }> = [
        { line: "p7ok", ran: 1, why: "a command" },
        { line: "nosuchp7", ran: 1, why: "an unknown command costs one, as alone it always has" },
        { line: "echo a | p7ok", ran: 2, why: "a pipeline that ran" },
        { line: "echo a | grep b", ran: 2, why: "text commands only, grep's no-match exit 1" },
        { line: "p7ok | nosuchp7", ran: 1, why: "a pipeline naming an unknown command ran nothing: one, for the unknown (was: every stage)" },
        { line: "echo a | p7ok > out.txt", ran: 0, mode: "deny", why: "a `>` target refused before it ran" },
        { line: "wc -l < missing.txt", ran: 0, why: "a `<` file missing" },
        { line: "p7refuse | wc -l", ran: 1, why: "a stage refused in a pipe stops the line: wc never ran (was: stats counted it)" },
        { line: "echo a | p7refuse | wc -l", ran: 2, why: "…the refusal second" },
        { line: "p7throw", ran: 1, why: "a command that throws ran" },
        { line: "echo a | p7ok > out.txt", ran: 2, mode: "throwOnWrite", why: "the `>` write throws after both ran (was: nothing settled)" },
        { line: "p7gate", ran: 0, why: "a skill gate's refusal" },
        { line: "echo a | p7gate", ran: 0, why: "…in a pipeline" },
      ];
      const rows: string[] = [];
      let allOk = true;
      for (const l of lines) {
        proc.rateLimitMap.delete(uid);
        proc.commandHistory.delete(uid);
        audit.length = 0;
        counter = 0;
        fsMode = l.mode ?? "ok";
        const parsed = proc.parseCommand(uid, l.line);
        if (!parsed.isValid) { rows.push(`${l.line}: did not parse (${parsed.error})`); allOk = false; continue; }
        const res = await proc.executeCommand(uid, parsed, {});
        // The throw cases must really have thrown out of the line, or they test nothing.
        const resText = Array.isArray(res.output) ? res.output.join("\n") : String(res.output ?? "");
        if ((l.line === "p7throw" || l.mode === "throwOnWrite") && !/Command execution failed/.test(resText)) {
          rows.push(`BAD ${l.line}: did not reach the throw path (${resText.slice(0, 60)})`);
          allOk = false;
        }
        await new Promise((r) => setTimeout(r, 20)); // the counter and the log are fire-and-forget
        const slots = (proc.rateLimitMap.get(uid) ?? []).length;
        const hist: any[] = proc.commandHistory.get(uid) ?? [];
        // What helpCommands' `stats` counts: each entry's stages, or its command.
        const stats = hist.reduce((n, c) => n + (c.stages ?? [c.command]).length, 0);
        const ok = slots === l.ran && audit.length === l.ran && counter === l.ran && stats === l.ran && hist.length === (l.ran > 0 ? 1 : 0);
        if (!ok) allOk = false;
        rows.push(`${ok ? "ok " : "BAD"} ${l.line}${l.mode ? ` [${l.mode}]` : ""} — ran ${l.ran}: slots ${slots}, audit ${audit.length}, counter ${counter}, stats ${stats}, history ${hist.length} (${l.why})`);
      }
      for (const r of rows) console.log(`    ${r}`);
      check("for every line above, slots spent, audit rows, commandsExecuted and stats stages all equal the commands that ran, and history holds the line exactly when one did",
        allOk, rows.filter((r) => r.startsWith("BAD")).join(" | "));
      const seen: number[] = [];
      for (const line of ["echo a | p7peek | wc -l", "echo a | echo b | p7peek", "p7peek"]) {
        proc.rateLimitMap.delete(uid);
        proc.commandHistory.delete(uid);
        peeked = -1;
        await proc.executeCommand(uid, proc.parseCommand(uid, line), {});
        seen.push(peeked);
      }
      check("while a pipeline runs, its history entry lists the commands started so far — a `stats` in the line counts them and itself (sixth review: it counted the line as its first command)",
        eq(seen, [2, 3, 1]), show(seen));
    } finally {
      proc.validateAfterRateLimit = saved.validate;
      proc.buildCommandContext = saved.build;
      proc.logCommandExecution = saved.log;
      progressRepo.incrementCounter = saved.inc;
      for (const m of p7mods) proc.commandMap.delete(m);
      proc.rateLimitMap.delete(uid);
      proc.commandHistory.delete(uid);
    }
  }

  {
    const long = "a".repeat(501);
    const asValue = proc.parseCommand("u-flagv", `forum post f --tags ${long} t b`);
    const asArg = proc.parseCommand("u-flagv", `forum post f ${long} b`);
    check("a flag's value is validated like an argument: a 501-character --tags is refused, as a 501-character title is (the splitter takes it out of args)",
      asValue.isValid === false && /too long/.test(asValue.error ?? "") && asArg.isValid === false, show([asValue.error, asArg.error]));
  }

  // Eighth review 2026-12-26: the per-word caps (50 words, 500 characters a
  // word) are for VALUES. Free text is bounded by the line (1000) alone —
  // quoted, the chat dialog's 540-character message was one argument too
  // long; bare, a 51-word message had too many arguments.
  console.log("\nP3b2 — free text is bounded by the line, values by the per-word caps");
  {
    const words = Array.from({ length: 60 }, (_, i) => `word${i}xx`).join(" ");
    const big = "y".repeat(600);
    const p = (line: string) => proc.parseCommand("u-text", line);
    const ok = (line: string) => { const r = p(line); return r.isValid === true ? true : r.error; };
    const refused = (line: string, re: RegExp) => { const r = p(line); return r.isValid === false && re.test(r.error ?? "") ? true : (r.error ?? "accepted"); };
    const cases: Array<[string, true | string]> = [
      ["a quoted 600-character message (msg)", ok(`msg bob "${big}"`)],
      ["a bare 60-word message (msg)", ok(`msg bob ${words}`)],
      ["a 600-character mail body after its subject", ok(`mail bob subj "${big}"`)],
      ["a 60-word forum reply", ok(`forum reply f 3 ${words}`)],
      ["a 600-character admin broadcast", ok(`admin broadcast ${big}`)],
      ["a 600-character expression (calc)", ok(`calc ${"1+".repeat(300)}1`)],
      ["a 600-character message in a later stage (echo x | msg bob \"…\")", ok(`echo x | msg bob "${big}"`)],
      ["a bare 60-word message in a later stage", ok(`echo x | msg bob ${words}`)],
      ["CONTROL: a 501-character recipient is still refused", refused(`msg ${"r".repeat(501)} hi`, /too long/)],
      ["CONTROL: a 501-character mail subject is still refused", refused(`mail bob ${"s".repeat(501)} hi`, /too long/)],
      ["CONTROL: a 501-character recipient in a later stage is still refused", refused(`echo x | msg ${"r".repeat(501)} hi`, /too long/)],
      ["CONTROL: a raw-text command with no free text (chat) caps every word", refused(`chat ${"c".repeat(501)}`, /too long/)],
      ["CONTROL: any other command caps every word (cat)", refused(`cat ${"f".repeat(501)}`, /too long/)],
      ["CONTROL: any other command caps the word count (cat, 60 words)", refused(`cat ${words}`, /Too many/)],
      // Ninth review: echo and upload's text is free text too (SHELL_TEXT_FROM).
      ["echo: a quoted 600-character text, redirected", ok(`echo "${big}" > notes.txt`)],
      ["echo: 60 words into a pipeline", ok(`echo ${words} | msg bob`)],
      ["upload: a 600-character content after the file name", ok(`upload notes.txt "${big}"`)],
      ["CONTROL: upload's file name is still capped", refused(`upload ${"f".repeat(501)} hi`, /too long/)],
      ["CONTROL: free text with a null byte is refused", refused(`msg bob a\0b`, /null/)],
      ["the line itself is still capped, and says so in numbers", refused(`msg bob ${"z".repeat(1000)}`, /1008 characters.*at most 1000/)],
    ];
    for (const [name, result] of cases) check(name, result === true, show(result));
    const from = (line: string) => { const r = L.planLine(line); return r.kind === "command" ? r.textFrom : `<${r.kind}>`; };
    check("textFrom is where the handler's free text starts — flags and a flag's value not counted, a command with no free text has all its words as values",
      from(`forum post f --tags x "T" body`) === 3 && from(`msg -e bob hi`) === 1 && from(`admin kick "Bad Guy" spam`) === 2
        && from(`chat add bob`) === 2 && from(`msg bob`) === 1 && from(`calc 1+1`) === 0 && from(`ls -l`) === undefined,
      show([from(`forum post f --tags x "T" body`), from(`msg -e bob hi`), from(`admin kick "Bad Guy" spam`), from(`chat add bob`), from(`ls -l`)]));
    const parsed = p(`msg bob "${big}"`);
    check("the quoted message arrives as ONE argument, whole", parsed.args?.[1] === big, show(parsed.args?.map((a: string) => a.length)));
  }

  console.log("\nP3c — rate limit: when a multi-command line can retry");
  {
    const now = Date.now();
    proc.rateLimitMap.set("u-rl", [now - 900, now - 800, ...Array(6).fill(now - 100)]);
    const r = proc.checkRateLimit("u-rl", 5);
    // 8 in the window + 5 > 10: three must expire — the third oldest (now-100) is the one to wait for.
    const wait = r.details?.remainingTime ?? -1;
    check("a 5-command line behind 8 recent ones is told to wait until THREE slots free (~900 ms), not one (~100 ms)",
      r.valid === false && wait > 850 && wait <= 900, show({ valid: r.valid, wait }));
    check("…and the player is told it: \"Try again in 0.9s.\" (the wait was computed, then dropped)",
      /Try again in 0\.9s\.$/.test(r.error ?? ""), show(r.error));
    proc.rateLimitMap.delete("u-rl");

    // Refund: only the refused line's own slots, never another line's.
    const t0 = Date.now();
    proc.rateLimitMap.set("u-rl", []);
    const a = proc.checkRateLimit("u-rl", 3);
    proc.rateLimitMap.get("u-rl")!.push(...Array(4).fill(t0 + 5)); // another line, validated meanwhile
    proc.refundRateLimit("u-rl", a.slot);
    const left = [...proc.rateLimitMap.get("u-rl")!];
    check("a refund removes the refused line's slots, not the newest (which were another line's)",
      a.valid && a.slot?.cost === 3 && eq(left, Array(4).fill(t0 + 5)), show(left));
    proc.rateLimitMap.set("u-rl", [...Array(5).fill(t0 + 9)]);
    proc.refundRateLimit("u-rl", { takenAt: t0 - 5000, cost: 3 });
    check("…and once its own have expired there is nothing to give back (the newest belong to a line that ran)",
      proc.rateLimitMap.get("u-rl")!.length === 5, show(proc.rateLimitMap.get("u-rl")));
    proc.rateLimitMap.delete("u-rl");
  }

  // ── P4 ──
  console.log("\nP4 — every minigame start site refuses inside a pipe");
  const dir = "src/services/commandModules";
  const sites: string[] = [];
  const unguarded: string[] = [];
  const GUARD = /\bminigameRefusal\(|\bcanSpawnProcess\(|\bspawnBackgroundProcess\(/;
  for (const f of readdirSync(dir).filter((n) => n.endsWith(".ts"))) {
    const src = readFileSync(`${dir}/${f}`, "utf8");
    const sf = ts.createSourceFile(f, src, ts.ScriptTarget.Latest, true);
    const methods = new Map<string, string>();
    sf.forEachChild(function visit(node) {
      if (ts.isMethodDeclaration(node) && node.name && ts.isIdentifier(node.name)) {
        methods.set(node.name.text, stripComments(node.getText(sf)));
      }
      node.forEachChild(visit);
    });
    for (const [name, body] of methods) {
      // A NEW challenge for the client: `challenge:` or `connectionChallenge:`
      // (an answer's `nextChallenge` continues a panel already open).
      if (!/\b(challenge|connectionChallenge):\s*publicChallenge\(/.test(body)) continue;
      sites.push(`${f}:${name}`);
      if (GUARD.test(body)) continue;
      const callers = [...methods].filter(([, b]) => b.includes(`this.${name}(`));
      if (callers.length === 0 || !callers.every(([, b]) => GUARD.test(b))) unguarded.push(`${f}:${name} (callers: ${callers.map(([n]) => n).join(", ") || "none"})`);
    }
  }
  check("PRECONDITION: the scan finds the start sites (hack, crack, crack.storm, sweep, breach, whois.crack, connect)", sites.length >= 7, sites.join(", "));
  check("each guards itself or is reached only through guarded callers", unguarded.length === 0, unguarded.join("; "));
  // Work done before a refusal is not undone by it (code review 2026-12-25):
  // download's read earns; connect's key redemption is permanent.
  const before = (file: string, method: string, guard: string, work: string) => {
    const src = readFileSync(`${dir}/${file}`, "utf8");
    const sf = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true);
    let body = "";
    sf.forEachChild(function visit(node) {
      if (ts.isMethodDeclaration(node) && node.name.getText(sf) === method) body = stripComments(node.getText(sf));
      node.forEachChild(visit);
    });
    const g = body.indexOf(`${guard}(`), w = body.indexOf(`${work}(`);
    return { ok: g >= 0 && w >= 0 && g < w, g, w };
  };
  const dl = before("fileCommands.ts", "handleDownload", "backgroundRefusal", "readFile");
  const ck = before("networkCommands.ts", "handleConnect", "minigameRefusal", "redeemAccessKey");
  check("download refuses in a pipe BEFORE its read (which earns); connect BEFORE redeeming a key", dl.ok && ck.ok, show({ dl, ck }));
  const conn = (() => {
    const src = stripComments(readFileSync(`${dir}/networkCommands.ts`, "utf8"));
    const at = src.indexOf("redeemAccessKey(");
    const window = src.slice(Math.max(0, src.lastIndexOf("access.requiresKey && offeredKey", at)), at);
    return /if \(\(await handshakeCheck\(\)\)\.needed\) \{\s*const inPipe = minigameRefusal\(command\);/.test(window);
  })();
  check("…and connect refuses there only when a handshake would start (a revisit with none connects; a wrong key is told so)", conn);

  // ── P8 ── each raw-text command's declared layout against its handler.
  console.log("\nP8 — every raw-text command's RawTextLayout matches what its handler reads (fifth review 2026-12-26)");
  /** Each raw-text command's subcommands, as its handler names them — P9 uses them. */
  const handlerSubs = new Map<string, string[]>();
  {
    const MODS = "src/services/commandModules";
    const parsed = new Map<string, { text: string; sf: ts.SourceFile }>();
    const fileOf = (f: string) => {
      if (!parsed.has(f)) {
        const text = stripComments(readFileSync(`${MODS}/${f}`, "utf8"));
        parsed.set(f, { text, sf: ts.createSourceFile(f, text, ts.ScriptTarget.Latest, true) });
      }
      return parsed.get(f)!;
    };
    const methodOf = (f: string, name: string): ts.MethodDeclaration | undefined => {
      let found: ts.MethodDeclaration | undefined;
      fileOf(f).sf.forEachChild(function visit(n) {
        if (ts.isMethodDeclaration(n) && n.name && ts.isIdentifier(n.name) && n.name.text === name) found = n;
        else n.forEachChild(visit);
      });
      return found;
    };
    // Free-text sites: an argument array joined with spaces, from some index.
    const ROOTS = new Set(["command.args", "command.args?", "args", "filteredArgs"]);
    type Site = { index: number; sub: string; root: string };
    const sitesOf = (f: string, m: ts.MethodDeclaration): Site[] => {
      const { sf } = fileOf(f);
      const body = m.getText(sf);
      const start = m.getStart(sf);
      // subCommand blocks: `if (subCommand === "x") { … }` → [from, to, x]
      const blocks: Array<[number, number, string]> = [];
      m.forEachChild(function visit(n) {
        if (ts.isIfStatement(n)) {
          const sub = /^subCommand === "([\w.]+)"$/.exec(n.expression.getText(sf).trim());
          if (sub) blocks.push([n.thenStatement.getStart(sf), n.thenStatement.getEnd(), sub[1]!]);
        }
        n.forEachChild(visit);
      });
      const out: Site[] = [];
      for (const mm of body.matchAll(/([A-Za-z_][\w.]*\??)\.(?:slice\((\d+)\)\.)?join\(\s*" "\s*\)/g)) {
        const pos = start + mm.index!;
        const block = blocks.find(([a, b]) => pos >= a && pos < b);
        out.push({ index: mm[2] === undefined ? 0 : Number(mm[2]), sub: block?.[2] ?? "", root: mm[1]! });
      }
      return out;
    };
    const subsOf = (f: string, m: ts.MethodDeclaration) => [...m.getText(fileOf(f).sf).matchAll(/subCommand === "([\w.]+)"/g)].map((x) => x[1]!);
    /**
     * Every flag literal in the method: read through `….flags[…]` (the
     * splitter's), or anywhere else — a handler searching its own arguments
     * for a flag (sixth review 2026-12-26: `-e` taken out of a message).
     */
    const flagsOf = (f: string, m: ts.MethodDeclaration) => {
      const viaFlags: string[] = [];
      const elsewhere: string[] = [];
      m.forEachChild(function visit(n) {
        if (ts.isStringLiteral(n) && /^-{1,2}[a-z][a-z-]*$/.test(n.text)) {
          const p = n.parent;
          const ok = ts.isElementAccessExpression(p) && p.argumentExpression === n && /\bflags$/.test(p.expression.getText(fileOf(f).sf).replace(/\?$/, ""));
          (ok ? viaFlags : elsewhere).push(n.text);
        }
        n.forEachChild(visit);
      });
      return { viaFlags, elsewhere };
    };
    const declaredOf = (list: RawTextLayout["flags"]): string[] =>
      !list ? [] : Array.isArray(list) ? [...(list as readonly string[])] : Object.values(list as Record<string, readonly string[]>).flat();
    const dispatched = (f: string, cmd: string) => {
      const after = fileOf(f).text.split(`case "${cmd}":`)[1];
      return after ? /this\.(\w+)\(/.exec(after)?.[1] : undefined;
    };
    const valuesOf = (cmd: string, sub: string) => {
      const l = L.RAW_TEXT_COMMANDS.get(cmd)!;
      return typeof l.values === "number" ? l.values : l.values(sub);
    };

    type Entry = { cmd: string; file: string; method: string; sub?: string; bySub?: boolean };
    const entries: Entry[] = [
      ...["msg", "dm", "message"].map((cmd) => ({ cmd, file: "socialCommands.ts", method: "handleMsg" })),
      { cmd: "mail", file: "socialCommands.ts", method: "handleMail", bySub: true },
      { cmd: "forum", file: "socialCommands.ts", method: "handleForum", bySub: true },
      { cmd: "chat", file: "socialCommands.ts", method: "handleChatCommand" },
      { cmd: "contact", file: "socialCommands.ts", method: "handleContact" },
      { cmd: "key.contact", file: "fragmentCommands.ts", method: "handleKeyContact" },
      { cmd: "write", file: "systemCommands.ts", method: "handleWriteFile" },
      ...["calc", "expr", "math"].map((cmd) => ({ cmd, file: "mathCommands.ts", method: "handleCalculate" })),
      { cmd: "set", file: "mathCommands.ts", method: "handleSetVariable" },
      { cmd: "decode", file: "mathCommands.ts", method: "handleDecode" },
      // admin: one handler per subcommand, read from its switch
      ...[...fileOf("adminCommands.ts").text.matchAll(/case "([\w.]+)":\s*return (?:await )?this\.(\w+)\(/g)]
        .map((x) => ({ cmd: "admin", sub: x[1]!, file: "adminCommands.ts", method: x[2]! })),
    ];
    const problems: string[] = [];
    let siteCount = 0;
    let flagLiterals = 0;
    const flagsSeen = new Map<string, Set<string>>();
    for (const e of entries) {
      const where = `${e.cmd}${e.sub ? ` ${e.sub}` : ""} (${e.method})`;
      const m = methodOf(e.file, e.method);
      if (!m) { problems.push(`${where}: no such method`); continue; }
      if (e.cmd !== "admin" && dispatched(e.file, e.cmd) !== e.method) problems.push(`${where}: \`case "${e.cmd}"\` dispatches to ${dispatched(e.file, e.cmd)}`);
      const sites = sitesOf(e.file, m);
      for (const s of sites) if (!ROOTS.has(s.root)) problems.push(`${where}: \`${s.root}.join(" ")\` — not an argument array this check knows; read it and extend ROOTS or the layout`);
      const known = sites.filter((s) => ROOTS.has(s.root));
      siteCount += known.length;
      if (process.env.P8_DEBUG) console.log(`      ${where}: ${known.map((s) => `${s.root}@${s.index}${s.sub ? `[${s.sub}]` : ""}`).join(", ") || "-"}`);
      const subs = e.bySub ? ["", ...new Set(subsOf(e.file, m))] : [e.sub ?? ""];
      handlerSubs.set(e.cmd, [...(handlerSubs.get(e.cmd) ?? []), ...subs.filter(Boolean)]);
      // A per-subcommand flag list with a "*" default: every subcommand the
      // handler names needs its own key, or it inherits the flags (seventh
      // review: mail's `decrypt` took -e).
      for (const list of [L.RAW_TEXT_COMMANDS.get(e.cmd)!.flags, L.RAW_TEXT_COMMANDS.get(e.cmd)!.valueFlags]) {
        if (list && !Array.isArray(list) && Object.hasOwn(list, "*")) {
          for (const sub of subs.filter(Boolean)) if (!Object.hasOwn(list, sub)) problems.push(`${where}: names the subcommand "${sub}", which has no key in its "*" flag list — it inherits the default flags`);
        }
      }
      for (const sub of subs) {
        const here = e.bySub ? known.filter((s) => s.sub === sub) : known;
        const declared = valuesOf(e.cmd, sub);
        const label = `${where}${e.bySub ? ` sub "${sub || "(default)"}"` : ""}`;
        if (!Number.isFinite(declared) && here.length > 0) problems.push(`${label}: declares no free text, the handler joins from ${here.map((s) => s.index).join(",")}`);
        if (Number.isFinite(declared) && here.length === 0 && !e.bySub) problems.push(`${label}: declares free text from ${declared}, the handler joins none`);
        for (const s of here) if (s.index !== declared) problems.push(`${label}: declares free text from ${declared}, the handler joins from ${s.index}`);
      }
      const declaredFlags = new Set([...declaredOf(L.RAW_TEXT_COMMANDS.get(e.cmd)!.flags), ...declaredOf(L.RAW_TEXT_COMMANDS.get(e.cmd)!.valueFlags)]);
      const { viaFlags, elsewhere } = flagsOf(e.file, m);
      for (const f of elsewhere) problems.push(`${where}: "${f}" appears outside a \`.flags[…]\` read — flags are the splitter's; read command.flags`);
      flagLiterals += viaFlags.length;
      for (const f of viaFlags) {
        if (!declaredFlags.has(f)) problems.push(`${where}: the handler reads the flag ${f}, the layout does not declare it`);
        (flagsSeen.get(e.cmd) ?? flagsSeen.set(e.cmd, new Set()).get(e.cmd)!).add(f);
      }
    }
    for (const [cmd, l] of L.RAW_TEXT_COMMANDS) {
      if (!entries.some((e) => e.cmd === cmd)) problems.push(`${cmd}: in RAW_TEXT_COMMANDS, not checked here — add its handler`);
      for (const f of [...declaredOf(l.flags), ...declaredOf(l.valueFlags)]) if (!flagsSeen.get(cmd)?.has(f)) problems.push(`${cmd}: declares the flag ${f}, no handler reads it`);
    }
    // Shell-parsed free text (SHELL_TEXT_FROM, ninth review): each index is
    // where its handler's one join starts.
    const shellText: Record<string, [string, string]> = { echo: ["systemCommands.ts", "handleEcho"], upload: ["fileCommands.ts", "handleUpload"] };
    for (const [cmd, from] of L.SHELL_TEXT_FROM) {
      const at = Object.hasOwn(shellText, cmd) ? shellText[cmd] : undefined;
      if (!at) { problems.push(`${cmd}: in SHELL_TEXT_FROM, not checked here — add its handler`); continue; }
      const m = methodOf(at[0], at[1]);
      if (!m) { problems.push(`${cmd}: no method ${at[1]}`); continue; }
      if (dispatched(at[0], cmd) !== at[1]) problems.push(`${cmd}: \`case "${cmd}"\` dispatches to ${dispatched(at[0], cmd)}`);
      const sites = sitesOf(at[0], m).filter((x) => ROOTS.has(x.root));
      siteCount += sites.length;
      if (sites.length !== 1 || sites[0]!.index !== from) problems.push(`${cmd}: declares free text from ${from}, the handler joins from ${sites.map((x) => x.index).join(",") || "nowhere"}`);
    }
    const adminSubs = entries.filter((e) => e.cmd === "admin").length;
    check(`each raw-text handler slices its free text where its layout says, and reads only declared flags (${entries.length} handlers, ${adminSubs} of them admin subcommands)`,
      // Floors, so a parse that finds nothing cannot pass: 20 free-text sites as of 2026-12-26.
      problems.length === 0 && adminSubs >= 10 && siteCount >= 20 && flagLiterals >= 6, problems.join(" | ") || `admin subcommands ${adminSubs}, free-text sites ${siteCount}, flag reads ${flagLiterals}`);
  }

  // ── P9 ── the flag rule, generated over every command × subcommand × flag × position.
  console.log("\nP9 — the raw-text flag rule over every command, subcommand, flag and position, first and later in a pipeline (seventh review 2026-12-26)");
  {
    type Plan = ReturnType<typeof plan>;
    const ODD = ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf"];
    const asList = (x: RawTextLayout["flags"]): Record<string, readonly string[]> | readonly string[] | undefined => x as never;
    /** What the layout declares for `sub` — read here independently, own keys only. */
    const spec = (cmd: string, sub: string, which: "flags" | "valueFlags"): readonly string[] => {
      const list = asList(L.RAW_TEXT_COMMANDS.get(cmd)![which]);
      if (!list) return [];
      if (Array.isArray(list)) return list;
      const rec = list as Record<string, readonly string[]>;
      return Object.hasOwn(rec, sub) ? rec[sub]! : Object.hasOwn(rec, "*") ? rec["*"]! : [];
    };
    const allOf = (cmd: string, which: "flags" | "valueFlags") => {
      const list = asList(L.RAW_TEXT_COMMANDS.get(cmd)![which]);
      return !list ? [] : Array.isArray(list) ? [...list] : Object.values(list as Record<string, readonly string[]>).flat();
    };
    const valuesFor = (cmd: string, sub: string) => { const v = L.RAW_TEXT_COMMANDS.get(cmd)!.values; return typeof v === "number" ? v : v(sub); };
    const stageOf = (p: Plan) => p.kind === "pipeline" ? p.plan.stages[1] : p.kind === "error" ? { error: p.message } : { odd: p.kind };
    const firstOf = (p: Plan) => p.kind === "command" ? { command: p.command, args: p.args, ...(p.flags ? { flags: p.flags } : {}), ...(p.textFrom !== undefined ? { textFrom: p.textFrom } : {}) } : p.kind === "error" ? { error: p.message } : { odd: p.kind };
    const problems: string[] = [];
    let lines = 0;
    for (const cmd of L.RAW_TEXT_COMMANDS.keys()) {
      const perSubKeys = (["flags", "valueFlags"] as const).flatMap((w) => { const l = asList(L.RAW_TEXT_COMMANDS.get(cmd)![w]); return l && !Array.isArray(l) ? Object.keys(l).filter((k) => k !== "*") : []; });
      const subs = [...new Set(["", "bob", ...(handlerSubs.get(cmd) ?? []), ...perSubKeys, ...ODD])];
      const valueFlags = new Set(allOf(cmd, "valueFlags"));
      const candidates = [...new Set([...allOf(cmd, "flags"), ...valueFlags, "-e", "--encrypt", "--tags", "--proxy"])];
      for (const sub of subs) {
        const lead = sub ? `${sub} ` : "";
        for (const f of candidates) {
          const isValue = valueFlags.has(f);
          const declaredAnywhere = allOf(cmd, "flags").includes(f) || valueFlags.has(f);
          const F = isValue ? `${f} v1` : f;
          const Fq = isValue ? `"${f}" v1` : `"${f}"`;
          const takes = (resolved: string) => spec(cmd, resolved, "flags").includes(f) || spec(cmd, resolved, "valueFlags").includes(f);
          const numeric = typeof L.RAW_TEXT_COMMANDS.get(cmd)!.values === "number" && L.RAW_TEXT_COMMANDS.get(cmd)!.values === 0;
          const withWords = (sub || "w1").toLowerCase();
          const cases: Array<{ t: string; line: string; resolved: string; expect: (p: Plan) => string | null; sameLater: "all" | "flags" }> = [
            { t: "before", line: `${cmd} ${F} ${lead}w1 w2 w3 w4 w5`, resolved: numeric ? "" : withWords, sameLater: "all",
              expect: (p) => takes(numeric ? "" : withWords)
                ? (p.kind === "command" && p.flags?.[f] !== undefined ? null : "a flag before the subcommand that it takes was not taken")
                : declaredAnywhere
                  ? (p.kind === "error" ? null : "a flag before the subcommand that it does NOT take was not refused")
                  : (p.kind === "command" && p.flags?.[f] === undefined && p.args[0] === f ? null : "a word that is no flag of this command was not kept as a word") },
            { t: "mid", line: `${cmd} ${lead}w1 w2 w3 w4 w5 ${F} w6`, resolved: numeric ? "" : withWords, sameLater: "all",
              expect: (p) => p.kind !== "command" ? `refused: ${p.kind === "error" ? p.message : p.kind}`
                : Number.isFinite(valuesFor(cmd, numeric ? "" : withWords)) && p.flags?.[f] !== undefined ? "a flag in the middle of the text was taken" : null },
            { t: "trailing", line: `${cmd} ${lead}w1 w2 w3 w4 w5 ${F}`, resolved: numeric ? "" : withWords, sameLater: "all",
              expect: (p) => p.kind !== "command" ? `refused: ${p.kind === "error" ? p.message : p.kind}`
                : takes(numeric ? "" : withWords) === (p.flags?.[f] !== undefined) ? null : `trailing flag taken=${p.flags?.[f] !== undefined}, declared=${takes(numeric ? "" : withWords)}` },
            { t: "quoted", line: `${cmd} ${lead}w1 w2 w3 w4 w5 ${Fq}`, resolved: numeric ? "" : withWords, sameLater: "flags",
              expect: (p) => p.kind === "command" && p.flags?.[f] === undefined ? null : "a QUOTED flag was taken (or the line refused)" },
            { t: "quoted-before", line: `${cmd} ${Fq} ${lead}w1 w2`, resolved: "", sameLater: "flags",
              expect: (p) => p.kind === "command" && p.flags?.[f] === undefined ? null : "a QUOTED flag before the subcommand was taken (or the line refused)" },
            ...(isValue ? [{ t: "bare-value", line: `${cmd} ${lead}w1 w2 w3 w4 w5 ${f}`, resolved: numeric ? "" : withWords, sameLater: "all" as const,
              expect: (p: Plan) => p.kind === "command" && p.flags?.[f] === undefined && p.args.at(-1) === f ? null : "a value flag with no value was taken (the word lost)" }] : []),
          ];
          for (const c of cases) {
            lines++;
            let first: Plan, later: Plan;
            try { first = plan(c.line); } catch (e) { problems.push(`THROW ${c.line}: ${(e as Error).message}`); continue; }
            try { later = plan(`echo x | ${c.line}`); } catch (e) { problems.push(`THROW echo x | ${c.line}: ${(e as Error).message}`); continue; }
            const why = c.expect(first);
            if (why) problems.push(`${c.t} \`${c.line}\`: ${why} → ${show(firstOf(first))}`);
            if (first.kind === "command") for (const name of Object.keys(first.flags ?? {})) {
              if (!(spec(cmd, c.resolved, "flags").includes(name) || spec(cmd, c.resolved, "valueFlags").includes(name)) && c.t !== "quoted-before")
                problems.push(`${c.t} \`${c.line}\`: took ${name}, which "${cmd} ${c.resolved}" does not declare`);
            }
            const a = firstOf(first), b = stageOf(later);
            const same = c.sameLater === "all" ? eq(a, b) : eq((a as { flags?: unknown }).flags ?? ("error" in a ? a.error : {}), (b as { flags?: unknown } | undefined)?.flags ?? (b && "error" in b ? b.error : {}));
            if (!same) problems.push(`${c.t} \`${c.line}\`: first ${show(a)} ≠ later-in-a-pipeline ${show(b)}`);
          }
        }
      }
    }
    // A subcommand named like a prototype property is an unknown subcommand,
    // in every lookup — flags and value words alike.
    for (const cmd of L.RAW_TEXT_COMMANDS.keys()) {
      const tail = (p: Plan) => (p.kind === "command" ? { args: p.args.slice(1), flags: p.flags ?? {} } : p.kind === "error" ? p.message : p.kind);
      const unknown = tail(plan(`${cmd} zzunknown x "a b" w -e --proxy`));
      for (const odd of ODD) {
        lines++;
        let got: unknown;
        try { got = tail(plan(`${cmd} ${odd} x "a b" w -e --proxy`)); } catch (e) { problems.push(`THROW ${cmd} ${odd}: ${(e as Error).message}`); continue; }
        if (!eq(got, unknown)) problems.push(`\`${cmd} ${odd} …\` ≠ an unknown subcommand: ${show(got)} vs ${show(unknown)}`);
      }
    }
    check(`no line throws; a flag is taken only where its subcommand declares it — before the subcommand (a flag of another subcommand there is refused), or ending the line — never mid-text, never quoted, never without its value; the same later in a pipeline (${lines} lines × 2)`,
      problems.length === 0 && lines >= 500, `${problems.length} problems: ${problems.slice(0, 6).join(" | ")}`);
  }

  // ── P5 / P6 ──
  console.log("\nP5 — end to end, on the dev server");
  let socket: any = null;
  try {
    const name = `p9p${Date.now().toString(36)}`;
    const res = await fetch(`${BASE}/api/auth/register`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username: name, email: `${name}@example.test`, password: "Passw0rd!p9p" }) });
    const body: any = await res.json();
    if (!res.ok) throw new Error(`register failed ${res.status}: ${JSON.stringify(body)}`);
    socket = ioClient(BASE, { auth: { token: body.token }, transports: ["websocket"] });
    await new Promise<void>((ok, bad) => { socket.on("connect", () => ok()); socket.on("connect_error", (e: Error) => bad(e)); setTimeout(() => bad(new Error("connect timeout")), 15000); });
    await new Promise((ok) => socket.emit("authenticated", (x: any) => ok(x)));
    // Paced: the socket allows 20 commands per 10 s per player (and the
    // processor 10 per second).
    const run = async (command: string) => { await new Promise((r) => setTimeout(r, 520)); return new Promise<any>((ok) => {
      const t = setTimeout(() => ok({ output: ["<timeout>"], exitCode: -1 }), 20000);
      socket.emit("command:execute", { command, terminalCols: 200 }, (r: any) => { clearTimeout(t); ok(r); });
    }); };
    const runNow = (command: string) => new Promise<any>((ok) => socket.emit("command:execute", { command, terminalCols: 200 }, (r: any) => ok(r)));
    const textOf = (r: any) => (Array.isArray(r?.output) ? r.output.join("\n") : String(r?.output ?? ""));
    await run("cd /");
    const me = await prisma.user.findUniqueOrThrow({ where: { username: name }, select: { id: true, homeServerId: true } });
    const home = me.homeServerId!;
    const fileFs = getService<any>(TOKENS.FILE_SERVICE);
    const nodeAt = async (n: string) => prisma.fileSystemNode.findFirst({ where: { serverId: home, name: n, parent: { parentId: null } } });

    const w1 = await run("echo hi there > notes.txt");
    check("`echo hi there > notes.txt`: silent, exit 0, the file holds the line and its newline",
      w1.exitCode === 0 && textOf(w1) === "" && (await nodeAt("notes.txt"))?.content === "hi there\n", show((await nodeAt("notes.txt"))?.content));
    const w2 = await run("echo second >> notes.txt");
    check("`>>` appends on its own line", w2.exitCode === 0 && (await nodeAt("notes.txt"))?.content === "hi there\nsecond\n", show((await nodeAt("notes.txt"))?.content));
    check("cat shows it without a blank last row", textOf(await run("cat notes.txt")) === "hi there\nsecond");
    const c1 = textOf(await run("cat notes.txt | wc -l")), c2 = textOf(await run("wc -l < notes.txt")), c3 = textOf(await run("wc -l notes.txt"));
    check("`cat f | wc -l`, `wc -l < f` and `wc -l f` agree", c1 === "2" && c2 === "2" && c3 === "2 notes.txt", show([c1, c2, c3]));
    await fileFs.createFile(home, me.id, "/exact.txt", "one\ntwo");
    await fileFs.createFile(home, me.id, "/crlf.txt", "a\r\nb\r\n");
    const e = [textOf(await run("wc -c exact.txt")), textOf(await run("cat exact.txt | wc -c")), textOf(await run("wc -c < exact.txt")),
      textOf(await run("wc -c crlf.txt")), textOf(await run("cat crlf.txt | wc -c")), textOf(await run("wc -c < crlf.txt"))];
    check("…and with no final newline, or CRLF lines, `wc -c` counts the same three ways", eq(e, ["7 exact.txt", "7", "7", "6 crlf.txt", "6", "6"]), show(e));
    const g1 = await run("cat notes.txt | grep sec"), g2 = await run("cat notes.txt | grep zzz");
    check("`cat f | grep x` filters; exit code is grep's", textOf(g1) === "second" && g1.exitCode === 0 && g2.exitCode === 1 && textOf(g2) === "");
    const listed = await fileFs.listDirectory(home, me.id, "/", "none");
    const names = (listed.data?.entries ?? []).map((x: any) => x.name);
    const lw = textOf(await run("ls | wc -l")), lg = textOf(await run("ls | grep notes"));
    check("`ls |` prints one plain name per line: `ls | wc -l` counts entries, `ls | grep` matches a name",
      lw === String(names.length) && lg === "notes.txt", show({ lw, lg, n: names.length }));
    const wq = await run(`write 'my q.txt' it's "quoted" 'here'`);
    const wqContent = (await nodeAt("my q.txt"))?.content;
    check("end to end: `write 'my q.txt' it's \"quoted\" 'here'` names the file `my q.txt` and writes the text as typed (third and fourth reviews)",
      wq.success === true && /^it's "quoted" 'here'\n?$/.test(wqContent ?? ""), show({ out: textOf(wq), wqContent }));
    const cm = await run("cat missing | wc -l");
    check("a failing first stage: its error is stderr (row 0), wc still prints 0", eq(cm.output, ["cat: missing: File not found: /missing", "0"]) && eq(cm.stderrLines, [0]), show(cm.output));
    const cp1 = await run("cat notes.txt > copy.txt");
    check("`cat f > g` copies the exact text", cp1.exitCode === 0 && (await nodeAt("copy.txt"))?.content === "hi there\nsecond\n");
    await run("cat notes.txt > notes.txt");
    check("`cat f > f` leaves f as it was (truncation comes after the run)", (await nodeAt("notes.txt"))?.content === "hi there\nsecond\n");
    const sc = await run("scan | grep x");
    check("`scan | grep x` is refused: background, run it on its own", sc.exitCode === 1 && /scan: runs in the background/.test(textOf(sc)), textOf(sc));
    const sw = await run("scan | wc -l");
    check("…and a refusal ends the line: no `wc` \"0\", exit 1 (was: wc ran on nothing and the line exited 0)",
      sw.exitCode === 1 && eq(sw.output, [L_REFUSED("scan")]), show(sw.output));
    const scr = await run("scan > out.txt");
    check("`scan > out.txt` is refused too, and leaves no out.txt behind", /runs in the background/.test(textOf(scr)) && (await nodeAt("out.txt")) === null);
    check("…and no scan process was started", !/scan/i.test(textOf(await run("ps")).replace(/PROCESSES/g, "")), "ps");
    const creates = () => prisma.auditLog.count({ where: { userId: me.id, action: "file_create" } });
    const c0 = await creates();
    await run("scan > out2.txt");
    await new Promise((ok) => setTimeout(ok, 300));
    check("…and a refused line creates nothing even for a moment: no create in the file log (was: created, then removed — the create's objective credit stayed)",
      (await creates()) === c0 && (await nodeAt("out2.txt")) === null, `${c0} → ${await creates()}`);
    await fileFs.createFile(home, me.id, "/enc.txt", "sealed", true);
    await fileFs.createFile(home, me.id, "/keep2.txt", "keep me too");
    const encBefore = (await nodeAt("enc.txt"))!.content;
    const enc = await run("rm keep2.txt >> enc.txt");
    check("`>>` into an encrypted file is refused BEFORE the line runs: rm deleted nothing, the file is unchanged",
      enc.exitCode === 1 && /Cannot append to encrypted file/.test(textOf(enc)) && (await nodeAt("keep2.txt")) !== null && (await nodeAt("enc.txt"))!.content === encBefore, textOf(enc));
    await fileFs.createFile(home, me.id, "/enc2.txt", "sealed", true);
    const encOver = await run("echo replaced > enc2.txt");
    check("POSITIVE: `>` still replaces an encrypted file, as `write` does (only appending needs its key)",
      encOver.exitCode === 0 && (await nodeAt("enc2.txt"))?.content === "replaced\n", textOf(encOver));
    const emptyAppend = await run("grep zzz notes.txt >> empty.txt");
    check("`>>` with no output still creates a missing file, empty (as a shell does)", emptyAppend.exitCode === 1 && (await nodeAt("empty.txt"))?.content === "", show((await nodeAt("empty.txt"))?.content));
    const dlp = await run("download notes.txt | wc -l");
    check("`download f | …` is refused as background, before anything else it does", /download: runs in the background/.test(textOf(dlp)) && dlp.exitCode === 1, textOf(dlp));
    const statsBefore = (await run("stats")).data;
    await run("cat notes.txt | grep sec | wc -l");
    const statsAfter = (await run("stats")).data;
    const used = (d: any, c: string) => d?.mostUsedCommands?.find((m: any) => m.command === c)?.count ?? 0;
    check("stats counts every command a pipeline ran (was: only the first stage) — the line, plus the `stats` itself",
      statsAfter?.totalCommands === statsBefore?.totalCommands + 4 && used(statsAfter, "grep") === used(statsBefore, "grep") + 1 && used(statsAfter, "wc") >= 1,
      show({ before: statsBefore?.totalCommands, after: statsAfter?.totalCommands, grep: [used(statsBefore, "grep"), used(statsAfter, "grep")] }));
    await run("connect home > conn.txt");
    const hist = textOf(await run("history 2"));
    check("history keeps the line as typed — one entry for a pipeline or a redirect (was: one per stage, no pipe, no file)",
      hist.includes("connect home > conn.txt") && hist.split("\n").filter((l: string) => /connect/.test(l)).length === 1,
      hist.split("\n").filter((l: string) => /connect|history/.test(l)).join(" / "));
    const cn = await run("connect 10.0.0.1 | wc -l");
    check("`connect <first visit> | …` is refused before the handshake starts", /connect: opens a minigame/.test(textOf(cn)), textOf(cn).split("\n")[0]);
    check("…so no connection challenge is waiting", /No active connection challenge/.test(textOf(await run("connect.abort"))));
    const calc = await run("calc 5 > 3");
    check("`calc 5 > 3` still compares, and writes no file named 3", textOf(calc) === "true" && (await nodeAt("3")) === null, textOf(calc));
    check("an apostrophe outside raw text is a syntax error", /syntax error: unterminated single quote/.test(textOf(await run("grep it's notes.txt"))));
    check("`pwd; ls` and `ls|wc` reach the planner (the first-word check stops at operators)",
      textOf(await run("pwd; ls")) === L.CHAINING_NOT_YET && /^\d+$/.test(textOf(await run("ls|wc -l"))));
    const nd = await run("echo x > /nope/f.txt");
    check("a target that cannot be written refuses the line", nd.exitCode === 1 && /^\/nope\/f\.txt: Directory not found/.test(textOf(nd)), textOf(nd));
    await fileFs.createFile(home, me.id, "/keep.txt", "keep me");
    const rmNope = await run("rm keep.txt > /nope/f.txt");
    check("…BEFORE it runs: `rm keep.txt > /nope/f.txt` deletes nothing", rmNope.exitCode === 1 && (await nodeAt("keep.txt")) !== null, textOf(rmNope));
    check("a later stage's name is held to the command-name alphabet", textOf(await run("ls | b@d")) === "Command contains invalid characters");
    check("a directory is not a target", /is a directory/.test(textOf(await run("echo x > /etc"))), textOf(await run("echo x > /etc")));
    const alone = textOf(await run("rootkit x")), piped = textOf(await run("ls | rootkit x"));
    check("every stage passes its own skill gate: `ls | rootkit x` is refused as `rootkit x` is", alone === piped && /Hacking/.test(piped), piped);
    await new Promise((ok) => setTimeout(ok, 1100));
    const ten = await runNow(`cat notes.txt${" | head".repeat(9)}`);
    const after10 = await runNow("pwd");
    check("each stage spends a rate-limit slot: a 10-stage line runs, and spends the second's budget (was: one slot per line)",
      ten.exitCode === 0 && textOf(ten) === "hi there\nsecond" && /Rate limit exceeded/.test(textOf(after10)), show([textOf(ten).slice(0, 30), textOf(after10)]));
    await new Promise((ok) => setTimeout(ok, 1100));
    const gated = await runNow(`ls | rootkit x${" | head".repeat(8)}`);
    const afterGated = await runNow("pwd");
    check("a line refused by a later check gives its slots back: the next command runs (was: a 10-stage refused line spent the second)",
      /Hacking/.test(textOf(gated)) && afterGated.exitCode === 0 && !/Rate limit/.test(textOf(afterGated)), show([textOf(gated).slice(0, 40), textOf(afterGated)]));
    await new Promise((ok) => setTimeout(ok, 1100));
    const badTarget = await runNow(`cat notes.txt${" | head".repeat(9)} > /nope/f.txt`);
    const afterBad = await runNow("pwd");
    check("…and so does a line whose `>` target is refused before it runs (third review 2026-12-25: it spent the second)",
      /\/nope\/f\.txt: /.test(textOf(badTarget)) && afterBad.exitCode === 0 && !/Rate limit/.test(textOf(afterBad)), show([textOf(badTarget), textOf(afterBad)]));
    await new Promise((ok) => setTimeout(ok, 1100));
    const stoppedEarly = await runNow(`scan${" | head".repeat(9)}`);
    const nine = await runNow(`cat notes.txt${" | head".repeat(8)}`);
    const tenth = await runNow("pwd");
    check("a line stopped early spends only the slots of the commands that ran: `scan | head ×9` (scan refused) costs ONE — nine more run, the next is refused (was: ten)",
      /scan/.test(textOf(stoppedEarly)) && nine.exitCode === 0 && /Rate limit exceeded/.test(textOf(tenth)), show([textOf(stoppedEarly).slice(0, 40), textOf(nine).slice(0, 20), textOf(tenth)]));
    await new Promise((ok) => setTimeout(ok, 1100));
    const eleven = await runNow(`cat notes.txt${" | head".repeat(10)}`);
    check("a line of more commands than the per-second budget is refused with its own reason (waiting would not help)",
      /Too many commands in one line: 11/.test(textOf(eleven)), textOf(eleven));
    await new Promise((ok) => setTimeout(ok, 1100));
    const count = (a: string) => prisma.auditLog.count({ where: { userId: me.id, action: a } });
    await new Promise((ok) => setTimeout(ok, 500)); // the log is fire-and-forget: let the last line's rows land
    const before = [await count("command:cat"), await count("command:wc")];
    await run("cat notes.txt | wc -l");
    await new Promise((ok) => setTimeout(ok, 500));
    const after = [await count("command:cat"), await count("command:wc")];
    check("the audit log records each stage", after[0] === before[0]! + 1 && after[1] === before[1]! + 1, show({ before, after }));
    const audit3 = async () => [await count("command:cat"), await count("command:wc"), await count("command:scan")];
    const b3 = await audit3();
    // Short enough that `history`'s box shows it whole (it cuts at ~30 characters of text).
    await run("wc -l notes.txt > /nq/z");
    await run("scan | wc -l");
    await new Promise((ok) => setTimeout(ok, 500));
    const a3 = await audit3();
    check("only commands that RAN are logged: a line refused before it runs logs nothing, `scan | wc -l` (scan refused) logs scan and not wc (was: a row per stage regardless)",
      a3[0] === b3[0] && a3[1] === b3[1] && a3[2] === b3[2]! + 1, show({ b3, a3 }));
    const hist3 = textOf(await run("history 3"));
    check("…and a line refused before it runs is not in history, as a skill-gate refusal is not; a line that ran is",
      !hist3.includes("wc -l notes.txt > /nq/z") && hist3.includes("scan | wc -l"), hist3.split("\n").slice(-4).join(" / "));

    console.log("\nP6 — fileService: the size cap, the append join");
    const { config } = await import("../src/config/environment");
    const limit = config.MAX_FILE_SIZE_MB * 1024 * 1024;
    const tooBig = await fileFs.createFile(home, me.id, "/big.txt", "x".repeat(limit + 1));
    check("createFile refuses past MAX_FILE_SIZE_MB (was: no write checked it)", tooBig.success === false && tooBig.error === "FILE_TOO_LARGE" && (await nodeAt("big.txt")) === null, tooBig.message);
    await fileFs.createFile(home, me.id, "/grow.txt", "x".repeat(limit - 2));
    const grow = await fileFs.updateFileContent(home, me.id, "/grow.txt", "abc", true);
    check("an append that would pass it is refused, the file unchanged", grow.success === false && grow.error === "FILE_TOO_LARGE" && (await nodeAt("grow.txt"))?.content?.length === limit - 2, grow.message);
    const atLimit = await fileFs.updateFileContent(home, me.id, "/grow.txt", "y", true);
    check("POSITIVE: up to the limit is fine (join newline + 1 = limit)", atLimit.success === true && (await nodeAt("grow.txt"))?.content?.length === limit);
    await fileFs.createFile(home, me.id, "/j.txt", "seeded");
    await fileFs.updateFileContent(home, me.id, "/j.txt", "more\n", true);
    const j1 = (await nodeAt("j.txt"))?.content;
    await fileFs.updateFileContent(home, me.id, "/j.txt", "last\n", true);
    const j2 = (await nodeAt("j.txt"))?.content;
    check("append: a newline is added only when the text does not end in one", j1 === "seeded\nmore\n" && j2 === "seeded\nmore\nlast\n", show([j1, j2]));
    const t0 = (await nodeAt("j.txt"))!.modifiedAt.getTime();
    await new Promise((ok) => setTimeout(ok, 20));
    const noop = await fileFs.updateFileContent(home, me.id, "/j.txt", "", true);
    check("appending nothing is a pure writability check: no write", noop.success === true && (await nodeAt("j.txt"))!.modifiedAt.getTime() === t0);
  } catch (e) {
    fail++; console.log(`  [FAIL] P5 — ${e instanceof Error ? e.stack : e}`);
  } finally {
    socket?.disconnect();
    await deleteRegisteredUsers(prisma).catch((e) => { fail++; console.log(`  [FAIL] cleanup — registered users: ${e}`); });
  }

  console.log(`\n=== ${pass} PASS / ${fail} FAIL ===`);
  await prisma.$disconnect();
  process.stdout.write("", () => process.exit(fail > 0 ? 1 : 0));
}

main().catch(async (e) => {
  console.error(e);
  await deleteRegisteredUsers(prisma).catch((err) => console.error("cleanup — registered users:", err));
  process.exit(1);
});
