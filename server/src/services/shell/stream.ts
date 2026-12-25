/**
 * Phase 9 step 4 — the stream-aware command interface (SHELL_DESIGN.md §6.2).
 *
 * The text utilities are written against this from birth, so the pipeline
 * executor (shell/pipeline.ts, step 5) hands them a real `stdin` and a
 * `stdout` feeding the next stage without touching them. A command typed on
 * its own runs through `runStandalone`, with `stdin = null` and its output
 * collected into one `CommandResult`.
 *
 * Differences from the §6.2 sketch, both deliberate:
 *   - `fs` replaces `serverId` + `CommandContext`. A utility reads files only
 *     through it, so it cannot skip the permission and redaction path `cat`
 *     uses (commandModules/fileView.ts builds it), and a harness can hand it a
 *     fake filesystem.
 *   - no `env` yet: variables are step 10.
 */
import type { CommandResult } from "../../../../shared/types";

export interface LineSink {
  write(line: string): void;
}

/**
 * `code` is the fileService error code when there is one (`ENCRYPTED`,
 * `NOT_FOUND`, …): `grep -r` treats an encrypted file differently from a
 * failed read.
 */
export type FsResult<T> = { ok: true; value: T } | { ok: false; message: string; code?: string };

export interface FsEntry {
  name: string;
  type: "file" | "directory";
}

/** The player's view of the current server's filesystem. Paths are absolute. */
export interface ShellFs {
  /** A word as typed (relative, `~`, `..`) → absolute path, against the cwd. */
  resolve(word: string): string;
  /**
   * File text exactly as `cat` would show it to this player. `walked`: the
   * file was reached by walking a directory (`grep -r`), not named by the
   * player — the read earns nothing, as `find` earns nothing (maintainer's
   * decision A, 2026-12-24). A file named on the command line earns what
   * `cat` earns.
   */
  readText(path: string, opts?: { walked?: boolean }): Promise<FsResult<string>>;
  /**
   * Directory entries this player may see, as `ls -a` lists them: a hidden
   * entry only if this player created it or their sweep revealed it — never
   * every hidden entry, which would skip the sweep (strict A, 2026-12-24).
   */
  list(path: string): Promise<FsResult<FsEntry[]>>;
  stat(path: string): Promise<FsResult<{ isDirectory: boolean }>>;
}

/**
 * Lines piped in from the previous stage (or a `< file`), each a whole line
 * as the player sees it.
 */
export interface Stdin extends AsyncIterable<string> {
  /**
   * The same text with each line's exact ending — `\n`, `\r\n`, or none on a
   * last line without one — when the text is a file's (`cat f |`, `< f`).
   * Absent: every line is a whole written line, ending in `\n`. `wc` reads
   * this, so `wc -c < f` and `cat f | wc -c` count what `wc -c f` counts.
   */
  exact?: () => AsyncIterable<string>;
}

export interface ShellIO {
  /** Lines from the previous pipeline stage; null when nothing is piped in. */
  stdin: Stdin | null;
  stdout: LineSink;
  stderr: LineSink;
  fs: ShellFs;
  /**
   * Stops the command; long loops check it. Today only a time limit fires it
   * (runStandalone's, or the pipeline's); Ctrl+C and kill arrive with
   * streaming and job control (steps 8 and 9).
   */
  signal: AbortSignal;
}

export interface StreamCommand {
  readonly streaming: true;
  readonly name: string;
  /** Resolves to the exit code: 0 success, non-zero failure (grep: 1 = no match). */
  run(argv: string[], io: ShellIO): Promise<number>;
}

/** Exit code for a command stopped by its signal, as a shell reports SIGINT. */
export const EXIT_INTERRUPTED = 130;

/** Exit code for a command that ran out of time, as GNU `timeout` reports it. */
export const EXIT_TIMED_OUT = 124;

/**
 * How long one standalone text command may run. Every loop checks the signal,
 * so this bounds a `grep -r` that reads 200 slow files, not just CPU — the
 * signal used to be a fresh AbortController nothing could ever fire
 * (code review, 2026-12-24).
 */
export const STANDALONE_TIME_LIMIT_MS = 10_000;

/**
 * A standalone run returns at most this many lines. Output is otherwise
 * bounded only by file sizes, and `grep -r` over a whole server can be large;
 * scrollback is not the place for it (paging is a later Phase 9 item).
 */
export const MAX_OUTPUT_LINES = 2000;

/**
 * stderr rows allowed past MAX_OUTPUT_LINES. Diagnostics come last — "stopped
 * after 200 files", "pattern too expensive" — exactly when stdout has filled
 * the cap, and they were dropped and counted as hidden output, so a search cut
 * short looked complete (code review, 2026-12-24). A reserve, not unlimited:
 * stderr is still bounded.
 */
export const STDERR_RESERVE = 50;

/**
 * What reaches the player's screen, in the order written: stdout and stderr
 * interleaved as a terminal shows them, capped at MAX_OUTPUT_LINES (stderr
 * keeps STDERR_RESERVE more), with `stderrLines` naming the stderr rows for
 * the client to colour. Used by runStandalone and by the pipeline executor.
 */
export class ScreenCollector {
  private readonly lines: string[] = [];
  /** Output rows (a line may hold newlines) written by stderr. */
  private readonly stderrRows: number[] = [];
  private rows = 0;
  private dropped = 0;
  private stderrPastCap = 0;

  readonly out: LineSink = { write: (line) => this.write(line, false) };
  readonly err: LineSink = { write: (line) => this.write(line, true) };

  private push(line: string, fromStderr: boolean): void {
    const n = line.split("\n").length;
    if (fromStderr) for (let k = 0; k < n; k++) this.stderrRows.push(this.rows + k);
    this.rows += n;
    this.lines.push(line);
  }

  private write(line: string, fromStderr: boolean): void {
    if (this.lines.length < MAX_OUTPUT_LINES) this.push(line, fromStderr);
    else if (fromStderr && this.stderrPastCap < STDERR_RESERVE) {
      this.stderrPastCap++;
      this.push(line, true);
    } else this.dropped++;
  }

  /**
   * The screen's text. Past every cap come the "[n more lines not shown]"
   * trailer and then `lastStderr` (a time-limit notice): they say what a cap
   * or a clock hid.
   */
  finish(lastStderr: string | null = null): { output: string; stderrLines: number[] } {
    if (this.dropped > 0) {
      this.push(`[${this.dropped} more line${this.dropped === 1 ? "" : "s"} not shown]`, false);
      this.dropped = 0;
    }
    if (lastStderr !== null) this.push(lastStderr, true);
    return { output: this.lines.join("\n"), stderrLines: this.stderrRows };
  }
}

/**
 * Run a stream command with no stdin and its stdout/stderr gathered into one
 * result — how a text utility runs when it is not in a pipeline.
 *
 * stderr lines are interleaved with stdout in the order written, as a
 * terminal shows them. `exitCode` is the command's own (grep tells "no
 * match", 1, from "trouble", 2); `success` is exit code 0.
 */
export async function runStandalone(
  cmd: StreamCommand,
  argv: string[],
  fs: ShellFs,
  opts: { timeLimitMs?: number } = {},
): Promise<CommandResult> {
  const limitMs = opts.timeLimitMs ?? STANDALONE_TIME_LIMIT_MS;
  const screen = new ScreenCollector();
  const timer = new AbortController();
  const handle = setTimeout(() => timer.abort(), limitMs);
  let code: number;
  try {
    code = await cmd.run(argv, { stdin: null, stdout: screen.out, stderr: screen.err, fs, signal: timer.signal });
  } finally {
    clearTimeout(handle);
  }
  if (timer.signal.aborted) code = EXIT_TIMED_OUT;
  const { output, stderrLines } = screen.finish(
    timer.signal.aborted ? `${cmd.name}: stopped after ${limitMs / 1000}s (time limit)` : null,
  );
  return { success: code === 0, exitCode: code, output, stderrLines, timestamp: new Date() };
}
