/**
 * One socket's typing-indicator relay: what it sends, in what order, and what
 * it refuses. Kept out of handlers.ts so a harness can drive it directly —
 * over a live socket, coalescing and the shared rate limit made every check
 * depend on timing (code review 2026-12-26, review 15).
 *
 * The rules, each with the review that set it:
 *  - ONE relay at a time, in arrival order: each awaits DB lookups, so a stop
 *    sent right after a start could finish first and leave "typing" showing
 *    for good — the client keeps no timeout (review 12).
 *  - Events waiting for the same key COALESCE: only the latest is sent, so
 *    the chain holds at most one waiting slot per key (review 13).
 *  - A new waiting slot pays the rate limit and the waiting cap
 *    (MAX_TYPING_RECIPIENTS) — except a STOP for a key this socket last
 *    started on, which is never refused: review 13 dropped it behind a spent
 *    budget and "typing" stayed on (review 14). Each start buys one free stop,
 *    and starts are bounded, so free stops are too.
 *  - The shown cap (MAX_TYPING_SHOWN) applies whenever a key is ADDED,
 *    coalescing included: review 14 skipped it there, so a paid stop's slot
 *    plus a start folded into it grew the shown set without bound, each key
 *    banking a free stop (review 15).
 *  - A stop for a key this socket never started on may still clear one (the
 *    same person under their other key), so it is not dropped — it pays like
 *    a start, and under a spent budget it can be (the one residual).
 *  - Two keys can name one person (their alias key and their id). Every event
 *    carries a sequence number; a relay older than one already delivered to
 *    the same person is skipped, or a stop folded into an early slot could
 *    reach them before a start queued behind it (review 14).
 *  - `clearAll` (on disconnect) sends a stop for every key still showing:
 *    closing the tab mid-typing left "typing" on (review 15) — except keys
 *    the caller says another of the user's tabs still shows (review 16).
 *  - The budget is spent LAST, once the caps have passed: a start refused by
 *    a cap spent the shared budget other socket events draw on (review 16).
 *  - A stop whose delivery throws is retried once, and the sequence mark is
 *    written only after a delivery succeeds: a transient DB error lost the
 *    stop and left "typing" on (review 16).
 */
export type TypingEvent = "typing:start" | "typing:stop";

export const MAX_TYPING_RECIPIENTS = 8;
export const MAX_TYPING_SHOWN = 32;

export interface TypingQueueDeps {
  /** This user's shared event budget; true spends one. */
  rateLimit: () => boolean;
  /** The person a key names (`alias:<id>` or a user id), or null. */
  resolve: (key: string) => Promise<string | null>;
  /** Send `event` to that person. */
  deliver: (recipientId: string, event: TypingEvent) => Promise<void>;
  onError: (err: unknown) => void;
}

export function createTypingQueue(deps: TypingQueueDeps) {
  let chain: Promise<void> = Promise.resolve();
  let seq = 0;
  const waiting = new Map<string, { event: TypingEvent; seq: number; retried?: boolean }>();
  const shown = new Set<string>(); // keys whose latest state is `start`
  const delivered = new Map<string, number>(); // recipient id → seq last sent, by recency

  const enqueue = (key: string) => {
    chain = chain.then(() => relay(key)).catch(deps.onError);
  };

  const relay = async (key: string) => {
    const slot = waiting.get(key)!;
    waiting.delete(key);
    try {
      const recipientId = await deps.resolve(key);
      if (!recipientId) return;
      if ((delivered.get(recipientId) ?? 0) > slot.seq) return;
      await deps.deliver(recipientId, slot.event);
      delivered.delete(recipientId); // re-insert: the Map's order is recency
      delivered.set(recipientId, slot.seq);
      if (delivered.size > MAX_TYPING_SHOWN) delivered.delete(delivered.keys().next().value!);
    } catch (err) {
      // One more try for a stop, unless a newer event for the key is waiting.
      if (slot.event === "typing:stop" && !slot.retried && !waiting.has(key)) {
        waiting.set(key, { ...slot, retried: true });
        enqueue(key);
      }
      throw err;
    }
  };

  /** A new waiting slot: the caps first, the shared budget last. */
  const newSlotPays = () => waiting.size < MAX_TYPING_RECIPIENTS && deps.rateLimit();

  /** Queue an event for `key`; false when it was refused. */
  const queue = (event: TypingEvent, key: string): boolean => {
    const slot = waiting.get(key);
    if (event === "typing:start") {
      if (!shown.has(key) && shown.size >= MAX_TYPING_SHOWN) return false;
      if (!slot && !newSlotPays()) return false;
      shown.add(key);
    } else {
      if (!slot && !shown.has(key) && !newSlotPays()) return false;
      shown.delete(key);
    }
    const n = ++seq;
    if (slot) {
      slot.event = event;
      slot.seq = n;
      return true;
    }
    waiting.set(key, { event, seq: n });
    enqueue(key);
    return true;
  };

  return {
    queue,
    /** On disconnect: stop every key still showing, except those `keep` names. */
    clearAll: (keep: (key: string) => boolean = () => false) => {
      for (const key of [...shown]) if (!keep(key)) queue("typing:stop", key);
    },
    /** Whether this socket's latest state for `key` is `start`. */
    shows: (key: string) => shown.has(key),
    /** Resolves when everything queued so far has been relayed. */
    idle: () => chain,
    shownCount: () => shown.size,
    waitingCount: () => waiting.size,
  };
}

export type TypingQueue = ReturnType<typeof createTypingQueue>;
