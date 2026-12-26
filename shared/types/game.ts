import type { CommandData } from "./commandData";
// Core Game Types

import type { FactionReputation } from "./faction";
import type { MissionInfo } from "./mission";
import type { CurrentServerInfo } from "./network";

export interface TerminalTab {
  id: string;
  label: string;
  serverId?: string;
  currentDirectory: string;
  commandHistory: Command[];
  createdAt: Date;
  lastActivity: Date;
  isProcessing: boolean;
  processingCommand?: string;
}

export interface Command {
  id: string;
  userId: string;
  command: string;
  args: string[];
  timestamp: Date;
  serverId?: string;
  rawInput?: string;
  terminalId?: string;
  /**
   * A history entry for a pipeline (one entry per typed line): every stage's
   * command, in order, so `stats` counts each command the line ran. Absent
   * for a single command, which is just `command`.
   */
  stages?: string[];
  /**
   * A raw-text command's flags (`msg -e bob hi`), taken out of `args` by the
   * line splitter (server shell/lineSyntax.ts splitRawText): `true`, or a
   * value flag's value. A handler reads its flags here, never in `args`.
   */
  flags?: Record<string, string | true>;
}

export interface ParsedCommand {
  command: string;
  args: string[];
  /** See Command.flags. */
  flags?: Record<string, string | true>;
  rawInput: string;
  isValid: boolean;
  error?: string;
  /**
   * Present when the line is a pipeline or carries a redirection (Phase 9
   * step 5). `command`/`args` then repeat the first stage. Absent: one plain
   * command, run exactly as before pipes existed.
   */
  pipeline?: PipelinePlan;
}

/** One line's pipeline: its stages in order, and where its input and output go. */
export interface PipelinePlan {
  /**
   * A raw-text stage's `flags`: see Command.flags. Its `textFrom`: where its
   * free text starts in `args` (server/src/services/shell/lineSyntax.ts
   * RawWalk; SHELL_TEXT_FROM for echo and upload) — absent for any other
   * command, all of whose arguments are values.
   */
  stages: { command: string; args: string[]; flags?: Record<string, string | true>; textFrom?: number }[];
  /** `< path`, as typed — the first stage's stdin. */
  stdinPath?: string;
  /** `> path` (append false) or `>> path` (append true), as typed — the last stage's stdout. */
  stdout?: { path: string; append: boolean };
}

export interface CommandResult {
  success: boolean;
  output: string | string[];
  exitCode?: number;
  /**
   * Which rows of `output` (0-based, after splitting on newlines) the command
   * wrote to STDERR. Set by stream commands (grep, head, …), whose stdout and
   * stderr share one output: the client colours by row instead of painting
   * the whole result by `success` — `grep -c x f` with no match prints a
   * plain "0" and exits 1, and `grep x a missing` mixes real matches with an
   * error. Absent: the whole output is one stream, coloured by `success`.
   */
  stderrLines?: number[];
  /** The structured part of the answer — see ./commandData.ts. Was `any`. */
  data?: CommandData;
  error?: string;
  timestamp: Date;
  executionTime?: number;
  // `openDialog` DELETED 2026-12-22 (MD5): 27 server results asked the client
  // to open mail/chat/forum. Most were unreachable (the client routes those
  // commands to a dialog before the server sees them); the reachable ones
  // (`contact`, `inbox <x>`) opened a dialog over the answer the terminal had
  // just printed. Dialogs are the CLIENT's call: a bare dialog command, a
  // click, a shortcut, or an incoming chat (Terminal.maybeOpenChatFor).
  terminalId?: string;
  /**
   * SERVER-INTERNAL, folded into `output` before the reply: what a read
   * earned (vault, fragment, credentials), already censored. Kept apart so a
   * pipe or a redirect never carries it — it is for the player's screen
   * (Phase 9 step 5). Set by `cat` and the text utilities.
   */
  notices?: string;
  /**
   * SERVER-INTERNAL: `output` is a file's exact text (`cat`), so a missing
   * final newline is real, not a display convention. A pipe passes it on
   * as is, so `cat f | wc -c` counts what `wc -c f` counts.
   */
  exactOutput?: boolean;
  suggestedCommand?: string;
  soundEvent?: "submit" | "success" | "error" | "connected" | "hackSuccess" | "processComplete" | "levelUp" | "alert" | "notification";
  renderMode?: "instant" | "typewriter" | "cinematic";
}

/**
 * The reply to `command:execute`, delivered as its acknowledgement: a
 * CommandResult whose output is always lines and whose exit code is always set.
 */
export interface CommandReply extends CommandResult {
  output: string[];
  exitCode: number;
}

export interface ValidationResult {
  valid: boolean;
  error?: string;
  details?: Record<string, unknown>;
}

export interface ServerState {
  serverId: string;
  connectedPlayers: string[];
  isOnline: boolean;
  lastUpdate: Date;
  activeConnections: number;
}

export interface GameState {
  player: PlayerInfo;
  currentServer?: CurrentServerInfo;
  inventory: InventoryItem[];
  missions: MissionInfo[];
  // `notifications` DELETED 2026-12-22: filled from GameEvent rows (not
  // notifications) through a cast, on every state build, and read by nothing.
  // Notifications arrive on the `notification` event and replay on connect.
  stats: PlayerStats;
}

export interface PlayerInfo {
  id: string;
  username: string;
  ip: string;
  level: number;
  experience: number;
  credits: number;
  skills: PlayerSkills;
  reputation: FactionReputation;
}

export interface PlayerSkills {
  hacking: number;
  networking: number;
  cryptography: number;
  stealth: number;
  socialEng: number;
  forensics: number;
}

export interface InventoryItem {
  id: string;
  name: string;
  type: string;
  description: string;
  quantity: number;
  metadata?: any; // any: required for downstream compatibility
}

// `Notification`, `NotificationType` and `NotificationPriority` DELETED
// 2026-12-22 — see ./notification.ts for the one vocabulary that replaced them.

export interface PlayerStats {
  totalPlayTime: number;
  commandsExecuted: number;
  successfulHacks: number;
  failedHacks: number;
  missionsCompleted: number;
  serversDiscovered: number;
  filesAccessed: number;
  messagesSent: number;
}

// Progress Service Types
export interface SaveTrigger {
  userId: string;
  reason: string;
  timestamp: Date;
  priority: SavePriority;
}

export enum SavePriority {
  LOW = "low",
  NORMAL = "normal",
  HIGH = "high",
  IMMEDIATE = "immediate",
}

export interface ProgressBackup {
  id: string;
  userId: string;
  data: Record<string, unknown>;
  createdAt: Date;
  reason: string;
  checksum?: string;
}

// Player Home System
export interface PlayerHomeSystem {
  serverId: string;
  userId: string;
  initialized: boolean;
  starterFilesCreated: boolean;
  currentDirectory: string;
  customizations?: HomeCustomization;
}

export interface HomeCustomization {
  theme?: string;
  aliases?: Record<string, string>;
  environmentVars?: Record<string, string>;
  customPrompt?: string;
}

// Typed Constants

/** Content draft lifecycle status */
export const DraftStatus = {
  DRAFT: "draft",
  APPROVED: "approved",
  REJECTED: "rejected",
  APPLIED: "applied",
} as const;
export type DraftStatus = (typeof DraftStatus)[keyof typeof DraftStatus];

/** Narrative epoch status */
export const EpochStatus = {
  DRAFT: "draft",
  ACTIVE: "active",
  COMPLETED: "completed",
} as const;
export type EpochStatus = (typeof EpochStatus)[keyof typeof EpochStatus];

/** Reserved PIDs for virtual UI processes (ProcessBar) */
export const ReservedPID = {
  HACK_CHALLENGE: -1,
  CONNECTION_CHALLENGE: -2,
  FILE_CHALLENGE: -3,
} as const;
export type ReservedPID = (typeof ReservedPID)[keyof typeof ReservedPID];
