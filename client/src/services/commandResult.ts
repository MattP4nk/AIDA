/**
 * What the terminal does with a command and its server result, minus the
 * component state.
 *
 * A8: these lived inside Terminal.svelte's 292-line `handleSubmit`. They touch
 * only stores (passed in, so a harness can drive them with plain `writable`s)
 * or nothing at all, so they can be tested without a browser. Anything that
 * assigns component state stays in the component, where Svelte tracks it.
 */
import type { Writable } from "svelte/store";
import { ReservedPID } from "../../../shared/types";
import type { CommandData } from "../../../shared/types/commandData";

// ── Commands that open a dialog instead of going to the server ────────────

/** Typed so the compiler checks every route against what openDialog accepts. */
export type DialogName = "shop" | "equipment" | "chat" | "mail" | "forum";

interface DialogRoute {
  dialog: DialogName;
  /** forum receives the parsed command and runs it; the others open bare. */
  passCommand: boolean;
}

const DIALOG_COMMANDS: Record<string, DialogRoute> = {
  shop: { dialog: "shop", passCommand: false },
  inventory: { dialog: "equipment", passCommand: false },
  equipment: { dialog: "equipment", passCommand: false },
  gear: { dialog: "equipment", passCommand: false },
  scripts: { dialog: "equipment", passCommand: false },
  // `msg <user> <text>` goes to the SERVER (see SEND_WITH_ARGS); bare, it
  // opens the dialog. The dialog loads its own contacts by running `chat`.
  msg: { dialog: "chat", passCommand: false },
  message: { dialog: "chat", passCommand: false },
  // `chat <user>` opens the dialog ON that conversation (MD5). The server has
  // no `chat <user>`: sent there it was a usage error.
  chat: { dialog: "chat", passCommand: true },
  dm: { dialog: "chat", passCommand: false },
  mail: { dialog: "mail", passCommand: false },
  inbox: { dialog: "mail", passCommand: false },
  messages: { dialog: "mail", passCommand: false },
  forum: { dialog: "forum", passCommand: true },
  forums: { dialog: "forum", passCommand: true },
};

/**
 * The dialog a command opens, or null if it goes to the server. Was five
 * near-identical `if` blocks in handleSubmit, each repeating the same
 * three-line exit.
 */
/**
 * Dialog commands that run on the SERVER when given arguments. Since v1.0
 * every one of these opened its dialog bare, and no dialog read what was
 * typed — so `msg bob hello`, `mail bob "subj" body` and `mail decrypt <id>`
 * typed in the terminal silently did nothing (msg/dm/message found
 * 2026-12-22; mail by the end-of-Phase-7 review). Bare, they still open the
 * dialog. Not `inbox` (the server ignores its arguments, so the dialog is the
 * better answer) and not `chat` (its argument picks the conversation — MD5).
 */
const SEND_WITH_ARGS = new Set(["msg", "message", "dm", "mail"]);

export function resolveDialogCommand(
  command: string,
): { dialog: DialogName; data?: { command: string[]; line: string } } | null {
  const cmdParts = command.trim().split(/\s+/);
  // Own keys only: a plain object answers `constructor` / `__proto__` with
  // Object's own members, which routed to `{ dialog: undefined }` and left the
  // terminal blurred behind a dialog that never opened.
  const name = cmdParts[0]!.toLowerCase();
  if (!Object.prototype.hasOwnProperty.call(DIALOG_COMMANDS, name)) return null;
  if (SEND_WITH_ARGS.has(name) && cmdParts.length > 1) return null;
  const route = DIALOG_COMMANDS[name]!;
  // `line`: the command as typed — a dialog that runs it sends that, not its
  // words rejoined (that collapsed the spacing inside quoted text).
  return route.passCommand ? { dialog: route.dialog, data: { command: cmdParts, line: command.trim() } } : { dialog: route.dialog };
}

/** Which conversation the chat dialog should open on. */
export interface ChatFocus {
  id?: string;
  username?: string;
}

/** `chat <user>` / `chat history <id> [username]`: the conversation named. */
export function chatFocusFromCommand(command: string[] | undefined): ChatFocus | null {
  if (!command || command.length < 2) return null;
  const rest = command.slice(1);
  if (rest[0]!.toLowerCase() === "history") {
    // ChatDialog's own form is `chat history <contactId> <username>`.
    if (rest.length < 2) return null;
    return rest[2] ? { id: rest[1]!, username: rest[2] } : { id: rest[1]!, username: rest[1]! };
  }
  return { username: rest[0]! };
}

/**
 * MD5 (maintainer, 2026-12-22): an incoming CHAT message opens the chat
 * dialog on its sender; MAIL never opens anything by itself.
 *
 * It must not hijack the player: not over another dialog, not during a hack /
 * connection / file challenge (a modal over a timed challenge costs the
 * challenge), not while a command runs, and not while they are typing a
 * command. In those cases the toast still announces it and a click opens it.
 * Messages already present when the terminal mounted (offline backlog) are
 * never auto-opened — `seen` covers them.
 */
export function chatAutoOpenFocus(
  msg: { id: string; subject?: string | null; senderId: string; senderUsername?: string | null },
  state: { seen: boolean; dialogOpen: boolean; challengeActive: boolean; executing: boolean; typing: boolean },
): ChatFocus | null {
  if (state.seen) return null;
  if (msg.subject && msg.subject.trim() !== "") return null; // mail
  if (state.dialogOpen || state.challengeActive || state.executing || state.typing) return null;
  return msg.senderUsername ? { id: msg.senderId, username: msg.senderUsername } : { id: msg.senderId };
}

/** A command's output as one message (it arrives as lines). */
export function outputText(output: string | string[]): string {
  return Array.isArray(output) ? output.join("\n") : output;
}

// ── Challenge state carried on a command result (reply or push) ───────────

export interface ChallengeStores {
  activeProcesses: Writable<any[]>;
  activeConnectionSession: Writable<any>;
  activeHackSession: Writable<any>;
  activeFileChallenge: Writable<any>;
}

/**
 * Start, advance or clear the connection / hack / file-access challenge a
 * result describes, and keep the ProcessBar entry for each in step.
 *
 * Moved verbatim from handleSubmit. The one change: it did
 * `const { activeProcesses } = await import("../services/socket")` five
 * times, re-importing a store Terminal.svelte already imported statically.
 */
export function applyChallengeState(data: CommandData | undefined, stores: ChallengeStores): void {
  const { activeProcesses, activeConnectionSession, activeHackSession, activeFileChallenge } = stores;

  // Connection challenge start
  if (data?.connectionSessionId && data?.connectionChallenge) {
    activeConnectionSession.set({
      active: true,
      targetIp: data.targetIp,
      challenge: data.connectionChallenge,
      sessionId: data.connectionSessionId,
    });
    // Register in ProcessBar for countdown
    const connTimeLimit = data.connectionChallenge?.timeLimit || 45;
    activeProcesses.update(procs => [
      ...procs.filter((p: any) => p.pid !== ReservedPID.CONNECTION_CHALLENGE),
      { pid: ReservedPID.CONNECTION_CHALLENGE, type: "connection_challenge", description: `Connection challenge — ${data.targetIp}`, progress: 0, eta: connTimeLimit },
    ]);
  }
  if (data?.connectionResolved) {
    activeConnectionSession.set(null);
    activeProcesses.update(procs => procs.filter((p: any) => p.pid !== ReservedPID.CONNECTION_CHALLENGE));
  }

  // A hack session STARTS only from a `command:result` PUSH (the hack
  // process), which socket.ts handles before calling this. There was a branch
  // here for a start in a command's own reply — the server's synchronous "no
  // memoryService" hack path — which A4 deleted as unreachable; left in, it
  // would open a hack panel for any reply that carried `sessionId` and
  // `targetIp`.
  // Handle hack layer progression (nextChallenge) or resolution (hackResolved)
  if (data?.nextChallenge) {
    activeHackSession.update((session: any) => {
      if (!session) return session;
      return { ...session, currentLayer: (session.currentLayer || 0) + 1, challenge: data.nextChallenge };
    });
  }
  if (data?.hackResolved) {
    activeHackSession.set(null);
    activeProcesses.update(procs => procs.filter((p: any) => p.pid !== ReservedPID.HACK_CHALLENGE));
  }

  // File-access challenge start
  if (data?.fileAccessSessionId && data?.fileAccessType) {
    activeFileChallenge.set({
      active: true,
      type: data.fileAccessType,
      targetFile: data.targetFile,
      targetDir: data.targetDir,
      challenge: data.challenge,
      sessionId: data.fileAccessSessionId,
    });
    activeProcesses.update(procs => [
      ...procs.filter((p: any) => p.pid !== ReservedPID.FILE_CHALLENGE),
      { pid: ReservedPID.FILE_CHALLENGE, type: "file_challenge", description: `${data.fileAccessType} challenge`, progress: 0, eta: data.challenge?.timeLimit || 60 },
    ]);
  }
  // Handle file access resolution
  if (data?.fileAccessResolved) {
    activeFileChallenge.set(null);
    activeProcesses.update(procs => procs.filter((p: any) => p.pid !== ReservedPID.FILE_CHALLENGE));
  }
}

// ── The suggested next command ─────────────────────────────────────────────

/**
 * The command to offer next: the server's own `suggestedCommand` if it sent
 * one, else a regex over the output — accepted ONLY when its first word is a
 * known command, so file content like "report to..." is not offered.
 * null means "leave the current suggestion as it is", as before.
 */
export function extractSuggestedCommand(
  result: { suggestedCommand?: string; output?: string | string[] },
  knownCommands: readonly string[],
): string | null {
  if (result.suggestedCommand) return result.suggestedCommand;
  const outputText = Array.isArray(result.output)
    ? result.output.join("\n")
    : result.output || "";
  const suggestionMatch = outputText.match(
    /(?:Submit with|Submit:|Try:|Use:|Run:|Type:)\s+([a-z][a-z0-9_.]+(?:\s+\S+)*)/i,
  );
  if (suggestionMatch?.[1]) {
    const firstWord = suggestionMatch[1].split(/\s+/)[0]?.toLowerCase() || "";
    if (knownCommands.includes(firstWord)) return suggestionMatch[1].trim();
  }
  return null;
}
