// WebSocket Event Types
//
// The event maps themselves are in `socketEvents.ts`. SocketEventData,
// StateUpdateEvent, CommandExecuteEvent, BroadcastMessage and BroadcastTarget
// lived here with zero users and were deleted 2026-12-22 — they described a
// protocol that was never built.

export interface StateDelta {
  path: string;
  value: unknown;
  operation: "set" | "push" | "remove" | "update";
}
