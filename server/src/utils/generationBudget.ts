/**
 * GEN1 (2026-12-23) — a world-level budget for AI generation, per content kind.
 *
 * Most players share one world, so what the world generates per hour is a
 * world-level cost, not a per-player one. Each kind of content gets a cap of
 * generated responses per rolling hour (AI_GENERATION_BUDGET_PER_HOUR). Over
 * the cap, a request is refused BEFORE it takes a slot or reaches the model,
 * and the caller serves its static fallback, as for any failed request —
 * never an error. Cache hits are free; the moderation lane is never budgeted
 * (every verdict gates a delivery).
 *
 * The kind is carried by AsyncLocalStorage like the priority class (GEN2), but
 * it is set where the AI is CALLED — it describes what is produced, not who is
 * waiting: `safeAI` and `runAgentLoop` take a required `kind`, and every
 * direct `generateResponse`/`generateOrThrow` call sits inside `withAiKind`
 * (verify-gen1-generation-budget checks that by parsing). Anything that still
 * arrives unclassified is budgeted as `unclassified` and listed on /health.
 *
 * In memory: a restart starts a fresh hour. One process serves the world.
 */
import { AsyncLocalStorage } from "node:async_hooks";

export type GenerationKind =
  | "server_content" // server files (Tier 2), AI-drafted server names
  | "missions" //       mission offers, flavour text, investigation chains, planted mission files
  | "forum" //          forum posts and replies, whoever writes them
  | "persona" //        faction personas: decisions, mail, reactions
  | "dialogue" //       an NPC or AIDA answering a player
  | "dungeon" //        the dark network: riddles, lore, recruitment
  | "story" //          story arcs, beats, clues
  | "unclassified"; //  nothing set a kind — a bug, shown on /health

export const GENERATION_KINDS: readonly GenerationKind[] = [
  "server_content", "missions", "forum", "persona", "dialogue", "dungeon", "story", "unclassified",
];

const store = new AsyncLocalStorage<GenerationKind>();

/** Run `fn` (and everything it starts) as generation of this kind. */
export function withAiKind<T>(kind: GenerationKind, fn: () => T): T {
  return store.run(kind, fn);
}

/** The kind of content being generated now; `unclassified` when none was set. */
export function currentAiKind(): GenerationKind {
  return store.getStore() ?? "unclassified";
}

const HOUR_MS = 3_600_000;

export class GenerationBudget {
  /** When each spent unit was spent, per kind; oldest first. */
  private spent = new Map<GenerationKind, number[]>();
  private denied = new Map<GenerationKind, number>();

  constructor(
    private readonly caps: Readonly<Record<GenerationKind, number>>,
    private readonly windowMs = HOUR_MS,
  ) {}

  private used(kind: GenerationKind, now: number): number[] {
    const list = this.spent.get(kind) ?? [];
    let drop = 0;
    while (drop < list.length && now - list[drop]! >= this.windowMs) drop++;
    if (drop > 0) list.splice(0, drop);
    this.spent.set(kind, list);
    return list;
  }

  /** Would a request of this kind be allowed now? Spends nothing. */
  allows(kind: GenerationKind, now = Date.now()): boolean {
    return this.used(kind, now).length < this.caps[kind];
  }

  /**
   * Spend one unit if the kind has one left. False — and the refusal counted —
   * when it has not.
   */
  take(kind: GenerationKind, now = Date.now()): boolean {
    const list = this.used(kind, now);
    if (list.length >= this.caps[kind]) {
      this.denied.set(kind, (this.denied.get(kind) ?? 0) + 1);
      return false;
    }
    list.push(now);
    return true;
  }

  /**
   * Give back a unit spent on a request the model never answered — the one
   * taken at `spentAt`, not the newest: a concurrent request may have spent
   * since, and dropping ITS timestamp would age this one out an hour late.
   */
  refund(kind: GenerationKind, spentAt: number): void {
    const list = this.spent.get(kind);
    const i = list ? list.indexOf(spentAt) : -1;
    if (i >= 0) list!.splice(i, 1);
  }

  /** Count a refusal made without calling take (the early check). */
  noteDenied(kind: GenerationKind): void {
    this.denied.set(kind, (this.denied.get(kind) ?? 0) + 1);
  }

  /** For /health: per kind, what is used of the cap this hour, and refusals since boot. */
  snapshot(now = Date.now()): Record<GenerationKind, { used: number; cap: number; denied: number }> {
    const out = {} as Record<GenerationKind, { used: number; cap: number; denied: number }>;
    for (const kind of GENERATION_KINDS) {
      out[kind] = { used: this.used(kind, now).length, cap: this.caps[kind], denied: this.denied.get(kind) ?? 0 };
    }
    return out;
  }
}
