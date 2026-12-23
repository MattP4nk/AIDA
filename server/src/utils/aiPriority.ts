/**
 * GEN2 (2026-12-23) — priority classes for AI generation.
 *
 * The generation lane is two slots shared by everything that writes prose: a
 * player's mission offers, an NPC answering a player's mail, persona forum
 * posts, story beats, server pre-warming after a scan, retries. It was first
 * come, first served, so a scan that pre-warmed six servers put six jobs ahead
 * of the player waiting for their missions.
 *
 *   interactive — a player is waiting on the result
 *   ambient     — the living world (personas, forums, story, NPC reactions);
 *                 the DEFAULT, so an unclassified caller is never promoted
 *   background  — pre-warming, retries, batch jobs nobody is watching
 *
 * The class is carried by AsyncLocalStorage and set at entry points with
 * `withAiPriority`, so it follows the await chain — including fire-and-forget
 * work started inside it — without a parameter on every layer between the
 * command and the AI call. An inner `withAiPriority` overrides an outer one.
 */
import { AsyncLocalStorage } from "node:async_hooks";

export type AiPriority = "interactive" | "ambient" | "background";

/** Lower is served first. */
export const AI_PRIORITY_RANK: Readonly<Record<AiPriority, number>> = {
  interactive: 0,
  ambient: 1,
  background: 2,
};

const store = new AsyncLocalStorage<AiPriority>();

/** Run `fn` (and everything it starts) at this priority class. */
export function withAiPriority<T>(priority: AiPriority, fn: () => T): T {
  return store.run(priority, fn);
}

/** The class of the work calling now; `ambient` when nothing set one. */
export function currentAiPriority(): AiPriority {
  return store.getStore() ?? "ambient";
}
