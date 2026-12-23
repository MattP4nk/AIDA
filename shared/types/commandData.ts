/**
 * `CommandResult.data` — the structured part of a command's answer.
 *
 * It was `any` ("required for downstream compatibility") from the server's
 * ~80 producers through the socket to the client's dozen readers, so nothing
 * checked that what a command sent was what its reader expected. This file is
 * the contract, written from the READERS (2026-12-22):
 *
 *   - client/src/services/commandResult.ts `applyChallengeState`
 *   - Terminal.svelte `updateContextFromData` (the prompt)
 *   - ShopDialog, EquipmentDialog, MailDialog, ChatDialog
 *
 * Every key is optional: a command sends the few that apply, and readers test
 * for presence. A key no client reads does not belong here, and an object
 * literal carrying one is a compile error at its producer — that is the point.
 * Passthroughs of service results and spreads are NOT excess-checked by the
 * compiler, so producers pick fields explicitly instead.
 *
 * NOT a security boundary: TypeScript accepts a wider object where a narrower
 * type is expected, so `challenge: rawChallenge` would still compile and leak
 * the answer. `publicChallenge()` (server/src/utils/publicChallenge.ts) is
 * what strips it.
 */
import type { AvatarInfo } from "./auth";

// ── Challenges ───────────────────────────────────────────────────────────

/**
 * The part of a minigame challenge the PLAYER may see — a whitelist built by
 * server/src/utils/publicChallenge.ts. Challenges carry their answer
 * (`solution`, answer-bearing `metadata`); this type does not.
 */
export interface PublicChallenge {
  type: string;
  difficulty: number;
  displayText: string[];
  hints: string[];
  timeLimit: number;
  maxAttempts: number;
}

// ── Shop and equipment ───────────────────────────────────────────────────

export interface ItemEffects {
  hackingBonus?: number;
  stealthBonus?: number;
  speedBonus?: number;
  detectionReduction?: number;
  successRateIncrease?: number;
  xpMultiplier?: number;
  creditsMultiplier?: number;
}

/** The summed effects of everything equipped. */
export interface CombinedBonuses {
  hackingBonus: number;
  stealthBonus: number;
  speedBonus: number;
  detectionReduction: number;
  successRateIncrease: number;
  xpMultiplier: number;
  creditsMultiplier: number;
}

/** A catalog item as the shop shows it. The server's `ShopItem` is a superset. */
export interface ShopItemView {
  id: string;
  name: string;
  description: string;
  category: string;
  price: number;
  requiredLevel: number;
  requiredSkills?: { [skill: string]: number };
  effects?: ItemEffects;
  rarity: string;
  isConsumable: boolean;
  maxStack: number;
}

/** One owned stack, with its catalog item joined. */
export interface InventoryEntryView {
  itemId: string;
  item: ShopItemView;
  quantity: number;
  /** A Date on the server, an ISO string by the time the client sees it. */
  acquiredAt: Date | string;
}

export type EquipmentSlotName = "TOOL" | "SOFTWARE" | "EXPLOIT" | "DEFENSE" | "UPGRADE";
/** Slot -> the item id equipped there. */
export type EquippedSlots = Partial<Record<EquipmentSlotName, string>>;

// ── Messages ─────────────────────────────────────────────────────────────

export type MessageType = "private" | "system" | "mission" | "alert" | "faction";

/** A mail or chat message (messageService). */
export interface MessageData {
  id: string;
  senderId: string;
  senderUsername?: string;
  recipientId: string;
  recipientUsername?: string;
  subject: string;
  content: string;
  /** A Date on the server, an ISO string by the time the client sees it. */
  timestamp: Date | string;
  isRead: boolean;
  isEncrypted: boolean;
  encryptionLevel?: number;
  messageType: MessageType;
  avatar?: AvatarInfo;
}

/**
 * The file-access challenge panels the client knows (was `string`, read into a
 * closed union by the client's store). `whois` added by MD6 — a wallet crack.
 */
export type FileAccessType = "sweep" | "crack" | "storm" | "breach" | "whois";

/** A conversation partner (chatService.getChatContacts). */
export interface ChatContact {
  userId: string;
  username: string;
  isOnline: boolean;
  unreadCount: number;
  lastMessage: string;
  lastMessageTime: Date | string;
  isContact: boolean;
  factionId: string | null;
  avatar: AvatarInfo;
}

// ── The payload ──────────────────────────────────────────────────────────

export interface CommandData {
  // Challenge state — applyChallengeState
  connectionSessionId?: string;
  connectionChallenge?: PublicChallenge;
  connectionResolved?: boolean;
  targetIp?: string;
  /** A hack session starting (sent on the hack process's `command:result` push). */
  sessionId?: string;
  totalLayers?: number;
  /** The first challenge of a hack or file-access session. */
  challenge?: PublicChallenge;
  nextChallenge?: PublicChallenge;
  hackResolved?: boolean;
  fileAccessSessionId?: string;
  fileAccessType?: FileAccessType;
  targetFile?: string;
  targetDir?: string;
  fileAccessResolved?: boolean;

  // The prompt — Terminal.svelte updateContextFromData
  user?: { username: string };
  server?: { name: string; ip?: string };
  directory?: { path: string };

  // ShopDialog — `shop`
  items?: ShopItemView[];
  credits?: number;
  // EquipmentDialog — `scripts` (inventory) and `equipment`; both send bonuses
  inventory?: InventoryEntryView[];
  equipment?: EquippedSlots;
  bonuses?: CombinedBonuses;

  // MailDialog / ChatDialog
  /** `inbox`, `mail sent`, `chat history`. */
  messages?: MessageData[];
  /** `msg` — the message as sent. */
  message?: MessageData;
  /** `mail decrypt <messageId>` — the recipient's decrypted body. */
  content?: string;
  /** `chat` — the conversation list. */
  contacts?: ChatContact[];
}
