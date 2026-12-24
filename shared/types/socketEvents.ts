/**
 * A3 — the socket event contract, APPLIED (2026-12-22).
 *
 * Both maps are the generics of the real sockets: `GameServer`/`GameSocket` in
 * `server/src/sockets/types.ts` and the client's `Socket<…>` in
 * `client/src/services/socket.ts`. So an emit with a misspelt name, a missing
 * field or an extra one, and a listener reading a field the payload does not
 * have, are COMPILE errors on both sides. Before this the maps were prose: a
 * listener read `data.sender` from a payload that has `senderUsername` and
 * showed "From undefined" on every message for as long as it existed.
 *
 * The history (2026-09-24 audit): there was no map anywhere and 50 event names
 * were orphaned — listeners for events never emitted, emits nobody heard.
 * `scripts/check-socket-contract.ts` fails any NAME that loses its other end;
 * these types fail any PAYLOAD that does.
 *
 * Payloads are what the emitter sends. A `Date` arrives at the client as an
 * ISO string, hence `Stamp`.
 */

import type { AvatarInfo } from "./auth";
import type { CommandReply, CommandResult, GameState, TerminalTab } from "./game";
import type { StateDelta } from "./socket";
import type { NotificationCategory, NotificationPriority } from "./notification";
import type { MissionObjective } from "./mission";

/** One tab-completion candidate: the completed word, unquoted. */
export interface CompletionCandidate {
  value: string;
  /** A directory: the word is not ended, so Tab can go deeper. */
  dir?: boolean;
}

/** The answer to `shell:complete`: what replaces the span [from, to) of the line. */
export interface CompletionReply {
  from: number;
  to: number;
  /** The quote the word left open (`"` or `'`); the client keeps it. */
  openQuote: '"' | "'" | null;
  candidates: CompletionCandidate[];
  /** More matched than were sent (MAX_CANDIDATES). */
  truncated?: boolean;
  /**
   * The server did not complete (rate limit, malformed request, an error).
   * from/to still sit at the cursor, so a client that ignores this field
   * leaves the line and the caret where they were.
   */
  refused?: true;
}

/** A Date on the server, an ISO string by the time the client sees it. */
export type Stamp = Date | string;

/**
 * An asynchronous push into the terminal: a hack session starting, a scan or
 * download finishing. A command's OWN reply is the `command:execute` ack.
 *
 * `output` is a STRING. It was `string | string[]` and the client's
 * `addOutputLine` takes a string, so an emitter sending an array (hackCommands
 * did) put an array into a string field. The type now refuses that.
 */
export interface CommandPush {
  success: boolean;
  output: string;
  timestamp: Stamp;
  terminalId?: string | undefined;
  soundEvent?: CommandResult["soundEvent"] | undefined;
  suggestedCommand?: string | undefined;
  /** As untyped as a reply's `data` (CommandResult.data is `any`): typing the
   *  challenge/session data carried here is its own wire-format job. */
  data?: CommandResult["data"];
}


/** A persisted notification (utils/notify.ts) or its replay (handlers.ts).
 *  Producer data is spread underneath the envelope, hence the index signature. */
export interface NotificationPayload {
  [extra: string]: unknown;
  id?: string | undefined;
  type: string;
  title: string;
  message: string;
  category?: NotificationCategory | undefined;
  priority?: NotificationPriority | undefined;
  severity?: string | undefined;
  timestamp?: Stamp | undefined;
  replayed?: boolean | undefined;
}

export interface FragmentEventBase {
  fragmentId: string;
  name: string;
  keyType: string;
  fragmentNum: number;
  message: string;
}

export interface PresencePayload {
  userId: string;
  username: string;
  serverId: string;
  timestamp: Stamp;
}

/** Sent by the server, listened for by the client. */
export interface ServerToClientEvents {
  /** keyFragmentService.announceFragmentAccess — a claim, steal, transfer or AIDA intel. */
  "commands:unlocked": (payload: CommandsUnlocked) => void;
  // ── terminal ───────────────────────────────────────────────────────────
  "command:result": (data: CommandPush) => void;
  "terminal:created": (data: { success: true } & TerminalTab) => void;
  "terminal:closed": (data: { success: true; terminalId: string }) => void;
  "terminal:switched": (data: { success: true; terminalId: string }) => void;
  "terminal:list": (data: { success: true; terminals: TerminalTab[]; activeTerminalId: string }) => void;
  "terminal:error": (data: { success: false; error: string }) => void;

  // ── state ──────────────────────────────────────────────────────────────
  /**
   * The authoritative player state, and the incremental updates to it.
   * `state:delta` paths are dotted and must match what
   * `shared/utils/stateDelta.ts` walks — a renamed path does not throw, it
   * silently stops updating the UI.
   */
  "state:update": (data: { fullState: GameState; timestamp: Stamp }) => void;
  "state:delta": (data: { delta: StateDelta; timestamp: Stamp }) => void;
  "resources:update": (data: {
    cpuUsed: number; cpuTotal: number;
    ramUsed: number; ramTotal: number;
    bwUsed: number; bwTotal: number;
  }) => void;

  // ── connection ─────────────────────────────────────────────────────────
  "force:disconnect": (data: { reason?: string | undefined }) => void;
  "connection:refused": (data: { reason: string }) => void;
  "user:status_change": (data: { userId: string; isOnline: boolean; timestamp: Stamp }) => void;
  "server:user_connected": (data: PresencePayload) => void;
  "server:user_disconnected": (data: PresencePayload) => void;

  // ── notifications & messaging ──────────────────────────────────────────
  /**
   * ACKNOWLEDGED: the ack is what marks the row read (see utils/notify.ts).
   * The client answers `ack(true)`. The argument carries nothing; it exists
   * because Socket.IO's types only give the server's broadcast-with-timeout
   * callback its `responses` array when the ack has a required parameter.
   */
  notification: (data: NotificationPayload, ack: (received: true) => void) => void;
  "system:broadcast": (data: { message: string; from: string; timestamp: Stamp }) => void;
  "message:received": (data: {
    id: string;
    messageId: string;
    senderId: string;
    senderUsername: string;
    recipientId: string;
    recipientUsername: null;
    subject: string | null;
    content: string;
    timestamp: Stamp;
    isEncrypted: boolean;
    messageType: string;
    isRead: boolean;
    from: string;
    preview: string;
    avatar: AvatarInfo;
  }) => void;
  "message:new_mail": (data: {
    id: string;
    senderId: string;
    senderUsername: string;
    subject?: string | undefined;
    timestamp: Stamp;
    isEncrypted: boolean;
    messageType: string;
    avatar: AvatarInfo;
  }) => void;
  /** The recipient opened a message you sent. */
  "message:read_receipt": (data: { messageId: string; readBy: string; readAt: string }) => void;
  "typing:start": (data: { userId: string; username: string }) => void;
  "typing:stop": (data: { userId: string }) => void;
  "moderation:flagged": (data: { type: "post" | "reply" | "message"; id: string; reason: string }) => void;
  "security:warning": (data: {
    type?: string | undefined;
    message: string;
    forumName?: string | undefined;
    severity?: string | undefined;
  }) => void;

  // ── hacking & servers ──────────────────────────────────────────────────
  "server:alert": (data: {
    serverId: string;
    serverName: string;
    severity: string;
    message: string;
    intruderId?: string | undefined;
  }) => void;
  "server:discovered": (data: {
    count: number;
    subnet: string;
    servers: { id: string; name: string; ipAddress: string }[];
  }) => void;

  // ── processes ──────────────────────────────────────────────────────────
  "process:started": (data: {
    pid: number;
    type: string;
    targetLabel: string;
    description: string;
    eta: number;
    cpuCost: number;
    ramCost: number;
    bwCost: number;
    priority: number;
  }) => void;
  "process:progress": (data: { pid: number; progress: number; eta: number }) => void;
  "process:completed": (data: { pid: number; type: string; targetLabel: string }) => void;
  "process:cancelled": (data: { pid: number }) => void;

  // ── missions & progression ─────────────────────────────────────────────
  "mission:assigned": (data: {
    missionId: string;
    title: string;
    description: string;
    difficulty: string | number;
    rewards: unknown;
  }) => void;
  /** The objective in the same shape as `GameState.missions[].objectives[]`. */
  "mission:objective:updated": (data: { missionId: string; objective: MissionObjective }) => void;
  "mission:completed": (data: { missionId: string; title: string; rewards: unknown }) => void;
  "mission:expired": (data: { missionId: string }) => void;
  // `player:levelup`, `rewards:xp_granted`, `rewards:credits_granted` DELETED
  // 2026-12-22: each occurrence also produced a persisted notification, so the
  // client showed it twice (three times for a payout). See index.ts.
  "achievement:unlocked": (data: { id: string; name: string; description: string; category: string }) => void;
  "reputation:changed": (data: {
    factionId: string;
    factionName: string;
    amount: number;
    newReputation?: number | undefined;
    reason?: string | undefined;
  }) => void;

  // ── factions ───────────────────────────────────────────────────────────
  "faction:contest_started": (data: {
    contestId: string;
    serverName: string;
    serverIp: string;
    attackingFaction: string;
    defendingFaction?: string | undefined;
  }) => void;
  "faction:contest_resolved": (data: {
    contestId: string;
    serverName: string;
    winnerId: string | null;
    winnerName?: string | undefined;
  }) => void;

  // ── story / AIDA fragments ─────────────────────────────────────────────
  "story:key-fragment": (data: {
    name: string;
    keyType: string;
    fragmentNum: number;
    description: string;
    method: string;
  }) => void;
  "story:fragment-stolen": (data: FragmentEventBase) => void;
  "story:fragment-transferred": (data: FragmentEventBase) => void;
  "story:fragment-intel": (data: { fragmentId: string; currentHolder: string; message: string }) => void;
  "story:endgame-unlocked": (data: { userId: string; message: string }) => void;
  "story:endgame-completed": (data: { userId: string; choice: string; narrative: string; completedAt: Stamp }) => void;

  // ── world / forum ──────────────────────────────────────────────────────
  /**
   * Both go to room `forum:<forumId>`. A player is in it for every forum
   * `forumAccessService.getLiveFeedForums` returns (registered, not banned,
   * active, no proxy): joined on authentication (sockets/handlers.ts) and
   * re-synced over all their tabs by `syncLiveFeedRoom` on register, ban and
   * unban. Before that fix nothing joined the room — matching names (or
   * types) is not enough; the listener must also be in the room the event is
   * sent to.
   */
  "forum:new-post": (data: { postId: string; title: string; author: string; isAI?: boolean | undefined }) => void;
  "forum:new-reply": (data: {
    postId: string;
    replyId?: string | undefined;
    author: string;
    isAI?: boolean | undefined;
    isNPC?: boolean | undefined;
  }) => void;
  /** The world feed. Gated on `isGlobal` (eventService). */
  "game:event:public": (data: {
    id?: string | undefined;
    type: string;
    title: string;
    description?: string | undefined;
    severity?: string | undefined;
    metadata?: Record<string, unknown> | undefined;
    timestamp: Stamp;
  }) => void;
}

/** The reply to `authenticated` / `authenticate:request`. */
export interface AuthAck {
  success: boolean;
  userId?: string | undefined;
  username?: string | undefined;
  error?: string | undefined;
  /**
   * Whether the fragment commands exist for this player yet (the server's
   * `hasFragmentAccess`). The client keeps them out of Tab completion,
   * the palette and clickable output until it is true (maintainer, 2026-12-22:
   * "keep those commands hidden until the player actually has said information
   * about them"). Later grants arrive as `commands:unlocked`.
   */
  fragmentAccess?: boolean | undefined;
}

/** A command group became available to this player mid-session. */
export interface CommandsUnlocked {
  group: "fragment";
}

/** Sent by the client, listened for by the server. */
export interface ClientToServerEvents {
  /**
   * The acknowledgement is what makes this work: `handleAuthentication`
   * answers only through it.
   */
  authenticated: (ack?: (response: AuthAck) => void) => void;
  "authenticate:request": (ack?: (response: AuthAck) => void) => void;

  /**
   * Run a command — the ONLY command path (POST /api/command/execute was
   * deleted 2026-12-22). The reply, refusals included, is the acknowledgement;
   * without one the server drops the command, since it has nowhere to answer.
   * The payload is validated at runtime too: a type is not a trust boundary.
   */
  "command:execute": (
    data: { command: string; args?: string[]; serverId?: string; terminalId?: string; terminalCols?: number },
    ack: (reply: CommandReply) => void,
  ) => void;

  /**
   * Phase 9: complete the ARGUMENT under the cursor (paths, known hosts, PIDs,
   * items) — server/src/services/shellCompletion.ts. Command names complete on
   * the client. Answered through the ack only; rate limited.
   */
  "shell:complete": (
    data: { line: string; cursor: number },
    ack: (reply: CompletionReply) => void,
  ) => void;

  /**
   * Ask for a full `state:update` — sent when a `state:delta` cannot be
   * applied. Throttled on the client AND rate limited on the server.
   */
  "state:request": () => void;

  "terminal:create": (data: { label?: string }) => void;
  "terminal:close": (data: { terminalId: string }) => void;
  "terminal:switch": (data: { terminalId: string }) => void;
  "terminal:list": () => void;
  "typing:start": (data: { recipientId: string }) => void;
  "typing:stop": (data: { recipientId: string }) => void;
}

/** Server-to-server events (none: there is one process). */
export type InterServerEvents = Record<string, never>;

/** Event names that exist in code but have no counterpart. Kept as data so a
 *  harness can assert the list does not grow silently. */
export const KNOWN_ORPHANED_EVENTS = {
  /** Client listens; no server emits. Fix by wiring up or deleting. */
  clientListenersWithoutEmitter: [
    // EMPTY as of 2026-10-06. The four hack listeners that lived here were
    // resolved: `hack:error` was deleted (no producer of any kind), and
    // `hack:attempted` / `hack:successful` / `hack:blocked` were bridged from
    // index.ts — then deleted on 2026-12-22 (MD3) when the victim's alert
    // became ONE persisted notification from hackCountermeasureService.
    //
    // Keep this list empty. An entry here is a feature that is half-built, and
    // the check that reads it is the only thing that notices.
  ],
  /**
   * Removed 2026-09-24: `faction:event`, `mission:updated`,
   * `server:file_modified`, `error`. No producer existed anywhere — not a
   * socket emit, not even an internal EventEmitter. Speculative handlers for
   * events that were never built.
   */
  deletedDeadListeners: [
    // Retired 2026-09-24 with the event-delivery repair: both producers moved
    // (targeted -> `notification`, global -> `game:event:public`), so the
    // listeners went with them rather than being left waiting on nothing.
    "game:event",
    "faction:event",
    "mission:updated",
    "server:file_modified",
    "error",
    // No producer in either process system — see the note in socket.ts.
    "process:failed",
  ],
  /** Client emits; no server listens. */
  // EMPTY as of 2026-10-06. `join:room` / `leave:room` were sent by
  // `emitJoinRoom` / `emitLeaveRoom`, which had zero callers and no server
  // handler. Deleted rather than implemented: room membership is decided
  // server-side on authenticate and on forum registration, because that is the
  // only place that can tell whether a player is entitled to a room. A client
  // asking to join one by name would have been the bug, not the feature.
  clientEmitsWithoutListener: [],
  /** Server listens; no client emits. EMPTY as of 2026-12-22: commands moved
   *  onto `command:execute`, and `server:connect` / `server:disconnect` (whose
   *  only client senders had zero callers) were deleted. */
  serverListenersWithoutEmitter: [],
} as const;
