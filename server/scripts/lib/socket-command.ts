/**
 * Run a command the way the client does: `command:execute` over the socket,
 * answered through its acknowledgement (2026-12-22 — the REST route and the
 * `command:error` reply event are gone).
 *
 * Harnesses used to wait for the next `command:result` EVENT, which is also
 * how the server pushes asynchronous output (a hack session finishing, say):
 * a helper waiting with `once("command:result")` could take a push for its
 * reply. The acknowledgement belongs to exactly one command, so that cannot
 * happen any more.
 *
 * A missing reply is not an exception: it settles as a reply with
 * `timedOut: true` and the output `<timeout>`, so a harness check fails on it
 * instead of the whole harness dying.
 */
import type { CommandReply } from "../../../shared/types";

/**
 * Just what this needs of a client socket. The server has no socket.io-client
 * dependency (harnesses borrow the client's build by path), so it is not
 * imported for its type.
 */
export interface CommandSocket {
  emit(event: string, ...args: any[]): unknown;
}

export type SocketCommandReply = CommandReply & { timedOut?: true };

export interface SocketCommandOptions {
  args?: string[];
  terminalId?: string;
  terminalCols?: number;
  serverId?: string;
  /** How long to wait for the acknowledgement. Default 8000ms. */
  timeoutMs?: number;
}

export function runSocketCommand(
  socket: CommandSocket,
  command: string,
  opts: SocketCommandOptions = {},
): Promise<SocketCommandReply> {
  const { timeoutMs = 8000, ...payload } = opts;
  return new Promise((resolve) => {
    const timer = setTimeout(
      () => resolve({ success: false, output: ["<timeout>"], exitCode: -1, timestamp: new Date(), timedOut: true }),
      timeoutMs,
    );
    socket.emit("command:execute", { command, ...payload }, (reply: CommandReply) => {
      clearTimeout(timer);
      resolve(reply);
    });
  });
}

/** The reply's output as one string. */
export function replyText(reply: { output?: string | string[] } | null | undefined): string {
  const out = reply?.output;
  return Array.isArray(out) ? out.join("\n") : String(out ?? "");
}

/** Run a command and return its output as one string. */
export async function runSocketCommandText(
  socket: CommandSocket,
  command: string,
  opts: SocketCommandOptions = {},
): Promise<string> {
  return replyText(await runSocketCommand(socket, command, opts));
}
