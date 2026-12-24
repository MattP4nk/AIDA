/**
 * MessageService - Real-Time Messaging System
 *
 * Handles all messaging operations including:
 * - Private messages between players
 * - Real-time delivery via Socket.IO
 * - Read receipts and message status
 * - Message history and inbox management
 * - Token-gated AI persona messaging
 *
 * Encryption operations are delegated to MessageEncryptionService.
 * Chat history/contacts are handled by ChatService.
 *
 * Phase 2, Day 8
 */

import { prisma } from "../database/client";
import { resolveAiPersonaUserId } from "../utils/aiUserIdentity";

/**
 * Per-recipient flood protection for persona mail: at most this many messages
 * from one sender to one player inside the window. Sized so a story beat plus a
 * couple of reactions land fine, but a loop cannot bury a player's inbox.
 */
const AI_MESSAGE_FLOOD_LIMIT = 5;
const AI_MESSAGE_FLOOD_WINDOW_MS = 60 * 60 * 1000;
import type { GameIO } from "../sockets/types";
import { Logger } from "pino";
import { injectable, inject } from "tsyringe";
import { AI_SERVICE, LOGGER, MESSAGE_ENCRYPTION_SERVICE, MISSION_INTEGRATION_SERVICE, PLAYER_PROGRESS_REPOSITORY, SOCKET_IO, STORY_PROGRESSION_SERVICE } from "../di/tokens";
import type PlayerProgressRepository from "../repositories/playerProgressRepository";
import { safeExecute } from "../utils/safeExecute";
import type { MessageEncryptionService } from "./messageEncryptionService";
import type MissionIntegrationService from "./missionIntegration";
import type { AIService, EscalationOpts } from "./aiService";
import {
  findPersonaToken,
  type PersonaTokenInfo,
} from "../utils/tokenConsumption";
import { generateAvatar, getCompactAvatar } from "../utils/asciiAvatars";
import type { AvatarInfo } from "../../../shared/types";
import type { MessageData, MessageType } from "../../../shared/types/commandData";
import { moderateBeforePublish } from "../utils/moderationGate";
import { getSystemUserId } from "../utils/systemUser";
import { activeMuteMessage } from "../utils/mute";
import { resolveIdOrPrefix } from "../utils/idPrefix";
import { decryptContent } from "../utils/contentCrypto";
import { withAiPriority } from "../utils/aiPriority";
import { withAiKind } from "../utils/generationBudget";

// ==================== TYPES ====================

export type { MessageData } from "../../../shared/types/commandData";

export type { MessageType } from "../../../shared/types/commandData";

export interface SendMessageOptions {
  subject?: string;
  content: string;
  encrypt?: boolean;
  encryptionLevel?: number;
  messageType?: MessageType;
}

export interface MessageFilter {
  type?: MessageType;
  unreadOnly?: boolean;
  since?: Date;
  limit?: number;
  offset?: number;
}

export interface MessageOperationResult {
  success: boolean;
  message: string;
  data?: any;
  error?: string;
}

export interface EncryptionResult {
  encryptedContent: string;
  encryptionLevel: number;
  key: string;
}

export type { ChatContact } from "../../../shared/types/commandData";

// ==================== MESSAGE SERVICE CLASS ====================

/** A post-send hook: the message as sent, in plaintext, and its id. */
export type MessageSentCallback = (
  senderId: string,
  recipientId: string,
  content: string,
  subject: string | undefined,
  meta: { messageId: string },
) => void;

@injectable()
export class MessageService {
  private deliveryQueue: Map<string, QueuedMessage[]> = new Map();
  private deliveryProcessorInterval: NodeJS.Timeout | null = null;
  private missionIntegration: MissionIntegrationService | null = null;

  // Post-send hooks — called after a private message is successfully sent
  private messageSentCallbacks: Array<MessageSentCallback> = [];

  constructor(
    @inject(LOGGER) private logger: Logger,
    @inject(SOCKET_IO) private io: GameIO,
    @inject(PLAYER_PROGRESS_REPOSITORY)
    private playerProgress: PlayerProgressRepository,
    @inject(MISSION_INTEGRATION_SERVICE)
    missionIntegrationService?: MissionIntegrationService,
    @inject(MESSAGE_ENCRYPTION_SERVICE)
    private encryptionService?: MessageEncryptionService,
  ) {
    this.missionIntegration = missionIntegrationService || null;
    this.startDeliveryProcessor();
  }

  // ==================== AVATAR HELPER ====================

  private generateAvatarInfo(
    username: string,
    type: "player" | "npc" | "system" | "ai" = "player",
    factionId?: string,
  ): AvatarInfo {
    const avatar = generateAvatar(username, type, factionId);
    return {
      glyph: avatar.glyph,
      color: avatar.color,
      compact: getCompactAvatar(avatar),
    };
  }

  /**
   * Register a callback to be invoked after any private message is sent.
   * Used by TutorialService to intercept messages to The Architect.
   */
  onPrivateMessageSent(callback: MessageSentCallback): void {
    this.messageSentCallbacks.push(callback);
  }

  // ==================== SEND MESSAGES ====================

  /**
   * Send a private message to another player
   */
  async sendPrivateMessage(
    senderId: string,
    recipientId: string,
    options: SendMessageOptions,
  ): Promise<MessageOperationResult> {
    try {
      // Validate users exist
      const [sender, recipient] = await Promise.all([
        prisma.user.findUnique({ where: { id: senderId } }),
        prisma.user.findUnique({ where: { id: recipientId } }),
      ]);

      if (!sender) {
        return {
          success: false,
          message: "Sender not found",
          error: "SENDER_NOT_FOUND",
        };
      }

      // `admin mute` — see utils/mute.ts. The sender row is already loaded.
      const muted = activeMuteMessage(sender.mutedUntil);
      if (muted) {
        return { success: false, message: muted, error: "MUTED" };
      }

      if (!recipient) {
        return {
          success: false,
          message: "Recipient not found",
          error: "RECIPIENT_NOT_FOUND",
        };
      }

      // Get sender's cryptography skill for encryption
      const senderProgress = await prisma.playerProgress.findUnique({
        where: { userId: senderId },
      });

      // Apply censorship filtering — to the subject too. MOD1 found mail
      // subjects bypassing BOTH censorship and moderation: a player could put
      // anything in a subject over a harmless body and it was delivered as-is.
      let filteredContent = options.content;
      let filteredSubject = options.subject || "";
      try {
        const { filterContentOrThrow } = await import("./censorshipService");
        filteredContent = await filterContentOrThrow(options.content, {
          userId: senderId,
        });
        if (filteredSubject) {
          filteredSubject = await filterContentOrThrow(filteredSubject, { userId: senderId });
        }
      } catch (err) {
        // A9: FAIL CLOSED. Swallowing here published the raw message AND
        // suppressed the censorship alert that feeds DarkNet discovery.
        this.logger.error({ err, senderId }, "Censorship failed — refusing to send");
        return {
          success: false,
          message: "Unable to verify message content right now. Try again shortly.",
          error: "CENSORSHIP_UNAVAILABLE",
        };
      }

      let finalContent = filteredContent;
      let isEncrypted = false;
      let encryptionLevel: number | undefined;
      // SECURITY NOTE: Encryption keys are stored server-side deliberately to
      // enable future AI moderation and content-policy enforcement. This is a
      // conscious design choice — the threat model protects data in transit and
      // at the application boundary, not from the server itself.
      let storedEncryptionKey: string | undefined;

      // Handle encryption
      if (options.encrypt) {
        if (!senderProgress) {
          return {
            success: false,
            message: "Cannot encrypt: player progress not found",
            error: "NO_PROGRESS",
          };
        }

        const cryptoSkill = senderProgress.cryptography;
        const maxEncryptionLevel = Math.floor(cryptoSkill / 10); // 0-10 based on skill 0-100

        encryptionLevel = options.encryptionLevel
          ? Math.min(options.encryptionLevel, maxEncryptionLevel)
          : maxEncryptionLevel;

        if (encryptionLevel > 0 && this.encryptionService) {
          // A9: encrypt the FILTERED text. This read `options.content`, so
          // every encrypted message stored the raw original and the censorship
          // pass above — including its fail-closed handling — was a no-op the
          // moment a player had enough cryptography skill to encrypt.
          const encryptionResult = await this.encryptionService.encryptMessage(
            filteredContent,
            encryptionLevel,
          );
          finalContent = encryptionResult.encryptedContent;
          storedEncryptionKey = encryptionResult.key;
          isEncrypted = true;
        }
      }

      // Create message in database (includes encryption key for server-side decryption)
      const message = await prisma.message.create({
        data: {
          senderId,
          recipientId,
          subject: filteredSubject, // Empty string for chat messages
          content: finalContent,
          isRead: false,
          isEncrypted,
          encryptionLevel:
            isEncrypted && encryptionLevel !== undefined
              ? encryptionLevel
              : null,
          encryptionKey: storedEncryptionKey || null,
          messageType: options.messageType || "private",
        },
      });

      // S7(d): moderate BEFORE the recipient is told — ORDERING, not just
      // awaiting.
      //
      // The first attempt at this fix replaced the fire-and-forget IIFE *in
      // place*, which left it sitting after `deliverMessageRealtime` and the
      // `message:new_mail` broadcast. That made the call blocking without
      // making it protective: the recipient's client had already rendered the
      // content, and `isHidden` only ever suppressed a later re-fetch. Moving
      // the call is the entire point; awaiting it where it stood just added
      // latency. Anything asserting this must assert POSITION.
      const moderation = await moderateBeforePublish(
        filteredSubject ? `${filteredSubject}\n${filteredContent}` : filteredContent,
        this.logger,
        async (reason) => {
          await prisma.message.update({ where: { id: message.id }, data: { isHidden: true } });
          this.io?.to(`user:${senderId}`).emit("moderation:flagged", {
            type: "message",
            id: message.id,
            reason,
          });
        },
        (reason, opts) => this.fileModerationEscalation(message.id, reason, opts),
        "message",
      );

      // Blocked or held content is never delivered or broadcast. The row stays
      // (hidden) so moderation decisions remain auditable — and so a held
      // message can be released when an admin dismisses its report.
      if (moderation.withheld) {
        return {
          success: false,
          message:
            moderation.verdict === "review"
              ? "Message held for moderator review"
              : "Message blocked by content policy",
          data: { messageId: message.id, delivered: false, isEncrypted },
        };
      }

      // Try immediate delivery via Socket.IO
      const delivered = await this.deliverMessageRealtime(
        message.id,
        recipientId,
      );

      if (!delivered) {
        // Queue for later delivery
        this.queueMessage(recipientId, {
          messageId: message.id,
          timestamp: new Date(),
        });
      }

      // Log the message send
      await this.logMessageActivity(senderId, "send", message.id);

      // Emit new_mail event for messages with subjects (mail, not chat)
      if (filteredSubject !== "") {
        this.io.to(`user:${recipientId}`).emit("message:new_mail", {
          id: message.id,
          senderId,
          senderUsername: sender.username,
          subject: filteredSubject,
          timestamp: message.timestamp,
          isEncrypted,
          messageType: options.messageType || "private",
          avatar: this.generateAvatarInfo(sender.username, "player"),
        });
      }

      // Increment messagesSent stat (fire-and-forget).
      //
      // `updateMany`, not `update`: persona and NPC senders may have no
      // PlayerProgress row, and `update` throws P2025 on a missing record.
      // The `.catch()` swallowed it in JS but Prisma still logged an error for
      // every persona mail delivered — noise that looked like a real fault.
      // updateMany matches zero rows silently, which is the intent here.
      // `updateMany` semantics are why this is safe for persona senders, which
      // legitimately have no PlayerProgress row — `update` used to throw P2025
      // and log a Prisma error on every persona mail delivered.
      this.playerProgress
        .incrementCounter(senderId, "messagesSent")
        .catch(() => {});

      // Track for mission objectives
      if (this.missionIntegration) {
        await this.missionIntegration.onMessageSent(
          senderId,
          recipientId,
          message.id,
        );
      }

      // Fire post-send hooks (the tutorial's Architect, SEED3's NPC answers).
      // The PLAINTEXT (after censorship): `finalContent` is the ciphertext
      // when the player encrypted, so a hook matching words (the tutorial's
      // isTrainingRelatedMessage) read gibberish.
      this.runSentHooks(senderId, recipientId, filteredContent, filteredSubject, message.id);

      return {
        success: true,
        message: `Message sent to ${recipient.username}`,
        data: {
          messageId: message.id,
          delivered,
          isEncrypted,
          encryptionLevel: isEncrypted ? encryptionLevel : undefined,
          message: {
            id: message.id,
            senderId: message.senderId,
            senderUsername: sender.username,
            recipientId: message.recipientId,
            recipientUsername: recipient.username,
            subject: message.subject,
            content: finalContent,
            timestamp: message.timestamp,
            isRead: message.isRead,
            isEncrypted: message.isEncrypted,
            encryptionLevel: message.encryptionLevel,
            messageType: message.messageType as MessageType,
          },
        },
      };
    } catch (error: any) {
      this.logger.error({ err: error }, "Send private message error");
      return {
        success: false,
        message: "Failed to send message",
        error: error.message,
      };
    }
  }

  /**
   * Send a system message (automated, from the game)
   */
  async sendSystemMessage(
    recipientId: string,
    subject: string,
    content: string,
    messageType: MessageType = "system",
  ): Promise<MessageOperationResult> {
    try {
      // Use system user ID (or create a system account)
      const systemUserId = await getSystemUserId();

      const message = await prisma.message.create({
        data: {
          senderId: systemUserId,
          recipientId,
          subject,
          content,
          isRead: false,
          isEncrypted: false,
          messageType,
        },
      });

      // Deliver immediately
      await this.deliverMessageRealtime(message.id, recipientId);

      return {
        success: true,
        message: "System message sent",
        data: { messageId: message.id },
      };
    } catch (error: any) {
      this.logger.error({ err: error }, "Send system message error");
      return {
        success: false,
        message: "Failed to send system message",
        error: error.message,
      };
    }
  }

  /**
   * Send a message from an AI persona to a player
   *
   * PHASE 5: AI-driven messaging with rate limiting
   */
  async sendAIMessage(
    personaId: string,
    recipientId: string,
    subject: string,
    content: string,
  ): Promise<MessageOperationResult> {
    try {
      // Get or create AI system user for this persona
      const aiUserId = await this.getAIUserId(personaId);

      // ── Flood protection is PER RECIPIENT, PER SENDER ──
      //
      // This replaces a global "20 AI messages per day" cap that was the wrong
      // control in three ways:
      //   - It could not save AI cost: `content` arrives already generated, so
      //     the tokens were spent before the check ran.
      //   - Most of what it blocked was not AI output at all. Tutorial mail and
      //     the connection-challenge briefing are static string constants.
      //   - Being global, it let one persona send a single player 20 messages
      //     while stopping 20 players from receiving one each — backwards from
      //     what inbox protection means.
      // Discretionary persona chatter is already budgeted in the right place:
      // aiSchedulerService's per-persona AI_MAX_ACTIONS_PER_DAY, checked BEFORE
      // generation.
      const since = new Date(Date.now() - AI_MESSAGE_FLOOD_WINDOW_MS);
      const recentToRecipient = await prisma.message.count({
        where: { senderId: aiUserId, recipientId, timestamp: { gte: since } },
      });

      if (recentToRecipient >= AI_MESSAGE_FLOOD_LIMIT) {
        this.logger.debug(
          { personaId, recipientId, recentToRecipient },
          "AI message suppressed — per-recipient flood limit",
        );
        return {
          success: false,
          message: `This sender has already messaged you ${recentToRecipient} times in the last hour.`,
        };
      }

      const message = await prisma.message.create({
        data: {
          senderId: aiUserId,
          recipientId,
          subject,
          content,
          isRead: false,
          isEncrypted: false,
          messageType: "faction", // AI messages tagged as faction messages
        },
      });

      // Deliver immediately
      await this.deliverMessageRealtime(message.id, recipientId);

      return {
        success: true,
        message: "AI message sent",
        data: { messageId: message.id, recentToRecipient: recentToRecipient + 1 },
      };
    } catch (error: any) {
      this.logger.error({ err: error }, "Send AI message error");
      return {
        success: false,
        message: "Failed to send AI message",
        error: error.message,
      };
    }
  }

  /** Post-send hooks, for a message that reached its recipient. Never throws. */
  private runSentHooks(senderId: string, recipientId: string, plaintext: string, subject: string, messageId: string): void {
    for (const cb of this.messageSentCallbacks) {
      try {
        cb(senderId, recipientId, plaintext, subject, { messageId });
      } catch (err) {
        this.logger.warn({ err, messageId }, "Post-send message hook failed");
      }
    }
  }

  /**
   * SEED3: a forum NPC's direct message to a player — its answer to their
   * DM (ForumContentService.answerDirectMessage). Like sendAIMessage it skips
   * the player-side checks (mute, censorship, moderation): the sender is the
   * world, and its per-player rate is answerDirectMessage's to bound.
   */
  async sendNpcMessage(npcUserId: string, recipientId: string, subject: string, content: string): Promise<string> {
    const message = await prisma.message.create({
      data: { senderId: npcUserId, recipientId, subject, content, isRead: false, isEncrypted: false, messageType: "private" },
    });
    const delivered = await this.deliverMessageRealtime(message.id, recipientId);
    if (!delivered) this.queueMessage(recipientId, { messageId: message.id, timestamp: new Date() });
    return message.id;
  }

  /**
   * Broadcast message to multiple recipients
   */
  async broadcastMessage(
    senderId: string,
    recipientIds: string[],
    options: SendMessageOptions,
  ): Promise<MessageOperationResult> {
    try {
      const results = await Promise.all(
        recipientIds.map((recipientId) =>
          this.sendPrivateMessage(senderId, recipientId, options),
        ),
      );

      const successCount = results.filter((r) => r.success).length;

      return {
        success: true,
        message: `Broadcast sent to ${successCount}/${recipientIds.length} recipients`,
        data: {
          total: recipientIds.length,
          successful: successCount,
          failed: recipientIds.length - successCount,
        },
      };
    } catch (error: any) {
      this.logger.error({ err: error }, "Broadcast message error");
      return {
        success: false,
        message: "Failed to broadcast message",
        error: error.message,
      };
    }
  }

  // ==================== RECEIVE & READ MESSAGES ====================

  /**
   * Get inbox messages for a user
   */
  async getInbox(
    userId: string,
    filter: MessageFilter = {},
  ): Promise<MessageOperationResult> {
    try {
      const where: any = {
        recipientId: userId,
        subject: { not: { equals: "" } },
        isHidden: false,
      };

      if (filter.type) {
        where.messageType = filter.type;
      }

      if (filter.unreadOnly) {
        where.isRead = false;
      }

      if (filter.since) {
        where.timestamp = { gte: filter.since };
      }

      const messages = await prisma.message.findMany({
        where,
        include: {
          sender: {
            select: {
              id: true,
              username: true,
            },
          },
        },
        orderBy: { timestamp: "desc" },
        take: filter.limit || 50,
        skip: filter.offset || 0,
      });

      const unreadCount = await prisma.message.count({
        where: {
          recipientId: userId,
          isRead: false,
          isHidden: false,
        },
      });

      return {
        success: true,
        message: `Retrieved ${messages.length} messages`,
        data: {
          messages: messages.map((msg) => this.formatMessageData(msg)),
          total: messages.length,
          unreadCount,
        },
      };
    } catch (error: any) {
      this.logger.error({ err: error }, "Get inbox error");
      return {
        success: false,
        message: "Failed to retrieve inbox",
        error: error.message,
      };
    }
  }

  /**
   * Get sent messages for a user
   */
  async getSentMessages(
    userId: string,
    filter: MessageFilter = {},
  ): Promise<MessageOperationResult> {
    try {
      const where: any = {
        senderId: userId,
        subject: { not: { equals: "" } },
        isHidden: false,
      };

      if (filter.type) {
        where.messageType = filter.type;
      }

      if (filter.since) {
        where.timestamp = { gte: filter.since };
      }

      const messages = await prisma.message.findMany({
        where,
        include: {
          recipient: {
            select: {
              id: true,
              username: true,
            },
          },
        },
        orderBy: { timestamp: "desc" },
        take: filter.limit || 50,
        skip: filter.offset || 0,
      });

      return {
        success: true,
        message: `Retrieved ${messages.length} sent messages`,
        data: {
          messages: messages.map((msg) => this.formatMessageData(msg)),
          total: messages.length,
        },
      };
    } catch (error: any) {
      this.logger.error({ err: error }, "Get sent messages error");
      return {
        success: false,
        message: "Failed to retrieve sent messages",
        error: error.message,
      };
    }
  }

  /**
   * Get a specific message by ID
   */
  async getMessage(
    messageId: string,
    userId: string,
  ): Promise<MessageOperationResult> {
    try {
      const message = await prisma.message.findUnique({
        where: { id: messageId },
        include: {
          sender: {
            select: {
              id: true,
              username: true,
            },
          },
          recipient: {
            select: {
              id: true,
              username: true,
            },
          },
        },
      });

      if (!message) {
        return {
          success: false,
          message: "Message not found",
          error: "NOT_FOUND",
        };
      }

      // Check permission (sender or recipient)
      if (message.senderId !== userId && message.recipientId !== userId) {
        return {
          success: false,
          message: "Permission denied",
          error: "PERMISSION_DENIED",
        };
      }

      return {
        success: true,
        message: "Message retrieved",
        data: this.formatMessageData(message),
      };
    } catch (error: any) {
      this.logger.error({ err: error }, "Get message error");
      return {
        success: false,
        message: "Failed to retrieve message",
        error: error.message,
      };
    }
  }

  /**
   * Mark message as read
   */
  async markAsRead(
    messageId: string,
    userId: string,
  ): Promise<MessageOperationResult> {
    try {
      const message = await prisma.message.findUnique({
        where: { id: messageId },
      });

      if (!message) {
        return {
          success: false,
          message: "Message not found",
          error: "NOT_FOUND",
        };
      }

      // Only recipient can mark as read
      if (message.recipientId !== userId) {
        return {
          success: false,
          message: "Permission denied",
          error: "PERMISSION_DENIED",
        };
      }

      if (message.isRead) {
        return {
          success: true,
          message: "Message already read",
          data: { messageId },
        };
      }

      await prisma.message.update({
        where: { id: messageId },
        data: { isRead: true },
      });

      // Live read receipt to the SENDER.
      //
      // Restored 2026-10-07 as a real feature rather than the half-built
      // version that was deleted: that one emitted with no client listener, so
      // nothing ever updated and the sender only learned by reopening their
      // Sent folder. The listener now exists and patches the message in place.
      //
      // Guarded by the `isRead` early-return above, so re-reading a message
      // cannot emit twice.
      this.io?.to(`user:${message.senderId}`).emit("message:read_receipt", {
        messageId,
        readBy: userId,
        readAt: new Date().toISOString(),
      });

      await this.logMessageActivity(userId, "read", messageId);

      return {
        success: true,
        message: "Message marked as read",
        data: { messageId },
      };
    } catch (error: any) {
      this.logger.error({ err: error }, "Mark as read error");
      return {
        success: false,
        message: "Failed to mark message as read",
        error: error.message,
      };
    }
  }

  /**
   * Mark multiple messages as read
   */
  async markMultipleAsRead(
    messageIds: string[],
    userId: string,
  ): Promise<MessageOperationResult> {
    try {
      const updated = await prisma.message.updateMany({
        where: {
          id: { in: messageIds },
          recipientId: userId,
        },
        data: { isRead: true },
      });

      return {
        success: true,
        message: `Marked ${updated.count} messages as read`,
        data: { count: updated.count },
      };
    } catch (error: any) {
      this.logger.error({ err: error }, "Mark multiple as read error");
      return {
        success: false,
        message: "Failed to mark messages as read",
        error: error.message,
      };
    }
  }

  /**
   * Delete a message (soft delete, only removes from user's view)
   */
  async deleteMessage(
    messageId: string,
    userId: string,
  ): Promise<MessageOperationResult> {
    try {
      const message = await prisma.message.findUnique({
        where: { id: messageId },
      });

      if (!message) {
        return {
          success: false,
          message: "Message not found",
          error: "NOT_FOUND",
        };
      }

      // Only sender or recipient can delete
      if (message.senderId !== userId && message.recipientId !== userId) {
        return {
          success: false,
          message: "Permission denied",
          error: "PERMISSION_DENIED",
        };
      }

      // For now, hard delete (could implement soft delete later)
      await prisma.message.delete({
        where: { id: messageId },
      });

      await this.logMessageActivity(userId, "delete", messageId);

      return {
        success: true,
        message: "Message deleted",
        data: { messageId },
      };
    } catch (error: any) {
      this.logger.error({ err: error }, "Delete message error");
      return {
        success: false,
        message: "Failed to delete message",
        error: error.message,
      };
    }
  }

  // ==================== REAL-TIME DELIVERY ====================

  /**
   * Deliver message in real-time via Socket.IO
   */
  private async deliverMessageRealtime(
    messageId: string,
    recipientId: string,
  ): Promise<boolean> {
    try {
      const message = await prisma.message.findUnique({
        where: { id: messageId },
        include: {
          sender: {
            select: {
              id: true,
              username: true,
              factionMembers: { select: { factionId: true }, take: 1 },
            },
          },
        },
      });

      if (!message) return false;

      // Emit to recipient's room
      this.io.to(`user:${recipientId}`).emit("message:received", {
        id: message.id,
        messageId: message.id,
        senderId: message.senderId,
        senderUsername: message.sender.username,
        recipientId: message.recipientId,
        recipientUsername: null, // Recipient already knows their own username
        subject: message.subject,
        content: message.isEncrypted ? "[ENCRYPTED]" : message.content,
        timestamp: message.timestamp,
        isEncrypted: message.isEncrypted,
        messageType: message.messageType,
        isRead: message.isRead,
        from: message.sender.username,
        preview: message.isEncrypted
          ? "[ENCRYPTED]"
          : message.content.substring(0, 50),
        avatar: this.generateAvatarInfo(
          message.sender.username,
          "player",
          message.sender.factionMembers?.[0]?.factionId ?? undefined,
        ),
      });

      return true;
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.logger.debug?.({ err, context: "deliverMessageRealtime" }, `[deliverMessageRealtime] ${err.message}`);
      return false;
    }
  }


  /**
   * Queue message for later delivery
   */
  private queueMessage(
    recipientId: string,
    queuedMessage: QueuedMessage,
  ): void {
    const queue = this.deliveryQueue.get(recipientId) || [];
    queue.push(queuedMessage);
    this.deliveryQueue.set(recipientId, queue);
  }

  /**
   * Process delivery queue (runs periodically)
   */
  private startDeliveryProcessor(): void {
    this.deliveryProcessorInterval = setInterval(async () => {
      for (const [recipientId, queue] of this.deliveryQueue.entries()) {
        if (queue.length === 0) {
          // Clean up empty queue entries for offline users
          this.deliveryQueue.delete(recipientId);
          continue;
        }

        // Try to deliver all queued messages
        const delivered: string[] = [];
        for (const queuedMsg of queue) {
          const success = await this.deliverMessageRealtime(
            queuedMsg.messageId,
            recipientId,
          );
          if (success) {
            delivered.push(queuedMsg.messageId);
          }
        }

        // Remove delivered messages from queue; delete entry if fully delivered
        if (delivered.length > 0) {
          const remainingQueue = queue.filter(
            (msg) => !delivered.includes(msg.messageId),
          );
          if (remainingQueue.length === 0) {
            this.deliveryQueue.delete(recipientId);
          } else {
            this.deliveryQueue.set(recipientId, remainingQueue);
          }
        }
      }
    }, 5000); // Check every 5 seconds
  }

  /**
   * Deliver all queued messages when user connects
   */
  async deliverQueuedMessages(userId: string): Promise<void> {
    const queue = this.deliveryQueue.get(userId);
    if (!queue || queue.length === 0) return;

    for (const queuedMsg of queue) {
      await this.deliverMessageRealtime(queuedMsg.messageId, userId);
    }

    this.deliveryQueue.delete(userId);
  }

  // ==================== HELPERS ====================

  /**
   * Format message data for client
   */
  private formatMessageData(message: any): MessageData {
    return {
      id: message.id,
      senderId: message.senderId,
      senderUsername: message.sender?.username,
      recipientId: message.recipientId,
      recipientUsername: message.recipient?.username,
      subject: message.subject,
      content: message.content,
      timestamp: message.timestamp,
      isRead: message.isRead,
      isEncrypted: message.isEncrypted,
      encryptionLevel: message.encryptionLevel,
      messageType: message.messageType as MessageType,
    };
  }


  /**
   * Get or create AI user ID for a persona
   *
   * PHASE 5: Creates user accounts for AI personas to send messages
   */
  private async getAIUserId(personaId: string): Promise<string> {
    // Delegates to the shared resolver. This method used to create the account
    // itself with `homeIp: "127.0.0.1"` — and `User.homeIp` is @unique, so the
    // FIRST persona to need an account succeeded and every persona after it
    // failed on a constraint violation. See utils/aiUserIdentity.ts.
    return resolveAiPersonaUserId(personaId);
  }

  /**
   * Log message activity for audit trail
   */
  private async logMessageActivity(
    userId: string,
    action: string,
    messageId: string,
  ): Promise<void> {
    await safeExecute({
      fn: () => prisma.auditLog.create({
        data: {
          userId,
          action: `message_${action}`,
          resource: "message",
          resourceId: messageId,
          metadata: {
            messageId,
            action,
          },
        },
      }),
      context: "Log message activity",
      logger: this.logger,
      silent: true,
    })();
  }

  // ==================== STATS & NOTIFICATIONS ====================

  /**
   * Get unread message count for a user
   */
  async getUnreadCount(userId: string): Promise<number> {
    return (await safeExecute({
      fn: () => prisma.message.count({
        where: {
          recipientId: userId,
          isRead: false,
        },
      }),
      context: "Get unread count",
      logger: this.logger,
      fallback: 0,
    })()) ?? 0;
  }

  /**
   * Get message statistics for a user
   */
  async getMessageStats(userId: string): Promise<MessageOperationResult> {
    try {
      const [received, sent, unread] = await Promise.all([
        prisma.message.count({ where: { recipientId: userId } }),
        prisma.message.count({ where: { senderId: userId } }),
        prisma.message.count({ where: { recipientId: userId, isRead: false } }),
      ]);

      return {
        success: true,
        message: "Message stats retrieved",
        data: {
          received,
          sent,
          unread,
          total: received + sent,
        },
      };
    } catch (error: any) {
      this.logger.error({ err: error }, "Get message stats error");
      return {
        success: false,
        message: "Failed to retrieve message stats",
        error: error.message,
      };
    }
  }

  /**
   * Request decryption of a message (delegates to MessageEncryptionService)
   */
  async requestDecryption(
    messageId: string,
    userId: string,
  ): Promise<MessageOperationResult> {
    if (!this.encryptionService) {
      return {
        success: false,
        message: "Encryption service not available",
        error: "SERVICE_UNAVAILABLE",
      };
    }
    return this.encryptionService.decryptMessageById(messageId, userId);
  }

  // ==================== TOKEN-GATED AI PERSONA MESSAGING ====================

  /**
   * Send a token-gated message to an AI persona.
   * Consumes one communication token from the player's inventory.
   * The persona will respond asynchronously via AI.
   */
  async sendTokenMessage(
    senderId: string,
    personaName: string,
    subject: string,
    content: string,
  ): Promise<{ success: boolean; error?: string; messageId?: string }> {
    try {
      // 1. Look up the AI persona by name
      const persona = await prisma.aIPersona.findUnique({
        where: { name: personaName },
      });

      if (!persona) {
        return {
          success: false,
          error: `AI persona "${personaName}" not found.`,
        };
      }

      // 2. Check for a matching communication token (pre-flight)
      const token = await findPersonaToken(prisma, senderId, personaName);

      if (!token) {
        return {
          success: false,
          error:
            `You need a communication token to contact ${personaName}. ` +
            `These can be found on certain servers or earned through missions.`,
        };
      }

      // 3. Resolve the persona's User account (idempotent — safe outside txn)
      const aiUserId = await this.getAIUserId(persona.id);

      // 4. Resolve sender username for prompt building
      const sender = await prisma.user.findUnique({
        where: { id: senderId },
        select: { username: true },
      });

      if (!sender) {
        return { success: false, error: "Sender not found." };
      }

      // 5. Atomic transaction: consume token + create message + record PersonaMessage
      const { message: outboundMessage } = await prisma.$transaction(
        async (tx) => {
          // Re-verify the token inside the transaction (race-condition guard)
          const invItem = await tx.inventoryItem.findUnique({
            where: { id: token.inventoryItemId },
          });

          if (!invItem || invItem.quantity <= 0) {
            throw new Error(
              "Your communication token is no longer available. It may have been used already.",
            );
          }

          // Consume the token
          if (invItem.quantity === 1) {
            await tx.inventoryItem.delete({
              where: { id: token.inventoryItemId },
            });
          } else {
            await tx.inventoryItem.update({
              where: { id: token.inventoryItemId },
              data: {
                quantity: { decrement: 1 },
                lastUsedAt: new Date(),
              },
            });
          }

          // Create the outbound message (player → persona)
          const message = await tx.message.create({
            data: {
              senderId,
              recipientId: aiUserId,
              subject,
              content,
              isRead: false,
              isEncrypted: false,
              messageType: "private",
            },
          });

          // Record in PersonaMessage table
          await tx.personaMessage.create({
            data: {
              userId: senderId,
              personaId: persona.id,
              tokenItemId: token.inventoryItemId,
              direction: "outbound",
              subject,
              content,
              messageId: message.id,
            },
          });

          return { message };
        },
      );

      // 6. Deliver outbound message in real-time
      await this.deliverMessageRealtime(outboundMessage.id, aiUserId);

      // 6b. Record token_used event to StoryLedger
      try {
        const { getService } = await import("../di/container");
        const storyProgression = getService<
          import("./storyProgressionService").StoryProgressionService
        >(STORY_PROGRESSION_SERVICE);
        await storyProgression.recordEvent({
          type: "token_used",
          category: "communication",
          actorId: senderId,
          actorType: "player",
          summary: `Player used ${token.shopItemName} to contact ${persona.name}`,
          data: {
            tokenName: token.shopItemName,
            personaName: persona.name,
            personaId: persona.id,
          },
          impact: { discoveryWeight: 2 },
          weight: 5,
        });
      } catch (err) {
        // Non-critical — don't fail the message send
        this.logger.warn({ err }, "Failed to record token_used event");
      }

      // 7. Fire asynchronous AI response generation. GEN2: the player wrote
      // to this NPC and is waiting for the answer — ahead of ambient work.
      withAiPriority("interactive", () =>
        this.generatePersonaReply(
          senderId,
          sender.username,
          persona,
          subject,
          content,
          token,
        ),
      ).catch((err) => {
        this.logger.error(
          { err, personaId: persona.id, senderId },
          "Failed to generate AI persona reply",
        );
      });

      return { success: true, messageId: outboundMessage.id };
    } catch (error: any) {
      this.logger.error({ err: error }, "sendTokenMessage error");
      return { success: false, error: error.message };
    }
  }

  /**
   * Generate an AI persona reply and deliver it to the player.
   * Called asynchronously after a token-gated message is sent.
   */
  private async generatePersonaReply(
    playerId: string,
    playerUsername: string,
    persona: { id: string; name: string; systemPrompt: string },
    originalSubject: string,
    originalContent: string,
    token: PersonaTokenInfo,
  ): Promise<void> {
    // 1. Resolve AI service lazily (avoids circular DI)
    let aiService: AIService;
    try {
      const { getService } = await import("../di/container");
      aiService = getService<AIService>(AI_SERVICE);
    } catch {
      this.logger.warn("AIService not available — skipping persona reply");
      return;
    }

    // 2. Fetch recent conversation history from PersonaMessage
    const history = await prisma.personaMessage.findMany({
      where: {
        userId: playerId,
        personaId: persona.id,
      },
      orderBy: { createdAt: "desc" },
      take: 10,
    });

    // 3. Build prompt — sanitize the HISTORY as well as the current turn.
    //
    // S6c: this import used to sit one line BELOW the history loop, and the
    // loop mapped `pm.content` in raw. That made the current-turn wrapping
    // decorative: a payload sent as message N was wrapped on turn N, then read
    // back out of `personaMessage.content` and spliced in bare on turn N+1.
    // Send the payload, then say "hi".
    //
    // `playerUsername` is sanitized too — it is player-chosen text, and a name
    // can close a boundary tag exactly as well as a message body can.
    const { sanitizeForPrompt, sanitizeTranscript, stripPromptBoundaries } =
      await import("../utils/aiPromptSanitizer");

    const conversationLines = sanitizeTranscript(
      history.reverse().map((pm) => ({
        role: pm.direction === "outbound" ? playerUsername : persona.name,
        content: pm.content,
      })),
    );

    const safeUsername = stripPromptBoundaries(playerUsername, 64);
    const prompt =
      `A player named ${safeUsername} has used a ${token.shopItemName} to contact you.\n` +
      (conversationLines ? `Recent conversation:\n${conversationLines}\n\n` : "") +
      `Their latest message subject: ${sanitizeForPrompt(originalSubject, 200)}\n` +
      `Their latest message content:\n${sanitizeForPrompt(originalContent)}\n\n` +
      `Respond in character. Keep your reply concise (1-3 paragraphs).`;

    // 4. Generate response via AI (with fallback + retry)
    const { fallbackPersonaReply } = await import("../utils/aiFallbacks");
    const { safeExecute } = await import("../utils/safeExecute");

    const personaRecord = await prisma.aIPersona.findUnique({
      where: { id: persona.id },
      include: { faction: { select: { shortName: true } } },
    });
    const factionShortName = (personaRecord as any)?.faction?.shortName || null;
    const personaId = persona.id;
    const replySubjectForRetry = originalSubject.startsWith("Re: ")
      ? originalSubject
      : `Re: ${originalSubject}`;

    // Plain text response (not JSON) — use safeExecute with generateOrThrow directly
    const fallbackReply = fallbackPersonaReply(persona.name, factionShortName);
    let usedFallback = false;

    const replyContent = await safeExecute({
      fn: async () => {
        const result = await withAiKind("dialogue", () => aiService.generateOrThrow(prompt, persona.systemPrompt));
        return result.response;
      },
      context: "AI persona reply to player message",
      logger: this.logger,
      silent: true,
      fallback: fallbackReply,
      onError: () => { usedFallback = true; },
    })();

    // Queue retry if AI failed — when it recovers, send the real reply as a follow-up.
    // Capture IDs (not live references) so the callback is safe even if state changes.
    if (usedFallback) {
      const capturedPersonaId = personaId;
      const capturedPlayerId = playerId;
      const capturedSubject = replySubjectForRetry;
      // No `this` alias needed — the callback below is an arrow function, so
      // `this` is already lexically bound to this method's receiver.
      withAiKind("dialogue", () => aiService.queueForRetry(prompt, persona.systemPrompt, async (response) => {
        if (!response || response.trim().length === 0) return;
        // Guard against stale state — verify both player and persona still exist
        const [playerExists, personaExists] = await Promise.all([
          prisma.user.findUnique({ where: { id: capturedPlayerId }, select: { id: true } }),
          prisma.aIPersona.findUnique({ where: { id: capturedPersonaId }, select: { id: true } }),
        ]);
        if (playerExists && personaExists) {
          await this.sendAIMessage(capturedPersonaId, capturedPlayerId, capturedSubject, response).catch(() => {});
        }
      }));
    }

    // 5. Send the reply as an AI message (persona → player)
    const replySubject = originalSubject.startsWith("Re: ")
      ? originalSubject
      : `Re: ${originalSubject}`;

    const sendResult = await this.sendAIMessage(
      persona.id,
      playerId,
      replySubject,
      replyContent,
    );

    // 6. Record the inbound PersonaMessage
    if (sendResult.success && sendResult.data?.messageId) {
      await prisma.personaMessage.create({
        data: {
          userId: playerId,
          personaId: persona.id,
          tokenItemId: token.inventoryItemId,
          direction: "inbound",
          subject: replySubject,
          content: replyContent,
          messageId: sendResult.data.messageId,
        },
      });
    }
  }

  // ==================== MESSAGE REPORTS ====================

  /** Report a message for content violations. Only the recipient can report. */
  async reportMessage(
    reporterId: string,
    messageId: string,
    reason: string,
  ): Promise<{ success: boolean; message: string; report?: any }> {
    const msg = await prisma.message.findUnique({ where: { id: messageId } });
    if (!msg) {
      return { success: false, message: "Message not found" };
    }
    if (msg.recipientId !== reporterId) {
      return { success: false, message: "You can only report messages you received" };
    }
    const report = await prisma.messageReport.create({
      data: { reporterId, messageId, reason },
    });
    // `message:reported` DELETED 2026-10-07. No listener, and it was addressed
    // to the REPORTER — who already receives "Report submitted" from this
    // method's own return value.
    this.logger.info({ reporterId, messageId, reportId: report.id }, "Message reported");
    return { success: true, message: "Report submitted", report };
  }

  /**
   * S7: put a message in the admin review queue on behalf of moderation.
   *
   * Used when automated moderation could not finish for content that was
   * already delivered — the re-check was abandoned, or it judged the message
   * unsafe and hiding it failed. Filed as SYSTEM, so it appears in
   * `admin reports mail` beside player reports. Bypasses reportMessage's
   * recipient check, which exists to stop players reporting others' mail.
   */
  async fileModerationEscalation(
    messageId: string,
    reason: string,
    opts?: EscalationOpts,
  ): Promise<void> {
    const reporterId = await getSystemUserId();
    const report = await prisma.messageReport.create({
      data: {
        reporterId, messageId, reason: `[auto-moderation] ${reason}`,
        holdsContent: opts?.holdsContent === true, heldAfterPublish: opts?.heldAfterPublish === true,
      },
    });
    this.logger.warn({ messageId, reportId: report.id, reason }, "S7: message escalated to admin review");
  }

  /** Get message reports (admin/moderator). */
  async getMessageReports(
    status: string = "pending",
    page: number = 1,
    limit: number = 30,
  ): Promise<{ reports: any[]; total: number; hasMore: boolean }> {
    const skip = (page - 1) * limit;
    const [reports, total] = await Promise.all([
      prisma.messageReport.findMany({
        where: { status },
        include: {
          reporter: { select: { id: true, username: true } },
          message: { select: { id: true, senderId: true, recipientId: true, subject: true, content: true, timestamp: true } },
        },
        orderBy: { createdAt: "desc" },
        skip,
        take: limit,
      }),
      prisma.messageReport.count({ where: { status } }),
    ]);
    return { reports, total, hasMore: skip + reports.length < total };
  }

  /**
   * One report in full, for the admin deciding it: who sent what to whom, and
   * the message itself — decrypted with its stored key, and even if hidden.
   * The listing showed a 16-character subject and no content at all, so a
   * moderator could not read what they were judging (found 2026-12-23).
   */
  async getMessageReportDetail(reportId: string): Promise<
    | { ok: false; reason: string }
    | {
        ok: true;
        report: { id: string; status: string; reason: string; holdsContent: boolean; createdAt: Date; reporter: string };
        message: { from: string; to: string; subject: string; content: string; sentAt: Date; isHidden: boolean; encrypted: boolean };
      }
  > {
    const found = await resolveIdOrPrefix(
      reportId,
      (id) => prisma.messageReport.findUnique({ where: { id } }),
      (prefix) => prisma.messageReport.findMany({ where: { id: { startsWith: prefix } }, take: 2 }),
    );
    if (!found.ok) {
      return { ok: false, reason: found.reason === "ambiguous" ? "Ambiguous report id — use more characters" : "Report not found" };
    }
    const report = await prisma.messageReport.findUniqueOrThrow({
      where: { id: found.row.id },
      include: {
        reporter: { select: { username: true } },
        message: { include: { sender: { select: { username: true } }, recipient: { select: { username: true } } } },
      },
    });
    const m = report.message;
    let content = m.content;
    if (m.isEncrypted) {
      content = m.encryptionKey
        ? await decryptContent(m.content, m.encryptionKey).catch(() => "[could not decrypt with the stored key]")
        : "[encrypted, and no key is stored]";
    }
    return {
      ok: true,
      report: {
        id: report.id,
        status: report.status,
        reason: report.reason,
        holdsContent: report.holdsContent,
        createdAt: report.createdAt,
        reporter: report.reporter.username,
      },
      message: {
        from: m.sender.username,
        to: m.recipient.username,
        subject: m.subject,
        content,
        sentAt: m.timestamp,
        isHidden: m.isHidden,
        encrypted: m.isEncrypted,
      },
    };
  }

  /** Resolve a message report. action="action" hides the message. */
  async resolveMessageReport(
    adminId: string,
    reportId: string,
    action: "dismiss" | "action",
  ): Promise<{ success: boolean; message: string; report?: any }> {
    // `admin reports` prints 8 chars of the id; accept what it shows.
    const found = await resolveIdOrPrefix(
      reportId,
      (id) => prisma.messageReport.findUnique({ where: { id } }),
      (prefix) => prisma.messageReport.findMany({ where: { id: { startsWith: prefix } }, take: 2 }),
    );
    if (!found.ok) {
      return { success: false, message: found.reason === "ambiguous" ? "Ambiguous report id — use more characters" : "Report not found" };
    }
    const report = found.row;
    if (action === "action" && report.messageId) {
      await prisma.message.update({
        where: { id: report.messageId },
        data: { isHidden: true },
      });
    }
    // Dismissing a HOLD clears the message: release it. Only a report that
    // holds content may un-hide anything — dismissing an ordinary player
    // report must not — and only ONCE: the claim is conditional on `pending`,
    // so two admins dismissing together cannot deliver it twice.
    const resolution = {
      status: action === "action" ? "actioned" : "dismissed",
      resolvedAt: new Date(),
      resolvedBy: adminId,
    };
    const releasing = action === "dismiss" && report.holdsContent;
    if (releasing) {
      const claimed = await prisma.messageReport.updateMany({ where: { id: report.id, status: "pending" }, data: resolution });
      if (claimed.count === 0) return { success: false, message: "This hold was already resolved" };
    }
    const released = releasing ? await this.releaseHeldMessage(report.messageId, !report.heldAfterPublish) : false;
    const updated = releasing
      ? await prisma.messageReport.findUniqueOrThrow({ where: { id: report.id } })
      : await prisma.messageReport.update({ where: { id: report.id }, data: resolution });
    this.logger.info({ adminId, reportId, action, released }, "Message report resolved");
    const outcome =
      action === "action" ? "actioned — message hidden" : released ? "dismissed — held message released" : "dismissed";
    return { success: true, message: `Report ${outcome}`, report: updated };
  }

  /**
   * Deliver a message moderation HELD, now that an admin has cleared it: the
   * same delivery a normal send gets (realtime or queued, the new-mail notice
   * for mail, mission credit). Refuses a message an admin has actioned under
   * another report — a dismissal must not undo a removal.
   */
  private async releaseHeldMessage(messageId: string, deliver: boolean): Promise<boolean> {
    const message = await prisma.message.findUnique({
      where: { id: messageId },
      include: { sender: { select: { username: true } } },
    });
    if (!message || !message.isHidden) return false;
    const actioned = await prisma.messageReport.count({ where: { messageId, status: "actioned" } });
    if (actioned > 0) return false;

    const unhidden = await prisma.message.updateMany({ where: { id: messageId, isHidden: true }, data: { isHidden: false } });
    if (unhidden.count !== 1) return false;
    // Held only after it was delivered: the recipient has it and its hooks
    // ran. Un-hiding is the whole release — delivering again mailed it twice.
    if (!deliver) {
      this.logger.info({ messageId }, "Held message released by admin review (was delivered before the hold)");
      return true;
    }
    const delivered = await this.deliverMessageRealtime(message.id, message.recipientId);
    if (!delivered) this.queueMessage(message.recipientId, { messageId: message.id, timestamp: new Date() });
    if (message.subject !== "") {
      this.io.to(`user:${message.recipientId}`).emit("message:new_mail", {
        id: message.id,
        senderId: message.senderId,
        senderUsername: message.sender.username,
        subject: message.subject,
        timestamp: message.timestamp,
        isEncrypted: message.isEncrypted,
        messageType: message.messageType as MessageType,
        avatar: this.generateAvatarInfo(message.sender.username, "player"),
      });
    }
    if (this.missionIntegration) {
      await this.missionIntegration.onMessageSent(message.senderId, message.recipientId, message.id);
    }
    // SEED3: the post-send hooks too — a held DM to the Architect or a forum
    // NPC, once released, was delivered and never answered. Plaintext, as on
    // the send path.
    const plaintext = !message.isEncrypted
      ? message.content
      : message.encryptionKey
        ? await decryptContent(message.content, message.encryptionKey).catch(() => null)
        : null;
    if (plaintext !== null) this.runSentHooks(message.senderId, message.recipientId, plaintext, message.subject, message.id);
    else this.logger.warn({ messageId }, "Released message could not be decrypted — post-send hooks not run");
    this.logger.info({ messageId }, "Held message released by admin review");
    return true;
  }

  public stop(): void {
    if (this.deliveryProcessorInterval !== null) {
      clearInterval(this.deliveryProcessorInterval);
      this.deliveryProcessorInterval = null;
    }
  }
}

// ==================== SUPPORT TYPES ====================

interface QueuedMessage {
  messageId: string;
  timestamp: Date;
}

export default MessageService;
