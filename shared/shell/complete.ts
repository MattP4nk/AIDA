/**
 * AIDA Shell — the client's half of tab completion (Phase 9): which side
 * completes the word under the cursor, and what the line becomes. Pure, and
 * here rather than in Terminal.svelte so a harness can run it
 * (server/scripts/verify-phase9-tab-completion.ts).
 */
import { cursorContext, quoteWord } from "./cursor";
import type { CompletionReply } from "../types/socketEvents";

/**
 * Who completes the word under the cursor on Tab:
 *   "server" — an argument or a redirection target (paths, hosts, PIDs, items)
 *   "local"  — the command word, from the terminal's own command list
 *   "none"   — a flag, or a line that cannot be read: Tab does nothing
 *              (handing a flag to the command-name list rewrote the command).
 */
export function tabTarget(line: string, cursor: number): "server" | "local" | "none" {
  const ctx = cursorContext(line, cursor);
  if (!ctx) return "none";
  if (ctx.redirect || (ctx.command !== null && ctx.argIndex >= 0)) return "server";
  return ctx.command === null ? "local" : "none";
}

/** Longest prefix every string shares. */
export function commonPrefix(values: string[]): string {
  let prefix = values[0] ?? "";
  for (const v of values) {
    let i = 0;
    while (i < prefix.length && i < v.length && prefix[i] === v[i]) i++;
    prefix = prefix.slice(0, i);
  }
  return prefix;
}

export interface AppliedCompletion {
  line: string;
  /** Where the caret goes; null = leave it where the player has it (nothing was inserted). */
  caret: number | null;
  /** Shown under the prompt: the candidates, or "(no matches)"; "" when one was written out or the server refused. */
  hint: string;
}

/**
 * What the line becomes, the way a shell does it: one candidate is written
 * out — a file ends the word (quote closed, space added), a directory leaves
 * it open for the next Tab; several extend the word to what they share and
 * are listed by name; none leaves the line alone.
 */
export function applyCompletion(line: string, reply: CompletionReply): AppliedCompletion {
  const { candidates, from, to, openQuote } = reply;
  if (reply.refused) return { line, caret: null, hint: "" };
  if (candidates.length === 0) return { line, caret: null, hint: "(no matches)" };
  let insert: string;
  let hint = "";
  if (candidates.length === 1) {
    const only = candidates[0]!;
    insert = quoteWord(only.value, openQuote, !only.dir) + (only.dir ? "" : " ");
  } else {
    insert = quoteWord(commonPrefix(candidates.map((c) => c.value)), openQuote, false);
    const name = (c: { value: string; dir?: boolean }) =>
      (c.value.replace(/\/$/, "").split("/").pop() ?? c.value) + (c.dir ? "/" : "");
    hint = candidates.map(name).join("  ") + (reply.truncated ? "  …" : "");
  }
  return { line: line.slice(0, from) + insert + line.slice(to), caret: from + insert.length, hint };
}

export interface CommandWordSpan {
  /** Where the command word starts and ends: the WHOLE word, also past the cursor. */
  from: number;
  to: number;
  /** The word, matched against the command list. */
  prefix: string;
}

/**
 * The command word under the cursor, for the terminal's own command-name
 * completion — the word of the simple command the cursor is in, so
 * `scan | gr<Tab>` completes `gr`, not `scan`. Null when the cursor is not
 * on a command word, or the word is empty.
 */
export function commandWordSpan(line: string, cursor: number): CommandWordSpan | null {
  const ctx = cursorContext(line, cursor);
  if (!ctx || ctx.command !== null || ctx.redirect) return null;
  const rest = /^[^\s|&;<>]*/.exec(line.slice(ctx.word.to))![0];
  const prefix = ctx.word.text + rest;
  if (!prefix) return null;
  return { from: ctx.word.from, to: ctx.word.to + rest.length, prefix };
}

/** `line` with the span replaced by `name`; the caret goes right after it. */
export function fillCommandWord(line: string, span: CommandWordSpan, name: string): { line: string; caret: number } {
  return { line: line.slice(0, span.from) + name + line.slice(span.to), caret: span.from + name.length };
}
