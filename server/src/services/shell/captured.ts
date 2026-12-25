/**
 * Phase 9 step 5 — "this command's output is being captured".
 *
 * A pipeline stage, or a command whose output is redirected, runs CAPTURED:
 * its text goes into the next stage or a file, not to the player's screen.
 * Two kinds of command cannot work that way yet (maintainer's decision,
 * 2026-12-25), and both are refused before they start:
 *
 *   - a BACKGROUND command (scan, probe, whois, upload, hack, …) answers
 *     "started, PID n" and sends its real result later, outside any pipe.
 *     Every one of them asks `memoryService.canSpawnProcess` before it
 *     spawns, so that is where the refusal lives — one place, not a list of
 *     names. A command that does real work BEFORE that call (download reads
 *     the file, which earns) refuses first with `backgroundRefusal`.
 *   - a MINIGAME (crack, crack.storm, breach, whois.crack, a connect
 *     handshake) opens a panel the player has to play. Those have no single
 *     entry point; each start site calls `refuseIfCaptured("minigame")`
 *     before it creates any game state, and verify-phase9-pipes fails on a
 *     new start site without the call.
 *
 * Streaming output (SHELL_DESIGN step 8) is what lets the first kind into a
 * pipe later.
 *
 * Why AsyncLocalStorage rather than a CommandContext flag: canSpawnProcess
 * is a memoryService method that sees a userId, not a context. The store is
 * switched off when the stage returns, so a timer the command left behind
 * does not inherit "captured" for the rest of its life.
 */
import { AsyncLocalStorage } from "node:async_hooks";

export type CapturedRefusal = "background" | "minigame";

interface CapturedRun {
  active: boolean;
  /** This stage's stdout feeds a pipe or a file (not the last stage printing to the screen). */
  stdoutCaptured: boolean;
  refused: CapturedRefusal | null;
}

const store = new AsyncLocalStorage<CapturedRun>();

/**
 * Run `fn` as a pipeline stage; report whether it hit a refusal. Refusals
 * apply to every stage, the last one printing to the screen included — the
 * rule is "not inside a pipe or a redirect". `stdoutCaptured` says whether
 * THIS stage's output goes on into a pipe or a file (outputCaptured).
 */
export async function runCaptured<T>(
  fn: () => Promise<T>,
  opts: { stdoutCaptured: boolean },
): Promise<{ value: T; refused: CapturedRefusal | null }> {
  const run: CapturedRun = { active: true, stdoutCaptured: opts.stdoutCaptured, refused: null };
  try {
    const value = await store.run(run, fn);
    return { value, refused: run.refused };
  } finally {
    run.active = false;
  }
}

/**
 * True, and recorded, when the current command runs captured: the caller
 * must stop before doing anything. The pipeline replaces whatever the
 * command then returns with `capturedRefusalMessage`, so the caller's own
 * wording ("Insufficient resources: …") never reaches the player.
 */
export function refuseIfCaptured(kind: CapturedRefusal): boolean {
  const run = store.getStore();
  if (!run?.active) return false;
  run.refused ??= kind;
  return true;
}

/**
 * True while the current command's output goes into a pipe or a file — not
 * for the last stage of a pipeline printing to the screen. For a command
 * that formats for the screen and should not into a pipe: `ls` prints one
 * plain name per line there, as GNU ls does when stdout is not a terminal, so
 * `ls | grep log` matches names, not rows of columns.
 */
export function outputCaptured(): boolean {
  const run = store.getStore();
  return run?.active === true && run.stdoutCaptured;
}

export function capturedRefusalMessage(command: string, kind: CapturedRefusal): string {
  return kind === "background"
    ? `${command}: runs in the background, so its output can't go into a pipe or a file yet. Run it on its own.`
    : `${command}: opens a minigame, so it can't run inside a pipe or a redirect. Run it on its own.`;
}
