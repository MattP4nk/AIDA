/**
 * The ONE notification vocabulary, shared by the server that persists and
 * sends notifications (utils/notify.ts, the replay in sockets/handlers.ts) and
 * the client that files and renders them (client/src/services/notifications.ts).
 *
 * Until 2026-12-22 there were three, which agreed on almost nothing:
 *   - shared `NotificationType` (info|success|warning|error|hack_alert|…), a
 *     SEVERITY list. Its only user was `GameState.notifications`, which the
 *     server filled from GameEvent rows through `as unknown as` and the client
 *     never read. Deleted with it.
 *   - the server's persisted `category` (security|game|social|mission|faction|
 *     system), free-form strings, typed by nobody;
 *   - the client's own `type` (message|chat|mail|forum|system|game), a SOURCE
 *     list, which collapsed every server category to "system" (security) or
 *     "game" (everything else) — a contact request filed under "game".
 * Category is the axis both sides actually used, so it is the one kept.
 * Severity is `priority`.
 *
 * Not to be confused with a notification's `type` on the server and the wire:
 * that is a free-form KIND ("levelup", "security_alert", "reward") and stays a
 * string. The client used to call its category `type` too.
 */

export const NOTIFICATION_PRIORITIES = ["low", "normal", "high", "critical"] as const;
export type NotificationPriority = (typeof NOTIFICATION_PRIORITIES)[number];

export const NOTIFICATION_CATEGORIES = [
  // Raised by the client from message events (never persisted as notifications).
  "chat",
  "mail",
  "forum",
  // Persisted by the server (notifyUser) and raised by the client alike.
  "social",
  "security",
  "mission",
  "faction",
  "game",
  "system",
] as const;
export type NotificationCategory = (typeof NOTIFICATION_CATEGORIES)[number];

/**
 * A persisted row's category, narrowed. The column is a free string with a
 * database default of "general", which is not in the vocabulary; anything
 * unrecognised files as "game" rather than vanishing from every tab.
 */
export function toNotificationCategory(value: unknown): NotificationCategory {
  return (NOTIFICATION_CATEGORIES as readonly unknown[]).includes(value)
    ? (value as NotificationCategory)
    : "game";
}

/** A persisted row's priority, narrowed. The schema once documented "urgent". */
export function toNotificationPriority(value: unknown): NotificationPriority {
  return (NOTIFICATION_PRIORITIES as readonly unknown[]).includes(value)
    ? (value as NotificationPriority)
    : "normal";
}
