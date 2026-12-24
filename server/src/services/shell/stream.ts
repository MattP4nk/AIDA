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
  /** File text exactly as `cat` would show it to this player. */
  readText(path: string): Promise<FsResult<string>>;
  /** Directory entries this player may see, hidden ones included (as `ls -a`). */
  list(path: string): Promise<FsResult<FsEntry[]>>;
  stat(path: string): Promise<FsResult<{ isDirectory: boolean }>>;
}

export interface ShellIO {
  /** Lines from the previous pipeline stage; null when nothing is piped in. */
  stdin: AsyncIterable<string> | null;
  stdout: LineSink;
  stderr: LineSink;
  fs: ShellFs;
  /** Ctrl+C, kill, timeout. Long loops check it. */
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

/**
 * A standalone run returns at most this many lines. Output is otherwise
 * bounded only by file sizes, and `grep -r` over a whole server can be large;
 * scrollback is not the place for it (paging is a later Phase 9 item).
 */
export const MAX_OUTPUT_LINES = 2000;

/**
 * Run a stream command with no stdin and its stdout/stderr gathered into one
 * result — how every text utility runs until pipes exist (step 5).
 *
 * stderr lines are interleaved with stdout in the order written, as a
 * terminal shows them. `exitCode` is the command's own (grep tells "no
 * match", 1, from "trouble", 2); `success` is exit code 0.
 */
export async function runStandalone(cmd: StreamCommand, argv: string[], fs: ShellFs): Promise<CommandResult> {
  const lines: string[] = [];
  let dropped = 0;
  const sink: LineSink = {
    write(line) {
      if (lines.length < MAX_OUTPUT_LINES) lines.push(line);
      else dropped++;
    },
  };
  const code = await cmd.run(argv, {
    stdin: null,
    stdout: sink,
    stderr: sink,
    fs,
    signal: new AbortController().signal,
  });
  if (dropped > 0) lines.push(`[${dropped} more line${dropped === 1 ? "" : "s"} not shown]`);
  return { success: code === 0, exitCode: code, output: lines.join("\n"), timestamp: new Date() };
}
