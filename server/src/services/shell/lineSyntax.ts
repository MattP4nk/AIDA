/**
 * Phase 9 step 5 — what one typed line asks for: a plain command, a pipeline
 * (or a command with a redirect), or an error the player sees before
 * anything runs. Pure: no database, no session; verify-phase9-pipes runs it
 * directly.
 *
 * Decisions (maintainer, 2026-12-25):
 *   - Lines that START with a raw-text command keep their text literally:
 *     `msg alice use ls | grep` sends that sentence, `calc 5 > 3` compares
 *     (splitRawText). Everything else follows shell rules, and an unclosed
 *     quote there is a syntax error instead of the old silent whitespace
 *     split.
 *   - `;`, `&&`, `||` and `&` are refused until chaining (step 6) and job
 *     control (step 9) exist. Before this step they reached the command as
 *     stray arguments.
 */
import { parse, tokenize, wordText, ShellParseError, type CommandNode } from "../../../../shared/shell";
import type { PipelinePlan } from "../../../../shared/types";

/** How many of a raw-text command's first arguments are single values; the rest is free text. */
type ValueWords = number | ((sub: string) => number);
const ALL = Number.POSITIVE_INFINITY;
/** forum's subcommands that end in free text: post/reply/edit/report after the forum and a title or post; search after the forum. */
const FORUM_VALUE_WORDS: Readonly<Record<string, number>> = { post: 3, reply: 3, edit: 3, report: 3, search: 2 };

/**
 * Commands whose arguments are the player's prose or a math expression, where
 * `|`, `>`, `<`, `&&` and `;` are ordinary characters. The expression engine
 * itself uses `<`, `>`, `&&` and `||` (utils/expressionEngine.ts).
 *
 * `write <file> <text>` is prose too (code review 2026-12-25): under shell
 * rules `write todo.txt don't forget` was a syntax error, and `write f a > b`
 * wrote "a" and sent the confirmation into a file named b.
 *
 * Each maps to how many of its first arguments are single VALUES — a
 * recipient, a file name, a subject, a subcommand — where quotes group words
 * (`msg "The Architect" hi`); after them comes FREE TEXT, kept exactly as
 * typed (splitRawText). Read from each handler: the index its free text is
 * sliced from (`args.slice(1).join(" ")` → 1). ALL: no free text.
 */
export const RAW_TEXT_COMMANDS: ReadonlyMap<string, ValueWords> = new Map<string, ValueWords>([
  // messages and other prose
  ["msg", 1], ["dm", 1], ["message", 1], // <user> <text>
  ["mail", 2], // <user> <subject> <text>; report <id> <reason>
  ["forum", (sub) => FORUM_VALUE_WORDS[sub] ?? ALL],
  ["chat", ALL], ["contact", ALL], // subcommands and ids only
  ["key.contact", 0], // all of it is the message
  ["admin", (sub) => (sub === "broadcast" ? 1 : sub === "kick" || sub === "ban" ? 2 : ALL)],
  ["write", 1], // <file> <text>
  // math: the expression engine reads its own quotes ("a" is a string)
  ["calc", 0], ["expr", 0], ["math", 0],
  ["set", 1], // <var> <expression>
  ["decode", 1], // <method> <text…>
]);

export const CHAINING_NOT_YET =
  "Chaining commands with ;, &&, || or & isn't available yet. Run them one at a time.";

export type LinePlan =
  | { kind: "command"; command: string; args: string[] }
  | { kind: "pipeline"; plan: PipelinePlan }
  | { kind: "error"; message: string };

/** Raw-text commands whose free text is an expression: the engine reads `"…"` itself, as a string. */
const EXPRESSION_COMMANDS: ReadonlySet<string> = new Set(["calc", "expr", "math", "set"]);

/**
 * The quoted span opening at `line[i]` (a ' or "), if it closes where a word
 * ends: its text and the index past the closing quote. Inside "…" a
 * backslash escapes `"` and `\` — the clients' dialogs quote that way
 * (MailDialog, ForumDialog) — and is otherwise a character; '…' is literal.
 */
function quotedSpan(line: string, i: number): { text: string; end: number } | null {
  const q = line[i];
  let text = "";
  for (let k = i + 1; k < line.length; k++) {
    const c = line[k]!;
    if (q === '"' && c === "\\" && (line[k + 1] === '"' || line[k + 1] === "\\")) {
      text += line[k + 1];
      k++;
    } else if (c === q) {
      // The group must end a word, as quoting does: `"a b"c` stays literal.
      return k + 1 === line.length || /\s/.test(line[k + 1]!) ? { text, end: k + 1 } : null;
    } else {
      text += c;
    }
  }
  return null;
}

/**
 * A raw-text line's words, never failing, and never through the shell lexer
 * — it pairs apostrophes as quotes and removes them, so `msg bob I can't,
 * won't do it` sent "I cant, wont do it" (fourth review 2026-12-25).
 *
 * Words split on whitespace. In the command name and its VALUE words
 * (RAW_TEXT_COMMANDS) a quoted span — ' or " — that starts a word and closes
 * where a word ends is one word, quotes removed: `write 'my notes.txt' don't
 * forget` names `my notes.txt`. Any other quote is a character.
 *
 * FREE TEXT after the value words keeps every character — quotes,
 * apostrophes, backslashes: `msg bob 'cause the admins' logs` sends exactly
 * that (pairing ate both apostrophes), `write f it's "quoted"` writes the
 * quotes. One exception, the form the client's dialogs send and the forum
 * rules teach (`mail bob "subject" "body"`, `forum post junction "title"
 * "text"`): free text that STARTS with a double-quoted span has that span
 * unquoted, its escapes read; the words after it stay as typed (`--encrypt`).
 * Not for the expression commands, whose engine reads the quotes as a string.
 */
export function splitRawText(line: string): string[] {
  const words: string[] = [];
  /** Arguments (words after the command) that are values, by the command and its first argument. */
  const valueWords = (): number => {
    const spec = RAW_TEXT_COMMANDS.get((words[0] ?? "").toLowerCase());
    if (spec === undefined) return ALL;
    return typeof spec === "number" ? spec : spec((words[1] ?? "").toLowerCase());
  };
  let freeTextStarted = false;
  let i = 0;
  while (i < line.length) {
    while (i < line.length && /\s/.test(line[i]!)) i++;
    if (i >= line.length) break;
    const q = line[i];
    const isValue = words.length === 0 || words.length - 1 < valueWords();
    const opensFreeText = !isValue && !freeTextStarted && q === '"' && !EXPRESSION_COMMANDS.has((words[0] ?? "").toLowerCase());
    if (!isValue) freeTextStarted = true;
    if ((isValue && (q === '"' || q === "'")) || opensFreeText) {
      const span = quotedSpan(line, i);
      if (span) {
        words.push(span.text);
        i = span.end;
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

/** A raw-text line as a command: splitRawText's words. */
function rawText(trimmed: string): LinePlan {
  const parts = splitRawText(trimmed);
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
