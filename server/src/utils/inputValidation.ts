/**
 * Shared input validation for both HTTP and Socket.IO paths.
 * Extracted from middleware/validation.ts to be callable from socket handlers.
 */

/**
 * The command NAME's alphabet (`hack`, `crack.storm`, `connect.abort`).
 *
 * This regex was applied to the WHOLE command line, so free text in `msg` /
 * `mail` / `forum post` — accents, `¿`, emoji, `;`, `&`, `[`, `<`, a backslash —
 * was refused with "Command contains invalid characters" (end-of-Phase-7
 * review, 2026-12-22: "¿Dónde está el archivo?" could not be sent). Nothing
 * runs a shell: the parser passes metacharacters through as literal
 * arguments (commandProcessor.parseCommand, SHELL_DESIGN.md §11), database
 * access is parameterised, and the client escapes output before `{@html}`.
 * So the name is allowlisted, and the rest is bounded by length and control
 * characters — as validateCommandArgs already does for the socket's args.
 */
const COMMAND_NAME_REGEX = /^[a-zA-Z0-9_.:?!-]+$/;

/**
 * A command name's alphabet. validateCommandInput checks the line's first
 * word; a pipeline checks every stage's name with this (Phase 9 step 5).
 */
export function isValidCommandName(name: string): boolean {
  return COMMAND_NAME_REGEX.test(name);
}
/** Control characters other than tab, newline and carriage return. */
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/;
/**
 * The longest line: the one bound on a message, a post or any free text —
 * parseCommand caps only the words before it (eighth review 2026-12-26).
 */
export const MAX_COMMAND_LENGTH = 1000;

/** The refusal for a line over MAX_COMMAND_LENGTH — the socket check and validateCommand say it alike. */
export function lineTooLong(length: number): string {
  return `That line is ${length} characters long; a line can hold at most ${MAX_COMMAND_LENGTH}.`;
}

export function validateCommandInput(
  command: string,
): { valid: boolean; reason?: string } {
  if (!command || typeof command !== "string") {
    return { valid: false, reason: "Invalid command format" };
  }

  const trimmed = command.trim();

  if (trimmed.length === 0) {
    return { valid: false, reason: "Command cannot be empty" };
  }

  if (trimmed.length > MAX_COMMAND_LENGTH) {
    return { valid: false, reason: lineTooLong(trimmed.length) };
  }

  // The name ends at a space or a shell operator: `ls|wc` and `pwd;` name
  // `ls` and `pwd`, and the parser reports what follows (Phase 9 step 5).
  const name = trimmed.split(/[\s|;&<>]/, 1)[0]!;
  if (!isValidCommandName(name) || CONTROL_CHARS.test(trimmed)) {
    return { valid: false, reason: "Command contains invalid characters" };
  }

  return { valid: true };
}

/**
 * Caps on a pre-split `args` array.
 *
 * The HTTP path never needed this: it takes a single raw command STRING, which
 * `validateCommand()` length- and character-checks before the shell tokenizer
 * ever sees it. The socket path accepts `args` as a separate array, which
 * skips all of that — it was only filtered to strings and stripped of control
 * characters, with no cap on how many args or how long each one could be. So
 * the same input that HTTP bounds at MAX_COMMAND_LENGTH could arrive over the
 * socket as 10,000 arguments of arbitrary size.
 *
 * Deliberately NOT applying COMMAND_REGEX to args: unlike a command NAME, args
 * legitimately carry paths, quotes and free text (`msg alice it's fine`), so a
 * character whitelist here would break real input. Bounding size and count is
 * the part that was missing.
 */
export const MAX_COMMAND_ARGS = 32;
export const MAX_ARG_LENGTH = 512;

export function validateCommandArgs(
  args: unknown,
): { valid: boolean; reason?: string } {
  if (args === undefined || args === null) return { valid: true };
  if (!Array.isArray(args)) {
    return { valid: false, reason: "Arguments must be an array" };
  }
  if (args.length > MAX_COMMAND_ARGS) {
    return { valid: false, reason: `Too many arguments (max ${MAX_COMMAND_ARGS})` };
  }
  for (const a of args) {
    if (typeof a === "string" && a.length > MAX_ARG_LENGTH) {
      return { valid: false, reason: `Argument exceeds maximum length of ${MAX_ARG_LENGTH}` };
    }
  }
  return { valid: true };
}

export function sanitizeSocketInput(text: string): string {
  return (
    text
      // Stripping control characters is the purpose of this function, so the
      // control-char lint rule is suppressed deliberately.
      // eslint-disable-next-line no-control-regex
      .replace(/[\x00-\x08\x0B-\x0C\x0E-\x1F\x7F]/g, "")
      .trim()
  );
}
