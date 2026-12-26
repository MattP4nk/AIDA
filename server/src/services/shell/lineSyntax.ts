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

/**
 * How one raw-text command's handler reads its arguments — declared here, in
 * one place, so the splitter follows the handler instead of guessing (fifth
 * review 2026-12-26: each guess missed a case — the last, a flag before the
 * recipient). verify-phase9-pipes reads every handler's source and fails if
 * one drifts from its layout.
 */
export interface RawTextLayout {
  /**
   * How many of its first arguments are single VALUES — a recipient, a file
   * name, a subject, a subcommand — counting neither flags nor a flag's
   * value: the index the handler slices its free text from
   * (`args.slice(1).join(" ")` → 1). By subcommand when it varies. ALL: no
   * free text.
   */
  values: number | ((sub: string) => number);
  /** Flags the handler drops wherever they stand (`msg -e bob hi`). Never a value, never text. */
  flags?: readonly string[];
  /** Flags whose next word is their value (`forum post f --tags a,b "title" text`). */
  valueFlags?: readonly string[];
  /** The free text is an expression: its quotes are the expression engine's (`"a"` is a string). */
  expression?: true;
}

const ALL = Number.POSITIVE_INFINITY;
const ENCRYPT_FLAGS = ["-e", "--encrypt"] as const;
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
 * Each maps to its handler's argument layout; splitRawText follows it.
 */
export const RAW_TEXT_COMMANDS: ReadonlyMap<string, RawTextLayout> = new Map<string, RawTextLayout>([
  // messages and other prose
  ["msg", { values: 1, flags: ENCRYPT_FLAGS }], // <user> <text> [-e]
  ["dm", { values: 1, flags: ENCRYPT_FLAGS }],
  ["message", { values: 1, flags: ENCRYPT_FLAGS }],
  ["mail", { values: 2, flags: ENCRYPT_FLAGS }], // <user> <subject> <text> [-e]; report <id> <reason>
  ["forum", { values: (sub) => FORUM_VALUE_WORDS[sub] ?? ALL, flags: ["--proxy"], valueFlags: ["--tags"] }],
  ["chat", { values: ALL }], ["contact", { values: ALL }], // subcommands and ids only
  ["key.contact", { values: 0 }], // all of it is the message
  ["admin", { values: (sub) => (sub === "broadcast" ? 1 : sub === "kick" || sub === "ban" ? 2 : ALL) }],
  ["write", { values: 1 }], // <file> <text>
  ["calc", { values: 0, expression: true }], ["expr", { values: 0, expression: true }], ["math", { values: 0, expression: true }],
  ["set", { values: 1, expression: true }], // <var> <expression>
  ["decode", { values: 1 }], // <method> <text…>
]);

export const CHAINING_NOT_YET =
  "Chaining commands with ;, &&, || or & isn't available yet. Run them one at a time.";

export type LinePlan =
  | { kind: "command"; command: string; args: string[] }
  | { kind: "pipeline"; plan: PipelinePlan }
  | { kind: "error"; message: string };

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
 * Words split on whitespace, following the command's RawTextLayout. In the
 * command name and its VALUE words a quoted span — ' or " — that starts a
 * word and closes where a word ends is one word, quotes removed: `write 'my
 * notes.txt' don't forget` names `my notes.txt`. Any other quote is a
 * character. The layout's flags (and a value flag's value) stand as typed
 * wherever they come before the text, and count as neither: `msg -e bob
 * "hi there"` has bob as the recipient and "hi there" as the text.
 *
 * FREE TEXT after the value words keeps every character — quotes,
 * apostrophes, backslashes: `msg bob 'cause the admins' logs` sends exactly
 * that (pairing ate both apostrophes), `write f it's "quoted"` writes the
 * quotes. One exception, the form the client's dialogs send and the forum
 * rules teach (`mail bob "subject" "body"`, `forum post junction "title"
 * "text"`): free text that STARTS with a double-quoted span has that span
 * unquoted, its escapes read; the words after it stay as typed (`--encrypt`).
 * Not for an `expression` layout, whose engine reads the quotes as a string.
 */
export function splitRawText(line: string): string[] {
  const words: string[] = [];
  const firstWord = line.trimStart().split(/\s+/, 1)[0]!.toLowerCase();
  const layout = RAW_TEXT_COMMANDS.get(firstWord);
  /** Arguments that are values (flags and their values not counted), so far. */
  let valuesSeen = 0;
  let firstValue: string | undefined;
  let freeTextStarted = false;
  let flagValueNext = false;
  const valueWords = (): number => {
    if (!layout) return ALL;
    return typeof layout.values === "number" ? layout.values : layout.values((firstValue ?? "").toLowerCase());
  };
  let i = 0;
  while (i < line.length) {
    while (i < line.length && /\s/.test(line[i]!)) i++;
    if (i >= line.length) break;
    let j = i;
    while (j < line.length && !/\s/.test(line[j]!)) j++;
    const bare = line.slice(i, j);
    const isCommand = words.length === 0;

    // A flag, or a flag's value: as typed, and not a value or the text's start.
    if (!isCommand && !freeTextStarted && (flagValueNext || layout?.flags?.includes(bare) || layout?.valueFlags?.includes(bare))) {
      flagValueNext = !flagValueNext && (layout?.valueFlags?.includes(bare) ?? false);
      words.push(bare);
      i = j;
      continue;
    }
    const q = line[i];
    const isValue = isCommand || valuesSeen < valueWords();
    const opensFreeText = !isValue && !freeTextStarted && q === '"' && !layout?.expression;
    if (!isValue) freeTextStarted = true;
    let word = bare;
    let end = j;
    if ((isValue && (q === '"' || q === "'")) || opensFreeText) {
      const span = quotedSpan(line, i);
      if (span) {
        word = span.text;
        end = span.end;
      }
    }
    words.push(word);
    if (!isCommand && isValue) {
      if (valuesSeen === 0) firstValue = word;
      valuesSeen++;
    }
    i = end;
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
    ? " A ' or \" starts a quoted text that must be closed. To type an apostrophe here, write it\\'s or wrap the words in double quotes. (In a message — msg, mail, write and the like — type it as is.)"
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
