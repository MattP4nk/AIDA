/**
 * Stub moderator replies for harnesses. A JSON moderator answers under a key
 * derived per judged text (aiService.moderationVerdictKey, code review 16), so
 * a stub cannot hard-code `{"safe": …}`. Harnesses write their replies with
 * `safe` as the verdict key for readability, and `keyed` re-keys them for the
 * call in hand, reading the key from the system prompt the call was given.
 */

/** The verdict key a moderation system prompt asks for. Throws if there is none. */
export function verdictKeyIn(systemPrompt: string | undefined): string {
  const m = /Use exactly the key "(ok_[0-9a-f]+)"/.exec(systemPrompt ?? "");
  if (!m) throw new Error("not a moderation system prompt (no verdict key in it)");
  return m[1]!;
}

/** `reply` with its `safe` key renamed to this call's verdict key. Non-JSON passes through. */
export function keyed(systemPrompt: string | undefined, reply: string): string {
  let o: Record<string, unknown>;
  try { o = JSON.parse(reply); } catch { return reply; }
  if (!o || typeof o !== "object" || !("safe" in o)) return reply;
  const key = verdictKeyIn(systemPrompt);
  const { safe, ...rest } = o;
  return JSON.stringify({ [key]: safe, ...rest });
}
