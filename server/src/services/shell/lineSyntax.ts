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
import { parse, tokenize, wordText, wordIsQuoted, ShellParseError, type CommandNode } from "../../../../shared/shell";
import type { PipelinePlan } from "../../../../shared/types";

/**
 * Flags by subcommand (`{ post: ["--tags"] }`, `"*"` for any other), or the
 * same for all. With `"*"`, every subcommand the handler names needs its own
 * key (verify-phase9-pipes P8): a missing one inherits the flags.
 */
type FlagList = readonly string[] | Readonly<Record<string, readonly string[]>>;

/**
 * `rec[key]` when `key` is rec's OWN entry. The keys here are what a player
 * typed: a bare `rec[key]` found `constructor` / `__proto__` on the
 * prototype and crashed the line (seventh review 2026-12-26).
 */
function own<T>(rec: Readonly<Record<string, T>>, key: string): T | undefined {
  return Object.hasOwn(rec, key) ? rec[key] : undefined;
}

/** The flags `list` declares for subcommand `sub` ("" when there is none). */
function declaredFor(list: FlagList | undefined, sub: string): readonly string[] {
  if (!list) return [];
  if (Array.isArray(list)) return list as readonly string[];
  const bySub = list as Readonly<Record<string, readonly string[]>>;
  return own(bySub, sub) ?? own(bySub, "*") ?? [];
}

/**
 * How one raw-text command's handler reads its arguments — declared here, in
 * one place, so the splitter follows the handler instead of guessing (fifth
 * review 2026-12-26: each guess missed a case — the last, a flag before the
 * recipient). verify-phase9-pipes reads every handler's source and fails if
 * one drifts from its layout.
 *
 * Flags are the splitter's alone (sixth review 2026-12-26): it takes them out
 * of the arguments and hands them over as `Command.flags`, and a handler
 * reads only that — handlers that searched their arguments removed `-e` and
 * `--tags x` from the middle of a message.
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
  /**
   * Flags with no value. One counts before the free text (`msg -e bob hi`) or
   * in a run of flags that ENDS the line (`msg bob hi -e` — the chat and mail
   * dialogs append `--encrypt`); in the middle of the text it is a word of it
   * (`msg bob use -e to encrypt`).
   */
  flags?: FlagList;
  /** Flags whose next word is their value, quotes grouping it (`forum post f --tags "a b" title text`). */
  valueFlags?: FlagList;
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
  // <user> <subject> <text> [-e]; report <id> <reason> takes no flag
  ["mail", { values: 2, flags: { "*": ENCRYPT_FLAGS, report: [], read: [], delete: [], sent: [], decrypt: [] } }],
  ["forum", { values: (sub) => own(FORUM_VALUE_WORDS, sub) ?? ALL, flags: { scan: ["--proxy"], access: ["--proxy"] }, valueFlags: { post: ["--tags"] } }],
  ["chat", { values: ALL }], ["contact", { values: ALL }], // subcommands and ids only
  ["key.contact", { values: 0 }], // all of it is the message
  ["admin", { values: (sub) => (sub === "broadcast" ? 1 : sub === "kick" || sub === "ban" ? 2 : ALL) }],
  ["write", { values: 1 }], // <file> <text>
  ["calc", { values: 0, expression: true }], ["expr", { values: 0, expression: true }], ["math", { values: 0, expression: true }],
  ["set", { values: 1, expression: true }], // <var> <value> | <var> = <expression> — quotes pass through: the expression needs them, and set strips one quoted span from a text value itself
  ["decode", { values: 1 }], // <method> <text…>
]);

/**
 * Shell-parsed commands whose arguments from an index on are FREE TEXT,
 * bounded by the line like a raw-text command's (`textFrom`; ninth review
 * 2026-12-26): `echo` prints all of them, `upload <file> <content>` writes
 * what follows the file. Capped per word, `echo "<600 characters>" > f` was
 * refused where `write f "<600 characters>"` was not. verify-phase9-pipes P8
 * holds each index to its handler's join.
 */
export const SHELL_TEXT_FROM: ReadonlyMap<string, number> = new Map([
  ["echo", 0],
  ["upload", 1],
]);

/** `textFrom` for a shell-parsed command: present only if it takes free text. */
function shellTextFrom(command: string): { textFrom?: number } {
  const from = SHELL_TEXT_FROM.get(command);
  return from === undefined ? {} : { textFrom: from };
}

export const CHAINING_NOT_YET =
  "Chaining commands with ;, &&, || or & isn't available yet. Run them one at a time.";

/** A raw-text command's flags: `true`, or a value flag's value. */
export type CommandFlags = Record<string, string | true>;

export type LinePlan =
  | { kind: "command"; command: string; args: string[]; flags?: CommandFlags; textFrom?: number }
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
 * A raw-text line's words, never through the shell lexer
 * — it pairs apostrophes as quotes and removes them, so `msg bob I can't,
 * won't do it` sent "I cant, wont do it" (fourth review 2026-12-25).
 *
 * Words split on whitespace, following the command's RawTextLayout. In the
 * command name and its VALUE words a quoted span — ' or " — that starts a
 * word and closes where a word ends is one word, quotes removed: `write 'my
 * notes.txt' don't forget` names `my notes.txt`. Any other quote is a
 * character. The layout's flags (a value flag with its value) are taken out
 * into `flags` — before the text, or in a run that ends the line — and count
 * as neither: `msg -e bob "hi there"` has bob as the recipient, "hi there" as
 * the text and `-e` set; `msg bob use -e to encrypt` sends all five words.
 * A quoted word is never a flag (`forum post f "--proxy" body` is titled
 * --proxy), nor a value flag with nothing after it (`… I forget --tags` keeps
 * the word). A flag typed before the subcommand counts only if that
 * subcommand takes it; if not, the line is refused, naming both (`forum
 * --tags x reply …` dropped the tags silently — seventh review).
 *
 * FREE TEXT after the value words keeps every character — quotes,
 * apostrophes, backslashes: `msg bob 'cause the admins' logs` sends exactly
 * that (pairing ate both apostrophes), `write f it's "quoted"` writes the
 * quotes. One exception, the form the client's dialogs send and the forum
 * rules teach (`mail bob "subject" "body"`, `forum post junction "title"
 * "text"`): free text that STARTS with a double-quoted span has that span
 * unquoted, its escapes read; the words after it stay as typed.
 * Not for an `expression` layout, whose engine reads the quotes as a string.
 */
export function splitRawText(line: string): RawWalk {
  return walkRawText(lineSource(line));
}

/**
 * A raw-text line split: its words and flags, or why it is refused.
 * `textFrom`: the index in the ARGUMENTS (argv without the command name)
 * where the free text starts — the ones before it are the layout's values.
 * parseCommand bounds a value by the per-argument caps and the free text by
 * the line alone (eighth review 2026-12-26: a 540-character chat message was
 * refused as one over-long argument, a 50-word one as too many arguments).
 */
export type RawWalk = { argv: string[]; flags: CommandFlags; textFrom: number; error?: undefined } | { error: string };

/**
 * A raw-text command that is a LATER pipeline stage (`echo hi | msg bob -e`):
 * the shell lexer already split and unquoted its words, and says which were
 * quoted. The same walk takes its flags out, a quoted word never one, so a
 * handler sees the same flags wherever the command stood. (Its free text is
 * the lexer's: quotes there are already gone.)
 */
export function rawTextStage(words: Array<{ text: string; quoted: boolean }>):
  { args: string[]; flags?: CommandFlags; textFrom: number; error?: undefined } | { error: string } {
  const walked = walkRawText(wordsSource(words));
  if (walked.error !== undefined) return { error: walked.error };
  return {
    args: walked.argv.slice(1),
    ...(Object.keys(walked.flags).length > 0 ? { flags: walked.flags } : {}),
    textFrom: walked.textFrom,
  };
}

/**
 * Where walkRawText reads words from. Positions are opaque to the walk: a
 * character index in a typed line, a word index in lexed words.
 */
interface RawSource {
  length: number;
  /** The next word's start at or after `pos`. */
  skip(pos: number): number;
  /** The end of the bare (whitespace-delimited) word at `pos`. */
  end(pos: number): number;
  text(from: number, to: number): string;
  /** A quoted span opening at `pos` (only `"` when doubleOnly), or null. */
  quoted(pos: number, doubleOnly: boolean): { text: string; end: number } | null;
  /** The word at `pos` was typed with quotes (then it is never a flag). */
  wasQuoted(pos: number): boolean;
}

function lineSource(line: string): RawSource {
  const end = (pos: number) => {
    while (pos < line.length && !/\s/.test(line[pos]!)) pos++;
    return pos;
  };
  return {
    length: line.length,
    skip: (pos) => {
      while (pos < line.length && /\s/.test(line[pos]!)) pos++;
      return pos;
    },
    end,
    text: (from, to) => line.slice(from, to),
    quoted: (pos, doubleOnly) => (line[pos] === '"' || (!doubleOnly && line[pos] === "'") ? quotedSpan(line, pos) : null),
    // A bare word that holds a quote is not a flag name as typed: `"-e"` ≠ `-e`.
    wasQuoted: (pos) => /["']/.test(line.slice(pos, end(pos))),
  };
}

/** Lexed words: each one a word, already unquoted; `quoted` as the lexer saw it. */
function wordsSource(words: Array<{ text: string; quoted: boolean }>): RawSource {
  return {
    length: words.length,
    skip: (pos) => pos,
    end: (pos) => pos + 1,
    text: (from) => words[from]!.text,
    quoted: () => null,
    wasQuoted: (pos) => words[pos]!.quoted,
  };
}

/** The rule itself, once — see splitRawText. */
function walkRawText(src: RawSource): RawWalk {
  const words: string[] = [];
  const flags: CommandFlags = {};
  const start0 = src.skip(0);
  const layout = start0 < src.length ? RAW_TEXT_COMMANDS.get(src.text(start0, src.end(start0)).toLowerCase()) : undefined;
  /** Arguments that are values (flags and their values not counted), so far. */
  let valuesSeen = 0;
  let firstValue: string | undefined;
  let freeTextStarted = false;
  const valueWords = (): number => {
    if (!layout) return ALL;
    return typeof layout.values === "number" ? layout.values : layout.values((firstValue ?? "").toLowerCase());
  };
  /**
   * The flags of `list` for the subcommand — or, before it is known, of any
   * subcommand: those are checked against it once known (see `early`).
   */
  const flagsIn = (list: FlagList | undefined): readonly string[] => {
    if (!list) return [];
    if (Array.isArray(list)) return list as readonly string[];
    return firstValue === undefined
      ? Object.values(list as Readonly<Record<string, readonly string[]>>).flat()
      : declaredFor(list, firstValue.toLowerCase());
  };
  /** Flags taken before the subcommand was known. */
  const early: string[] = [];
  /** One flag at `pos`, with its value if it takes one (quotes group it); null when the word is not a flag. */
  const flagAt = (pos: number): { name: string; value: string | true; end: number } | null => {
    if (src.wasQuoted(pos)) return null;
    const name = src.text(pos, src.end(pos));
    if (flagsIn(layout?.flags).includes(name)) return { name, value: true, end: src.end(pos) };
    if (!flagsIn(layout?.valueFlags).includes(name)) return null;
    const at = src.skip(src.end(pos));
    if (at >= src.length) return null; // a value flag with no value is a word
    const v = src.quoted(at, false) ?? { text: src.text(at, src.end(at)), end: src.end(at) };
    return { name, value: v.text, end: v.end };
  };
  /** The flags from `pos` to the end, if that is all there is. */
  const trailingFlags = (pos: number): CommandFlags | null => {
    const found: CommandFlags = {};
    while (pos < src.length) {
      const f = flagAt(pos);
      if (!f) return null;
      found[f.name] = f.value;
      pos = src.skip(f.end);
    }
    return found;
  };

  let i = 0;
  while (i < src.length) {
    i = src.skip(i);
    if (i >= src.length) break;
    const isCommand = words.length === 0;
    if (!isCommand) {
      // A flag before the text; or, in the text, a run of flags ending the line.
      if (!freeTextStarted) {
        const f = flagAt(i);
        if (f) {
          if (firstValue === undefined) early.push(f.name);
          flags[f.name] = f.value;
          i = f.end;
          continue;
        }
      } else {
        const tail = trailingFlags(i);
        if (tail) {
          Object.assign(flags, tail);
          break;
        }
      }
    }
    const isValue = isCommand || valuesSeen < valueWords();
    const opensFreeText = !isValue && !freeTextStarted && !layout?.expression;
    const span = isValue ? src.quoted(i, false) : opensFreeText ? src.quoted(i, true) : null;
    const word = span ? span.text : src.text(i, src.end(i));
    i = span ? span.end : src.end(i);
    if (!isValue) freeTextStarted = true;
    words.push(word);
    if (!isCommand && isValue) {
      if (valuesSeen === 0) firstValue = word;
      valuesSeen++;
    }
  }
  const sub = (firstValue ?? "").toLowerCase();
  for (const name of early) {
    if (!declaredFor(layout?.flags, sub).includes(name) && !declaredFor(layout?.valueFlags, sub).includes(name)) {
      const cmd = (words[0] ?? "").toLowerCase();
      return { error: sub ? `"${cmd} ${sub}" doesn't take ${name}.` : `"${cmd}" alone doesn't take ${name}.` };
    }
  }
  return { argv: words, flags, textFrom: valuesSeen };
}

/** A raw-text line as a command: splitRawText's words, and its flags apart. */
function rawText(trimmed: string): LinePlan {
  const walked = splitRawText(trimmed);
  if (walked.error !== undefined) return { kind: "error", message: walked.error };
  const { argv, flags, textFrom } = walked;
  return {
    kind: "command",
    command: (argv[0] ?? "").toLowerCase(),
    args: argv.slice(1),
    ...(Object.keys(flags).length > 0 ? { flags } : {}),
    textFrom,
  };
}

function syntaxMessage(err: ShellParseError): string {
  const what = err.message.charAt(0).toLowerCase() + err.message.slice(1);
  const hint = /quote/.test(err.message)
    ? " A ' or \" starts a quoted text that must be closed. To type an apostrophe here, write it\\'s or wrap the words in double quotes. (A line that STARTS with msg, mail, write and the like takes it as is.)"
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
    const command = names[0]!.toLowerCase();
    return { kind: "command", command, args: stages[0]!.words.slice(1).map(wordText), ...shellTextFrom(command) };
  }

  const planned: PipelinePlan["stages"] = [];
  for (let i = 0; i < stages.length; i++) {
    const command = names[i]!.toLowerCase();
    const words = stages[i]!.words;
    if (!RAW_TEXT_COMMANDS.has(command)) {
      planned.push({ command, args: words.slice(1).map(wordText), ...shellTextFrom(command) });
      continue;
    }
    // A raw-text command later in the line: its flags as if it began one.
    const stage = rawTextStage(words.map((w) => ({ text: wordText(w), quoted: wordIsQuoted(w) })));
    if (stage.error !== undefined) return { kind: "error", message: stage.error };
    planned.push({ command, ...stage });
  }
  const plan: PipelinePlan = { stages: planned };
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
