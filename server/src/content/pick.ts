/**
 * SEED1b (2026-12-23) — how the content pools are drawn from.
 *
 * Two kinds of choice:
 *   - STABLE: a server's files are chosen from a seed (its address and role),
 *     so the same server always gets the same set — re-provisioning, the seed
 *     and runtime Tier 1 all agree — and two servers of one role differ.
 *   - UNUSED-FIRST: forum threads, mail and mission briefings are drawn from
 *     what the reader has not seen yet; only when every entry is used does a
 *     pool repeat (then at random).
 */

/** 32-bit FNV-1a of a string — the seed for a stable choice. */
export function hashSeed(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** A small deterministic generator (mulberry32): same seed, same sequence. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** `count` distinct entries, in a random order drawn from `random`. */
export function pickSome<T>(items: readonly T[], count: number, random: () => number = Math.random): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [copy[i], copy[j]] = [copy[j]!, copy[i]!];
  }
  return copy.slice(0, Math.max(0, Math.min(count, copy.length)));
}

/**
 * One entry the reader has not seen (`used` holds the keys they have), else
 * — the pool is spent — any entry. Null only for an empty pool.
 */
export function pickUnused<T>(
  items: readonly T[],
  used: ReadonlySet<string>,
  keyOf: (item: T) => string,
  random: () => number = Math.random,
): T | null {
  if (items.length === 0) return null;
  const fresh = items.filter((i) => !used.has(keyOf(i)));
  const from = fresh.length > 0 ? fresh : items;
  return from[Math.floor(random() * from.length)]!;
}

/** Up to `count` entries the reader has not seen, without repeats. */
export function pickUnusedSome<T>(
  items: readonly T[],
  used: ReadonlySet<string>,
  keyOf: (item: T) => string,
  count: number,
  random: () => number = Math.random,
): T[] {
  return pickSome(items.filter((i) => !used.has(keyOf(i))), count, random);
}

/** `{name}`-style placeholders, filled from `values`; unknown ones are left. */
export function fill(template: string, values: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (whole, key: string) => values[key] ?? whole);
}
