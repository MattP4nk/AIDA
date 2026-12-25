/**
 * AIDA Shell — what the cursor is sitting on (Phase 9, tab completion).
 *
 * Shared because both sides need the same answer: the client to decide
 * whether Tab completes a command name locally or asks the server, the
 * server to decide WHAT to complete. Built on the lexer, so quoting and
 * escaping mean the same thing here as when the line runs.
 */
import { ShellParseError, tokenize, wordText, type Token } from "./lexer";

export type OpenQuote = '"' | "'" | null;

export interface CursorWord {
  /** Offset in the line where the word under the cursor starts (its opening quote included). */
  from: number;
  /** Offset of the cursor: completion replaces [from, to). */
  to: number;
  /** The word's text up to the cursor, quotes and escapes removed. */
  text: string;
  /** The quote the word left open, if the cursor is inside one. */
  openQuote: OpenQuote;
}

export interface CursorContext {
  /** The command of the simple command the cursor is in; null when the cursor IS on the command word. */
  command: string | null;
  /**
   * Which argument the cursor is on, counting positionals only (flags and
   * redirection targets are skipped); -1 on the command word or on a flag.
   */
  argIndex: number;
  /** The cursor is on the target of `>`, `>>` or `<`: always a path. */
  redirect: boolean;
  /**
   * The word just before the cursor's word in the same simple command, as
   * written (unquoted); null when there is none or it is an operator. Lets
   * completion see that `find -name <Tab>` is a pattern, not a path.
   */
  prevWord: string | null;
  /**
   * A `--` came before the cursor's word: every word from there on is an
   * operand, never an option — `grep -- -e <Tab>` is a file, not -e's pattern.
   */
  afterDashes: boolean;
  /**
   * The command's arguments before the cursor's word, as written (unquoted),
   * redirection targets left out. For a command that parses its own options
   * (getopt), which words are positionals depends on which options take a
   * value — `sort -rk 2 <Tab>` — and only that command's spec knows; this
   * file does not, so it hands over the words.
   */
  args: string[];
  word: CursorWord;
}

const SEPARATORS = new Set(["PIPE", "AND", "OR", "SEMI", "AMP"]);
const REDIRECTS = new Set(["GT", "GTGT", "LT"]);

/**
 * Same rule as parseArgs (args.ts): `-<digits>` is a value, not a flag —
 * `renice -10 <pid>` takes a negative priority.
 */
function isFlag(text: string): boolean {
  return text.length > 1 && text.startsWith("-") && !/^-\d+$/.test(text);
}

/**
 * The context of the cursor at `cursor` in `line`. Null only when the text
 * before the cursor cannot be read at all (a dangling backslash).
 */
export function cursorContext(line: string, cursor: number): CursorContext | null {
  const at = Math.max(0, Math.min(cursor, line.length));
  const before = line.slice(0, at);

  // An unterminated quote is the normal state mid-word (`cat "my fi<Tab>`):
  // close it to read the word, and remember which quote was open.
  let tokens: Token[] | null = null;
  let openQuote: OpenQuote = null;
  for (const [suffix, quote] of [["", null], ['"', '"'], ["'", "'"]] as const) {
    try {
      tokens = tokenize(before + suffix);
      openQuote = quote;
      break;
    } catch (e) {
      if (!(e instanceof ShellParseError)) throw e;
      // A dangling backslash is not an open quote: appending `"` would turn
      // it into an escaped quote character and invent a quote the player
      // never typed. The lexer reports it at the backslash itself; an
      // unterminated quote is reported at the quote.
      if (suffix === "" && before.endsWith("\\") && e.column === before.length - 1) return null;
    }
  }
  if (!tokens) return null;
  tokens = tokens.filter((t) => t.type !== "EOF");

  // The word under the cursor: the last token, if it is a word that runs
  // right up to the cursor (or to the quote added above). Otherwise the
  // cursor sits after whitespace or an operator, on a new empty word.
  const last = tokens[tokens.length - 1];
  const touching = !!last && last.type === "WORD" && last.end >= at;
  const word: CursorWord = touching
    ? { from: last.start, to: at, text: wordText(last.word!), openQuote }
    : { from: at, to: at, text: "", openQuote: null };
  const earlier = touching ? tokens.slice(0, -1) : tokens;

  // Only the simple command the cursor is in counts: back to the last separator.
  let startOf = 0;
  for (let i = earlier.length - 1; i >= 0; i--) {
    if (SEPARATORS.has(earlier[i]!.type)) { startOf = i + 1; break; }
  }
  const own = earlier.slice(startOf);

  const prev = own[own.length - 1];
  const redirect = !!prev && REDIRECTS.has(prev.type);

  let command: string | null = null;
  let positionals = 0;
  let afterDashes = false;
  const args: string[] = [];
  for (let i = 0; i < own.length; i++) {
    const t = own[i]!;
    if (t.type !== "WORD") continue;
    if (i > 0 && REDIRECTS.has(own[i - 1]!.type)) continue; // a redirection target
    const text = wordText(t.word!);
    if (command === null) { command = text.toLowerCase(); continue; }
    args.push(text);
    if (!afterDashes && text === "--") { afterDashes = true; continue; }
    if (!afterDashes && isFlag(text)) continue;
    positionals++;
  }

  const onFlag = !afterDashes && isFlag(word.text) && !word.openQuote;
  return {
    command,
    argIndex: command === null || onFlag || redirect ? -1 : positionals,
    redirect,
    prevWord: prev && prev.type === "WORD" ? wordText(prev.word!) : null,
    afterDashes,
    args,
    word,
  };
}

/**
 * Write `value` back as shell text, inside `openQuote` if the word opened one.
 * `close`: end the quote too (the completion is final). Without a quote,
 * every character the lexer would treat specially is backslash-escaped.
 */
export function quoteWord(value: string, openQuote: OpenQuote, close: boolean): string {
  if (openQuote === "'") {
    // A single quote cannot appear inside single quotes: close, escape, reopen.
    return `'${value.replace(/'/g, `'\\''`)}${close ? "'" : ""}`;
  }
  if (openQuote === '"') {
    return `"${value.replace(/(["\\$`])/g, "\\$1")}${close ? '"' : ""}`;
  }
  return value.replace(/([\s"'\\|&;<>#*?$`()!{}[\]])/g, "\\$1");
}
