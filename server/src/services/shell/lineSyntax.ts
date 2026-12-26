/**
 * Phase 9 step 5 — what one typed line asks for: a plain command, a pipeline
 * (or a command with a redirect), or an error the player sees before
 * anything runs. Pure: no database, no session; verify-phase9-pipes runs it
 * directly.
 *
 * Decisions (maintainer, 2026-12-25):
 *   - Lines that START with a raw-text command keep their text exactly as
 *     before pipes existed: `msg alice use ls | grep` sends that sentence,
 *     `calc 5 > 3` compares. Everything else follows shell rules, and an
 *     unclosed quote there is a syntax error instead of the old silent
 *     whitespace split.
 *   - `;`, `&&`, `||` and `&` are refused until chaining (step 6) and job
 *     control (step 9) exist. Before this step they reached the command as
 *     stray arguments.
 */
import { parse, tokenize, wordText, isSimpleCommand, ShellParseError, type CommandNode } from "../../../../shared/shell";
import type { PipelinePlan } from "../../../../shared/types";

/**
 * Commands whose arguments are the player's prose or a math expression, where
 * `|`, `>`, `<`, `&&` and `;` are ordinary characters. The expression engine
 * itself uses `<`, `>`, `&&` and `||` (utils/expressionEngine.ts).
 *
 * `write <file> <text>` is prose too (code review 2026-12-25): under shell
 * rules `write todo.txt don't forget` was a syntax error, and `write f a > b`
 * wrote "a" and sent the confirmation into a file named b.
 */
export const RAW_TEXT_COMMANDS: ReadonlySet<string> = new Set([
  // messages and other prose
  "msg", "dm", "message", "mail", "forum", "chat", "contact", "key.contact", "admin", "write",
  // math
  "calc", "expr", "math", "set", "decode",
]);

export const CHAINING_NOT_YET =
  "Chaining commands with ;, &&, || or & isn't available yet. Run them one at a time.";

export type LinePlan =
  | { kind: "command"; command: string; args: string[] }
  | { kind: "pipeline"; plan: PipelinePlan }
  | { kind: "error"; message: string };

/**
 * Split a line the lexer could not read (a lone apostrophe in a message),
 * never failing: words split on whitespace; a DOUBLE quote that starts a word
 * and is closed later where a word ends groups the text between, quotes
 * removed; every other quote is an ordinary character. So `write "my
 * notes.txt" don't forget` names `my notes.txt` (the old whitespace split
 * named `"my`; second review 2026-12-25) and `don't` stays as typed.
 *
 * Single quotes never group here: on a line the lexer could not read they
 * are apostrophes — an unpaired one is why it failed — and pairing them ate
 * the apostrophes of `msg bob 'cause the admins' logs don't lie` (third
 * review 2026-12-25).
 */
export function lenientSplit(line: string): string[] {
  const words: string[] = [];
  let i = 0;
  while (i < line.length) {
    while (i < line.length && /\s/.test(line[i]!)) i++;
    if (i >= line.length) break;
    if (line[i] === '"') {
      const close = line.indexOf('"', i + 1);
      // The group must end a word, as quoting does: `"a b"c` stays literal.
      if (close > i && (close + 1 === line.length || /\s/.test(line[close + 1]!))) {
        words.push(line.slice(i + 1, close));
        i = close + 1;
        continue;
      }
    }
    let j = i;
    while (j < line.length && !/\s/.test(line[j]!)) j++;
    words.push(line.slice(i, j));
    i = j;
  }
  return words;
}

/** Today's argv for a raw-text line: the lexer when it reads the line as one plain command, else lenientSplit. */
function rawText(trimmed: string): LinePlan {
  try {
    const ast = parse(tokenize(trimmed));
    if (isSimpleCommand(ast)) {
      const argv = ast.words.map(wordText);
      if (argv[0]) return { kind: "command", command: argv[0].toLowerCase(), args: argv.slice(1) };
    }
  } catch (err) {
    if (!(err instanceof ShellParseError)) throw err;
  }
  const parts = lenientSplit(trimmed);
  return { kind: "command", command: (parts[0] ?? "").toLowerCase(), args: parts.slice(1) };
}

function syntaxMessage(err: ShellParseError): string {
  const what = err.message.charAt(0).toLowerCase() + err.message.slice(1);
  const hint = /quote/.test(err.message)
    ? " A ' or \" starts a quoted text that must be closed. To type an apostrophe, write it\\'s or wrap the words in double quotes."
    : "";
  return `syntax error: ${what} (column ${err.column + 1}).${hint}`;
}

export function planLine(trimmed: string): LinePlan {
  const first = trimmed.split(/\s+/, 1)[0]!.toLowerCase();
  if (RAW_TEXT_COMMANDS.has(first)) return rawText(trimmed);

  let ast;
  try {
    ast = parse(tokenize(trimmed));
  } catch (err) {
    if (err instanceof ShellParseError) return { kind: "error", message: syntaxMessage(err) };
    throw err;
  }
  if (ast.kind === "list" || ast.kind === "andor") return { kind: "error", message: CHAINING_NOT_YET };

  const stages: CommandNode[] = ast.kind === "pipeline" ? ast.stages : [ast];
  const names = stages.map((s) => wordText(s.words[0]!));
  if (names.some((n) => n === "")) return { kind: "error", message: "syntax error: empty command name." };
  if (stages.length === 1 && stages[0]!.redirects.length === 0) {
    return { kind: "command", command: names[0]!.toLowerCase(), args: stages[0]!.words.slice(1).map(wordText) };
  }

  const plan: PipelinePlan = {
    stages: stages.map((s, i) => ({ command: names[i]!.toLowerCase(), args: s.words.slice(1).map(wordText) })),
  };
  for (let i = 0; i < stages.length; i++) {
    for (const r of stages[i]!.redirects) {
      const path = wordText(r.target);
      if (path === "") return { kind: "error", message: `syntax error: empty file name after ${r.op}.` };
      if (r.op === "<") {
        if (i !== 0) return { kind: "error", message: "Only the first command of a pipeline can read a file with <." };
        if (plan.stdinPath !== undefined) return { kind: "error", message: "Only one < per line." };
        plan.stdinPath = path;
      } else {
        if (i !== stages.length - 1) {
          return { kind: "error", message: `Only the last command of a pipeline can write to a file with ${r.op}.` };
        }
        if (plan.stdout) return { kind: "error", message: "Only one > or >> per line." };
        plan.stdout = { path, append: r.op === ">>" };
      }
    }
  }
  return { kind: "pipeline", plan };
}
