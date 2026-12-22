import { writable, derived, get } from "svelte/store";
import { socketService, liveMessages } from "./socket";
import { sound } from "./sound";
import type { NotificationCategory, NotificationPriority } from "../../../shared/types/notification";

// ==================== TYPES ====================

// The category and priority vocabularies are SHARED with the server
// (shared/types/notification.ts). This field was `type`, holding a client-only
// source list that collapsed every server category to "system" or "game";
// renamed so it no longer collides with the server's `type` (a free-form kind
// such as "levelup"), which arrives in `data`.
export interface Notification {
  id: string;
  category: NotificationCategory;
  title: string;
  message: string;
  timestamp: Date;
  read: boolean;
  // R13: the client used "urgent", which the server never sends — so every
  // server-emitted CRITICAL notification failed each priority comparison and
  // rendered as an ordinary one. Now the shared type, so it cannot drift.
  priority: NotificationPriority;
  data?: any;
  action?: {
    label: string;
    handler?: () => void; // client-side action
    command?: string; // command to fill in terminal input (server-sent)
  };
}

export interface UnreadCounts {
  chat: number;
  mail: number;
  forum: number;
  total: number;
}

// ==================== STORES ====================

export const notifications = writable<Notification[]>([]);
export const unreadCounts = writable<UnreadCounts>({
  chat: 0,
  mail: 0,
  forum: 0,
  total: 0,
});

// Derived store for unread notifications
export const unreadNotifications = derived(
  notifications,
  ($notifications) => $notifications.filter((n) => !n.read)
);

// ==================== NOTIFICATION SERVICE ====================

class NotificationService {
  private maxNotifications = 50;

  constructor() {
    this.setupMessageListener();
  }

  // ==================== INITIALIZATION ====================

  private setupMessageListener(): void {
    // Subscribe to live messages from socket service
    liveMessages.subscribe((messages) => {
      if (messages.length > 0) {
        const latestMessage = messages[0];
        this.handleIncomingMessage(latestMessage);
      }
    });
  }

  // ==================== MESSAGE HANDLERS ====================

  private handleIncomingMessage(message: any): void {
    const isChat = message.messageType === "chat" || message.isChat;

    this.add({
      category: isChat ? "chat" : "mail",
      title: isChat ? "New Chat Message" : "New Mail",
      message: `From ${message.senderUsername || message.from}: ${message.subject || message.preview || "New message"}`,
      priority: "normal",
      data: message,
    });

    // Update unread counts
    this.updateUnreadCounts();
  }

  // ==================== PUBLIC API ====================

  /**
   * `opts` exists for notification REPLAY (server persistence, 2026-09-24).
   *
   * Without it, replay was actively worse than the dead feature it replaced:
   * `timestamp` was unconditionally stamped `new Date()`, so a three-hour-old
   * security alert displayed as if it had just fired, and every replayed
   * notification played its own sound — reconnecting with a backlog meant up
   * to 50 overlapping alert tones.
   */
  public add(
    notification: Omit<Notification, "id" | "timestamp" | "read">,
    opts?: { timestamp?: Date; silent?: boolean; id?: string },
  ): void {
    const newNotification: Notification = {
      ...notification,
      id: opts?.id ?? this.generateId(),
      timestamp: opts?.timestamp ?? new Date(),
      read: false,
    };

    notifications.update((current) => {
      // Replay can race a live emit of the same row; the server id makes
      // that detectable, so dedupe on it rather than showing both.
      if (current.some((n) => n.id === newNotification.id)) return current;
      const updated = [newNotification, ...current];
      // Keep only last N notifications
      return updated.slice(0, this.maxNotifications);
    });

    // Play sound via sound service based on priority
    if (!opts?.silent) {
      if (notification.priority === "critical") {
        sound.alert();
      } else if (notification.priority === "high") {
        sound.notification();
      }
    }

    // Update counts
    this.updateUnreadCounts();
  }

  public markAsRead(notificationId: string): void {
    notifications.update((current) =>
      current.map((n) => (n.id === notificationId ? { ...n, read: true } : n))
    );
    this.updateUnreadCounts();
  }

  public markAllAsRead(category?: NotificationCategory): void {
    notifications.update((current) =>
      current.map((n) =>
        !category || n.category === category ? { ...n, read: true } : n
      )
    );
    this.updateUnreadCounts();
  }

  public remove(notificationId: string): void {
    notifications.update((current) =>
      current.filter((n) => n.id !== notificationId)
    );
    this.updateUnreadCounts();
  }

  public clearAll(category?: NotificationCategory): void {
    if (category) {
      notifications.update((current) =>
        current.filter((n) => n.category !== category)
      );
    } else {
      notifications.set([]);
    }
    this.updateUnreadCounts();
  }

  // ==================== UNREAD COUNTS ====================

  private updateUnreadCounts(): void {
    const current = get(notifications);
    const counts: UnreadCounts = {
      chat: current.filter((n) => !n.read && n.category === "chat").length,
      mail: current.filter((n) => !n.read && n.category === "mail").length,
      forum: current.filter((n) => !n.read && n.category === "forum").length,
      total: current.filter((n) => !n.read).length,
    };
    unreadCounts.set(counts);
  }

  // notifyMessage / notifyChat / notifyMail / notifyForum / notifySystem /
  // notifyGame, `notificationsByType`, `unreadCounts.messages` and the desktop
  // permission pair DELETED 2026-12-22 — zero callers or readers each. The
  // "message" type they produced was produced by nothing else.

  // ==================== UTILITIES ====================

  private generateId(): string {
    return `notif_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  }

  // Desktop notifications and legacy playSound removed —
  // in-terminal toasts (TerminalToast.svelte) and sound service handle all notifications

}

// ==================== SINGLETON EXPORT ====================

export const notificationService = new NotificationService();

// ==================== HELPER FUNCTIONS ====================

/** One icon per category, for the panel AND the toast (which kept its own copy). */
export function getNotificationIcon(category: NotificationCategory): string {
  switch (category) {
    case "chat":
      return "💬";
    case "mail":
      return "📧";
    case "forum":
      return "📋";
    case "social":
      return "👥";
    case "security":
      return "⚠";
    case "mission":
      return "🎯";
    case "faction":
      return "⚑";
    case "system":
      return "⚙";
    case "game":
      return "🎮";
  }
}

export function getNotificationColor(priority: NotificationPriority): string {
  switch (priority) {
    case "critical":
      return "#ff0000";
    case "high":
      return "#ff6600";
    case "normal":
      return "#00bcd4";
    case "low":
      return "#008800";
    default:
      return "#00bcd4";
  }
}

export function formatNotificationTime(timestamp: Date): string {
  const now = new Date();
  const diff = now.getTime() - timestamp.getTime();
  const minutes = Math.floor(diff / 60000);
  const hours = Math.floor(diff / 3600000);
  const days = Math.floor(diff / 86400000);

  if (minutes < 1) return "Just now";
  if (minutes < 60) return `${minutes}m ago`;
  if (hours < 24) return `${hours}h ago`;
  if (days < 7) return `${days}d ago`;
  return timestamp.toLocaleDateString();
}
