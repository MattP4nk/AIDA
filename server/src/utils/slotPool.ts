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
 */
export class SlotPool {
  public active = 0;
  private waiters: Array<() => void> = [];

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

  async acquire(): Promise<void> {
    if (this.active < this.max) {
      this.active++;
      return;
    }
    if (this.waiters.length >= this.maxQueue) {
      throw new Error(`AI ${this.name} queue full — try again later`);
    }
    await new Promise<void>((resolve, reject) => {
      const wake = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(wake);
        if (idx >= 0) this.waiters.splice(idx, 1);
        reject(new Error(`AI ${this.name} request timed out waiting for slot`));
      }, this.waitMs);
      this.waiters.push(wake);
    });
  }

  /** Hand the slot to the next waiter, or free it. */
  release(): void {
    const next = this.waiters.shift();
    if (next) {
      next(); // the slot passes straight to it: `active` is unchanged
    } else {
      this.active--;
    }
  }
}
