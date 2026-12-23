/**
 * MOD2 — a bounded concurrency pool for AI requests: at most `max` in flight,
 * at most `maxQueue` waiting, and a waiter gives up after `waitMs`.
 *
 * Extracted from AIService, which had exactly one of these shared by every
 * caller — NPC replies, content generation, mission briefings AND the
 * moderation that gates every chat message. Two slots: a burst of generation
 * held a message send for as long as the queue ahead of it, and a send past
 * the 10s delivery bound published unmoderated and queued a second call. Each
 * AI lane now owns one pool, so one lane's load cannot be felt by the other.
 *
 * GEN2 — waiters are served by RANK (lower first; utils/aiPriority.ts), first
 * come first served within a rank. When the queue is full, a newcomer that
 * outranks the lowest-ranked waiter takes its place: that waiter is rejected
 * ("yielded") and its caller falls back like any other failed request. So
 * background work yields first, then ambient; a player-facing request is only
 * refused when the queue is full of player-facing requests. Nothing that
 * already holds a slot is interrupted.
 */
interface Waiter {
  rank: number;
  wake: () => void;
  yieldTo: () => void;
}

export class SlotPool {
  public active = 0;
  /** GEN2: waiters rejected to make room for higher-ranked work. */
  public yielded = 0;
  private waiters: Waiter[] = [];

  constructor(
    public readonly name: string,
    public readonly max: number,
    public readonly maxQueue: number,
    public readonly waitMs: number,
  ) {}

  get queueDepth(): number {
    return this.waiters.length;
  }

  /** 0 = idle, 1 = every slot busy and the queue full. */
  get saturation(): number {
    return (this.active + this.waiters.length) / (this.max + this.maxQueue);
  }

  /** Waiters per rank, for the health endpoint. */
  queuedByRank(): Record<number, number> {
    const out: Record<number, number> = {};
    for (const w of this.waiters) out[w.rank] = (out[w.rank] ?? 0) + 1;
    return out;
  }

  async acquire(rank = 0): Promise<void> {
    if (this.active < this.max) {
      this.active++;
      return;
    }
    if (this.waiters.length >= this.maxQueue) {
      // The last waiter of the worst rank — the newest of the least urgent.
      const victim = this.waiters[this.waiters.length - 1]!;
      if (victim.rank <= rank) {
        throw new Error(`AI ${this.name} queue full — try again later`);
      }
      this.waiters.pop();
      this.yielded++;
      victim.yieldTo();
    }
    await new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        rank,
        wake: () => {
          clearTimeout(timer);
          resolve();
        },
        yieldTo: () => {
          clearTimeout(timer);
          reject(new Error(`AI ${this.name} request yielded to higher-priority work`));
        },
      };
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(waiter);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error(`AI ${this.name} request timed out waiting for slot`));
      }, this.waitMs);
      // After every waiter of the same or better rank: FIFO within a rank, and
      // the array stays sorted, so the worst-ranked waiter is always last.
      let at = this.waiters.length;
      while (at > 0 && this.waiters[at - 1]!.rank > rank) at--;
      this.waiters.splice(at, 0, waiter);
    });
  }

  /** Hand the slot to the next waiter, or free it. */
  release(): void {
    const next = this.waiters.shift();
    if (next) {
      next.wake(); // the slot passes straight to it: `active` is unchanged
    } else {
      this.active--;
    }
  }
}
