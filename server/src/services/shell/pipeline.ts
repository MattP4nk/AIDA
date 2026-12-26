/**
 * Phase 9 step 5 — the pipeline executor (SHELL_DESIGN.md §6.3–6.5).
 *
 * Pure: it knows stages, pipes and the screen, not the database or the
 * session. commandProcessor builds the stages (each legacy one already bound
 * to its module and context, and run captured — shell/captured.ts), handles
 * `<` / `>` / `>>`, and turns the outcome into a CommandResult.
 *
 * Stages run ONE AFTER ANOTHER, each reading the whole output of the one
 * before — not concurrently as §6.4 sketches. Concurrency only pays once
 * output streams (step 8): today every legacy command returns one finished
 * blob, and `LineSink.write` is synchronous, so a bounded queue could not
 * push back on a writer anyway. Each pipe is capped instead, loudly.
 *
 * What goes where, as in a real shell:
 *   - a stage's stdout feeds the next stage; the LAST stage's stdout is the
 *     pipeline's (screen, or the redirect's file);
 *   - every stage's stderr goes to the screen, in the order written. A
 *     legacy command's output is stderr when it failed (`cat missing | grep
 *     x` shows cat's error and feeds grep nothing);
 *   - a legacy stage's `notices` (what a read earned) are for the screen
 *     only, returned apart; never piped.
 *
 * Exit code: the last stage's, or 124 when the time limit stopped the line
 * (not when a legacy last stage merely returned late, or threw). A stage that throws writes "<name>: command
 * failed" to stderr and exits 1; the line goes on (as a crashed program in a
 * shell pipeline does), and `onStageError` hears about it for the log.
 */
import type { CommandData, CommandResult } from "../../../../shared/types";
import { EXIT_TIMED_OUT, STANDALONE_TIME_LIMIT_MS, type LineSink, type ShellFs, type Stdin, type StreamCommand } from "./stream";
import { splitLines } from "./textUtils";

/** What flows through a pipe: lines as written and, when known, the exact text they came from (a file's — `cat`, `<`). */
export interface PipeText {
  lines: string[];
  exact?: string;
}

/** Lines one pipe holds. Past it the stage's further output is dropped and the screen says so. */
export const MAX_PIPE_LINES = 10_000;
/** Characters one pipe holds — a file can be one long line. */
export const MAX_PIPE_CHARS = 2_000_000;

export type PipelineStage =
  | { kind: "stream"; name: string; cmd: StreamCommand; argv: string[] }
  | { kind: "legacy"; name: string; run: () => Promise<CommandResult> };

export interface ScreenLine {
  line: string;
  /** Written to stderr. stdout lines on the screen are the last stage's only. */
  err: boolean;
}

export interface PipelineOutcome {
  /** The last stage's stdout. */
  stdout: PipeText;
  /** Everything for the screen, in the order written. */
  screen: ScreenLine[];
  exitCode: number;
  /** Each legacy stage's notices, in stage order. */
  notices: string[];
  /** The stages' `data`, merged in order: the client still gets a panel's state from any stage. */
  data: CommandData | undefined;
  /**
   * The time limit stopped it: the notice to show, last and past every
   * screen cap (`ScreenCollector.finish`). Null when it finished — in time,
   * or late but whole: a legacy last stage that returned past the limit was
   * not stopped, and its output was written (third review 2026-12-25: the
   * line said "stopped" and failed while its file had been saved). Null too
   * when the last stage threw: it crashed, and says so with exit 1 — the
   * limit passing while it ran did not stop it (fourth review 2026-12-25).
   */
  timeoutNotice: string | null;
  /**
   * The last stage's stdout outgrew a pipe. Matters only when it goes to a
   * file — the screen has its own cap — so the caller says so then.
   */
  stdoutCut: boolean;
  /**
   * What the last stage asked of the client besides its text — a suggested
   * next command, a sound, how to render the output — when it was a legacy
   * command that ran last. A command typed alone sends these; in a pipeline
   * they were dropped (code review 2026-12-25).
   */
  extras: Pick<CommandResult, "suggestedCommand" | "soundEvent" | "renderMode">;
  /**
   * The last stage ran to its end, so `stdout` is its whole output: false
   * when the line stopped before it (a refusal, the time limit), when it
   * threw, or when the time limit cut a stream stage off mid-output. A legacy
   * stage cannot be cut off — it returns everything even past the limit — so
   * one that returned has completed (second review 2026-12-25: a time-out
   * threw away a finished `missions > m.txt`, and a crash overwrote a file
   * with the lines written before it).
   */
  lastCompleted: boolean;
  /**
   * The last stage was a legacy command that returned a failure: its text
   * was an error, shown on stderr, not output. Kept apart from
   * `lastCompleted` because it did finish (no time-limit notice), but a `>`
   * must not empty a file with it — most modules report an error by
   * returning one, not by throwing (third review 2026-12-25). A stream
   * command's non-zero exit is not this: `grep` exits 1 for no match, and
   * its empty output is real.
   */
  lastFailed: boolean;
}

/** A file's text as a pipe carries it: display lines (no `\r`), plus the exact text. */
export function fileToPipe(text: string): PipeText {
  return { lines: splitLines(text), exact: text };
}

/** Text a pipe writes to a file: the exact text when it has one, else each line ended by `\n`. */
export function pipeToFile(p: PipeText): string {
  if (p.exact !== undefined) return p.exact;
  return p.lines.length === 0 ? "" : `${p.lines.join("\n")}\n`;
}

export function pipeCutMessage(stage: string): string {
  return `${stage}: output cut at ${MAX_PIPE_LINES} lines or ${MAX_PIPE_CHARS} characters (pipe limit)`;
}

const YIELD_EVERY = 1000;

/** One read only: a second read of the same stdin finds it drained, as a real pipe would. */
function toStdin(p: PipeText): Stdin {
  let used = false;
  const once = <T>(items: T[]): AsyncIterable<T> => ({
    async *[Symbol.asyncIterator]() {
      if (used) return;
      used = true;
      for (let i = 0; i < items.length; i++) {
        if (i > 0 && i % YIELD_EVERY === 0) await new Promise((r) => setImmediate(r));
        yield items[i]!;
      }
    },
  });
  const stdin: Stdin = once(p.lines);
  if (p.exact !== undefined) {
    const chunks = p.exact.match(/[^\n]*\n|[^\n]+$/g) ?? [];
    stdin.exact = () => once(chunks);
  }
  return stdin;
}

/** A stage's stdout on its way into the next stage, capped. */
class Pipe {
  private readonly lines: string[] = [];
  private chars = 0;
  private exact: string | undefined;
  cut = false;

  readonly sink: LineSink = { write: (line) => this.write(line) };

  private write(line: string): void {
    if (this.cut) return;
    if (this.lines.length >= MAX_PIPE_LINES || this.chars + line.length > MAX_PIPE_CHARS) {
      this.cut = true;
      this.exact = undefined;
      return;
    }
    this.lines.push(line);
    this.chars += line.length + 1;
  }

  /** A legacy command's whole output. `exact`: a file's text, whose last newline (or its absence) is real. */
  writeText(text: string, exact: boolean): void {
    const p: PipeText = exact ? fileToPipe(text) : { lines: splitLines(text) };
    for (const line of p.lines) this.write(line);
    if (exact && !this.cut) this.exact = text;
  }

  text(): PipeText {
    return this.exact !== undefined ? { lines: this.lines, exact: this.exact } : { lines: this.lines };
  }
}

export async function runPipeline(
  stages: PipelineStage[],
  opts: {
    stdin: PipeText | null;
    fs: ShellFs;
    timeLimitMs?: number;
    /**
     * Asked after each stage: true ends the line there, the stage's exit code
     * the line's. A refused stage (shell/captured.ts) stops it — running the
     * rest on its empty output printed `wc`'s "0" and exited 0, so a refused
     * line looked like it had worked.
     */
    stopAfter?: () => boolean;
    /** A stage threw (it has already been reported on the screen). */
    onStageError?: (stage: string, err: unknown) => void;
    /**
     * Stage `i` is starting: it is a command that ran. Those a refusal or the
     * time limit stopped the line before never started, and cost nothing
     * (commandProcessor.settleLine — fourth and fifth reviews).
     */
    onStageStart?: (i: number) => void;
  },
): Promise<PipelineOutcome> {
  const limitMs = opts.timeLimitMs ?? STANDALONE_TIME_LIMIT_MS;
  const timer = new AbortController();
  const handle = setTimeout(() => timer.abort(), limitMs);
  const screen: ScreenLine[] = [];
  const toScreen = (line: string, err: boolean) => screen.push({ line, err });
  const notices: string[] = [];
  let data: CommandData | undefined;
  let input = opts.stdin;
  let exitCode = 0;
  let stdout: PipeText = { lines: [] };
  let stdoutCut = false;
  let extras: PipelineOutcome["extras"] = {};
  let lastCompleted = false;
  let lastFailed = false;
  let lastThrew = false;

  try {
    for (let i = 0; i < stages.length; i++) {
      const stage = stages[i]!;
      const last = i === stages.length - 1;
      const pipe = new Pipe();
      opts.onStageStart?.(i);
      try {
        if (stage.kind === "stream") {
          const out: LineSink = last
            ? { write: (line) => { pipe.sink.write(line); toScreen(line, false); } }
            : pipe.sink;
          exitCode = await stage.cmd.run(stage.argv, {
            stdin: input ? toStdin(input) : null,
            stdout: out,
            stderr: { write: (line) => toScreen(line, true) },
            fs: opts.fs,
            signal: timer.signal,
          });
          lastCompleted = last && !timer.signal.aborted;
        } else {
          const result = await stage.run();
          const text = Array.isArray(result.output) ? result.output.join("\n") : String(result.output ?? "");
          exitCode = result.exitCode ?? (result.success ? 0 : 1);
          if (result.success) {
            pipe.writeText(text, result.exactOutput === true);
            if (last) for (const line of splitLines(text)) toScreen(line, false);
          } else if (text !== "") {
            toScreen(text, true);
          }
          if (result.notices) notices.push(result.notices);
          if (result.data) data = { ...data, ...result.data };
          lastCompleted = last;
          lastFailed = last && !result.success;
          if (last) {
            const { suggestedCommand, soundEvent, renderMode } = result;
            extras = {
              ...(suggestedCommand !== undefined ? { suggestedCommand } : {}),
              ...(soundEvent !== undefined ? { soundEvent } : {}),
              ...(renderMode !== undefined ? { renderMode } : {}),
            };
          }
        }
      } catch (err) {
        // One stage failing must not take the others' output with it.
        toScreen(`${stage.name}: command failed`, true);
        exitCode = 1;
        lastThrew = last;
        opts.onStageError?.(stage.name, err);
      }
      if (pipe.cut && !last) toScreen(pipeCutMessage(stage.name), true);
      stdoutCut = last && pipe.cut;
      stdout = pipe.text();
      input = stdout;
      if (timer.signal.aborted) {
        // Stopped before the last stage ran: what this stage wrote is not the
        // line's output (it went to a `>` file as if it were — code review
        // 2026-12-25).
        if (!last) stdout = { lines: [] };
        break;
      }
      if (!last && opts.stopAfter?.()) {
        stdout = { lines: [] };
        break;
      }
    }
  } finally {
    clearTimeout(handle);
  }

  let timeoutNotice: string | null = null;
  if (timer.signal.aborted && !lastCompleted && !lastThrew) {
    timeoutNotice = `pipeline: stopped after ${limitMs / 1000}s (time limit)`;
    exitCode = EXIT_TIMED_OUT;
  }
  return { stdout, screen, exitCode, notices, data, timeoutNotice, stdoutCut, extras, lastCompleted, lastFailed };
}
