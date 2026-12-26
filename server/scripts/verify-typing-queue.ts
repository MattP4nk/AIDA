/**
 * The typing-indicator queue (src/sockets/typingQueue.ts), driven directly.
 *
 * Over a live socket these rules could only be checked through timing and a
 * rate limit shared with the rest of the run (code review 2026-12-26, review
 * 15), so here the budget, the key resolution and delivery are stubs, and a
 * relay is held open whenever a check needs events to wait behind it.
 *
 *   TQ-1  events relay one at a time, in order; waiting ones coalesce
 *   TQ-2  a stop for a key last started on is never refused (spent budget, full waiting cap)
 *   TQ-3  the shown cap holds even when a start coalesces into a paid stop's slot
 *   TQ-4  two keys for one person: an older relay never lands after a newer one
 *   TQ-5  clearAll sends a stop for every key still showing, and only those
 *   TQ-6  a start refused by a cap does not spend the shared budget
 *   TQ-7  a stop whose delivery throws is retried once
 *
 * No server or DB. Run: npx tsx scripts/verify-typing-queue.ts
 */
import { createTypingQueue, MAX_TYPING_RECIPIENTS, MAX_TYPING_SHOWN, type TypingEvent } from "../src/sockets/typingQueue";

let pass = 0, fail = 0;
function check(n: string, ok: boolean, d = "") {
  if (ok) pass++; else fail++;
  console.log(`  [${ok ? "PASS" : "FAIL"}] ${n}${d ? ` — ${d}` : ""}`);
}

/** A queue with a stub budget and a gate that holds the next relay open. */
function rig(opts: { budget?: number; alias?: Record<string, string>; failDeliveries?: number } = {}) {
  let budget = opts.budget ?? Infinity;
  const sent: Array<[string, TypingEvent]> = [];
  const errors: string[] = [];
  let gate: Promise<void> | null = null, open: () => void = () => {};
  const q = createTypingQueue({
    rateLimit: () => (budget > 0 ? (budget--, true) : false),
    resolve: async (key) => {
      if (gate) await gate;
      return key.startsWith("nobody") ? null : (opts.alias?.[key] ?? key);
    },
    deliver: async (to, ev) => {
      if ((opts.failDeliveries ?? 0) > 0) { opts.failDeliveries!--; throw new Error("db hiccup"); }
      sent.push([to, ev]);
    },
    onError: (e) => { errors.push(String(e)); },
  });
  return {
    q, sent, errors,
    hold: () => { gate = new Promise((r) => { open = r; }); },
    release: () => { gate = null; open(); },
    spend: () => { budget = 0; },
    budgetLeft: () => budget,
  };
}

async function main() {
  console.log("\nTQ-1 — one at a time, in order; waiting events coalesce");
  {
    const r = rig();
    r.hold();
    r.q.queue("typing:start", "B");        // relaying (held)
    r.q.queue("typing:stop", "C");         // waiting
    r.q.queue("typing:start", "C");        // folds into C's slot
    r.q.queue("typing:stop", "C");         // folds again: C's slot ends on stop
    r.release();
    await r.q.idle();
    check("B's start, then ONE event for C — its latest (stop)", JSON.stringify(r.sent) === JSON.stringify([["B", "typing:start"], ["C", "typing:stop"]]), JSON.stringify(r.sent));
  }

  console.log("\nTQ-2 — a stop for a key last started on is never refused");
  {
    const r = rig();
    r.q.queue("typing:start", "B");
    await r.q.idle();
    r.spend();
    check("CONTROL: with the budget spent a start is refused", !r.q.queue("typing:start", "C"));
    check("…and the stop for B still goes", r.q.queue("typing:stop", "B"));
    await r.q.idle();
    check("B got start then stop", JSON.stringify(r.sent) === JSON.stringify([["B", "typing:start"], ["B", "typing:stop"]]), JSON.stringify(r.sent));

    const f = rig();
    f.q.queue("typing:start", "B");
    await f.q.idle();
    f.hold();
    f.q.queue("typing:start", "nobody-0"); // relaying (held)
    for (let i = 1; i <= MAX_TYPING_RECIPIENTS; i++) f.q.queue("typing:start", `nobody-${i}`);
    check("CONTROL: the waiting cap is full (a new key's start is refused)", f.q.waitingCount() === MAX_TYPING_RECIPIENTS && !f.q.queue("typing:start", "nobody-x"), `${f.q.waitingCount()} waiting`);
    check("…and the stop for B still queues", f.q.queue("typing:stop", "B"));
    f.release();
    await f.q.idle();
    check("B's stop was delivered", f.sent.some(([to, ev]) => to === "B" && ev === "typing:stop"), JSON.stringify(f.sent));

    const o = rig();
    o.spend();
    check("a stop for a key never started on pays like a start (refused with no budget)", !o.q.queue("typing:stop", "Z"));
  }

  console.log("\nTQ-3 — the shown cap holds when a start coalesces into a paid stop's slot");
  {
    // Review 15: stop@K (paid) made a waiting slot, start@K folded into it
    // skipping every check, and K joined the shown set — without the cap.
    const r = rig();
    r.hold();
    r.q.queue("typing:start", "nobody-hold"); // keeps the chain busy so slots wait
    let made = 0;
    for (let i = 0; i < 200; i++) {
      // each pair needs a free waiting slot; let them drain in small batches
      if (r.q.waitingCount() >= MAX_TYPING_RECIPIENTS - 1) { r.release(); await r.q.idle(); r.hold(); r.q.queue("typing:start", "nobody-hold"); }
      if (r.q.queue("typing:stop", `nobody-k${i}`) && r.q.queue("typing:start", `nobody-k${i}`)) made++;
    }
    r.release();
    await r.q.idle();
    check(`the shown set never passes MAX_TYPING_SHOWN (${MAX_TYPING_SHOWN})`, r.q.shownCount() <= MAX_TYPING_SHOWN, `${r.q.shownCount()} shown after ${made} pairs`);
    check("CONTROL: the loop really filled it", r.q.shownCount() === MAX_TYPING_SHOWN, `${r.q.shownCount()}`);
  }

  console.log("\nTQ-4 — two keys, one person: an older relay never lands after a newer one");
  {
    const r = rig({ alias: { "alias:A": "A" } });
    r.hold();
    r.q.queue("typing:start", "alias:A"); // seq 1
    await new Promise((res) => setImmediate(res)); // …now relaying (held): its slot is gone
    r.q.queue("typing:stop", "A");        // waiting slot A, seq 2
    r.q.queue("typing:start", "alias:A"); // new slot alias:A, seq 3
    r.q.queue("typing:stop", "A");        // folds into slot A (ahead of seq 3), seq 4
    r.release();
    await r.q.idle();
    const evs = r.sent.map(([, ev]) => ev);
    check("A's last event is the client's last (stop)", evs.at(-1) === "typing:stop" && r.sent.every(([to]) => to === "A"), evs.join(","));
    check("CONTROL: the race was built — the stop overtook the second start and that start was skipped", evs.join(",") === "typing:start,typing:stop", evs.join(","));
  }

  console.log("\nTQ-5 — clearAll stops every key still showing, and only those");
  {
    const r = rig();
    r.q.queue("typing:start", "B");
    r.q.queue("typing:start", "C");
    r.q.queue("typing:start", "D");
    r.q.queue("typing:stop", "D");
    await r.q.idle();
    r.spend(); // a disconnect does not depend on the budget
    r.sent.length = 0;
    r.q.clearAll();
    await r.q.idle();
    const got = r.sent.map(([to, ev]) => `${to}:${ev}`).sort();
    check("clearAll: stops for B and C (still showing), none for D (already stopped)", JSON.stringify(got) === JSON.stringify(["B:typing:stop", "C:typing:stop"]), JSON.stringify(got));
  }

  console.log("\nTQ-5b — clearAll leaves keys another tab still shows");
  {
    const r = rig();
    r.q.queue("typing:start", "B");
    r.q.queue("typing:start", "C");
    await r.q.idle();
    r.sent.length = 0;
    r.q.clearAll((key) => key === "B"); // another tab still shows B
    await r.q.idle();
    check("only C is stopped; B, still shown by another tab, is left on", JSON.stringify(r.sent) === JSON.stringify([["C", "typing:stop"]]), JSON.stringify(r.sent));
    check("shows() reports this queue's own state", r.q.shows("B") && !r.q.shows("C"));
  }

  console.log("\nTQ-6 — a start refused by a cap does not spend the shared budget");
  {
    const r = rig({ budget: 1000 });
    r.hold();
    r.q.queue("typing:start", "nobody-0");
    for (let i = 1; i <= MAX_TYPING_RECIPIENTS; i++) r.q.queue("typing:start", `nobody-${i}`);
    const before = r.budgetLeft();
    for (let i = 0; i < 20; i++) r.q.queue("typing:start", `nobody-extra-${i}`); // waiting cap full
    check("twenty starts refused by the waiting cap spend nothing", r.budgetLeft() === before, `${before - r.budgetLeft()} spent`);
    r.release();
    await r.q.idle();

    const f = rig({ budget: 1000 });
    for (let i = 0; i < MAX_TYPING_SHOWN; i++) { f.q.queue("typing:start", `nobody-s${i}`); await f.q.idle(); }
    const left = f.budgetLeft();
    for (let i = 0; i < 20; i++) f.q.queue("typing:start", `nobody-new-${i}`); // shown cap full
    check("twenty starts refused by the shown cap spend nothing", f.q.shownCount() === MAX_TYPING_SHOWN && f.budgetLeft() === left, `${left - f.budgetLeft()} spent, ${f.q.shownCount()} shown`);
  }

  console.log("\nTQ-7 — a stop whose delivery throws is retried once");
  {
    const once = rig({ failDeliveries: 1 });
    once.q.queue("typing:stop", "Z"); // its first delivery throws; the retry lands
    await once.q.idle(); await once.q.idle();
    check("the stop's first delivery threw (logged) and the retry delivered it", once.errors.length === 1 && JSON.stringify(once.sent) === JSON.stringify([["Z", "typing:stop"]]), `${once.errors.length} error(s), sent ${JSON.stringify(once.sent)}`);
    const twice = rig({ failDeliveries: 2 });
    twice.q.queue("typing:stop", "Z");
    await twice.q.idle(); await twice.q.idle();
    check("…once only: a second failure gives up (no loop)", twice.errors.length === 2 && twice.sent.length === 0, `${twice.errors.length} error(s)`);
    const start = rig({ failDeliveries: 1 });
    start.q.queue("typing:start", "Y");
    await start.q.idle(); await start.q.idle();
    check("a failed START is not retried — a lost start leaves nothing stuck on", start.errors.length === 1 && start.sent.length === 0, `${start.errors.length} / ${start.sent.length}`);
  }

  console.log(`\n=== ${pass} PASS / ${fail} FAIL ===`);
  process.exit(fail ? 1 : 0);
}

main().catch((e) => { console.error("HARNESS ERROR:", e); process.exit(1); });
