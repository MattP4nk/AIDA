/**
 * Phase 9 step 4 — the stream-aware command interface (SHELL_DESIGN.md §6.2).
 *
 * The text utilities are written against this from birth, so that step 5's
 * pipeline executor can hand them a real `stdin` and a `stdout` feeding the
 * next stage without touching them. Until then there are no pipes: every
 * command runs standalone through `runStandalone`, with `stdin = null` and
 * its output collected into one `CommandResult`.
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

export interface ShellIO {
  /** Lines from the previous pipeline stage; null when nothing is piped in. */
  stdin: AsyncIterable<string> | null;
  stdout: LineSink;
  stderr: LineSink;
  fs: ShellFs;
  /**
   * Stops the command; long loops check it. Today only runStandalone's time
   * limit fires it — Ctrl+C and kill arrive with the pipeline executor (step 5).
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
 * Run a stream command with no stdin and its stdout/stderr gathered into one
 * result — how every text utility runs until pipes exist (step 5).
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
  const lines: string[] = [];
  /** Output rows (a line may hold newlines) written by stderr. */
  const stderrLines: number[] = [];
  let rows = 0;
  let dropped = 0;
  let stderrPastCap = 0;
  const push = (line: string, fromStderr: boolean) => {
    const n = line.split("\n").length;
    if (fromStderr) for (let k = 0; k < n; k++) stderrLines.push(rows + k);
    rows += n;
    lines.push(line);
  };
  const sinkFor = (fromStderr: boolean): LineSink => ({
    write(line) {
      if (lines.length < MAX_OUTPUT_LINES) push(line, fromStderr);
      else if (fromStderr && stderrPastCap < STDERR_RESERVE) {
        stderrPastCap++;
        push(line, true);
      } else dropped++;
    },
  });
  const stdout = sinkFor(false);
  const stderr = sinkFor(true);
  const timer = new AbortController();
  const handle = setTimeout(() => timer.abort(), limitMs);
  let code: number;
  try {
    code = await cmd.run(argv, { stdin: null, stdout, stderr, fs, signal: timer.signal });
  } finally {
    clearTimeout(handle);
  }
  // Both trailers bypass the cap: they say what the cap and the clock hid.
  if (dropped > 0) push(`[${dropped} more line${dropped === 1 ? "" : "s"} not shown]`, false);
  if (timer.signal.aborted) {
    push(`${cmd.name}: stopped after ${limitMs / 1000}s (time limit)`, true);
    code = EXIT_TIMED_OUT;
  }
  return { success: code === 0, exitCode: code, output: lines.join("\n"), stderrLines, timestamp: new Date() };
}
