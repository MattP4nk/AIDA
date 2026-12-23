/**
 * Process-level load signals for /health (MD7, 2026-12-22).
 *
 * The capacity question ("how many concurrent players does one instance
 * hold?") needs the server's own view, not just what a client times:
 *   - event-loop delay — every socket handler, timer and DB callback shares
 *     one thread, so this is the first thing that degrades under load;
 *   - DB round trip — `SELECT 1` through the pool, so pool WAIT shows up here
 *     once all connections are busy;
 *   - memory.
 *
 * Event-loop delay is reported over the LAST COMPLETED 10s window, not since
 * boot: a cumulative histogram never forgets a startup spike and cannot show a
 * load step. The sampler is unref'd — it never keeps the process alive.
 */
import { monitorEventLoopDelay } from "node:perf_hooks";

const WINDOW_MS = 10_000;
const RESOLUTION_MS = 10;
const histogram = monitorEventLoopDelay({ resolution: RESOLUTION_MS });
histogram.enable();

export interface EventLoopWindow {
  windowMs: number;
  p50Ms: number;
  p99Ms: number;
  maxMs: number;
}

// The histogram records each sampling interval WHOLE (resolution + delay), so
// an idle loop reads ~10ms. Subtract the resolution to report the lag itself.
const ms = (ns: number) => Math.max(0, Math.round((ns / 1e6 - RESOLUTION_MS) * 10) / 10);
let last: EventLoopWindow = { windowMs: WINDOW_MS, p50Ms: 0, p99Ms: 0, maxMs: 0 };

setInterval(() => {
  last = {
    windowMs: WINDOW_MS,
    p50Ms: ms(histogram.percentile(50)),
    p99Ms: ms(histogram.percentile(99)),
    maxMs: ms(histogram.max),
  };
  histogram.reset();
}, WINDOW_MS).unref?.();

export function eventLoopWindow(): EventLoopWindow {
  return last;
}

export function memoryMb(): { rssMb: number; heapUsedMb: number } {
  const m = process.memoryUsage();
  return { rssMb: Math.round(m.rss / 1048576), heapUsedMb: Math.round(m.heapUsed / 1048576) };
}
