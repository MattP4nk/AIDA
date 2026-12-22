/**
 * The typed Socket.IO server and socket. Every file that holds `io` or a
 * socket takes these, never the bare `socket.io` classes: those accept any
 * event name with any payload, which is how 50 event names came to be orphaned
 * and how a listener spent its life reading a field the payload never had.
 * The maps are in `shared/types/socketEvents.ts`.
 */
import type { Server, Socket } from "socket.io";
import type {
  ClientToServerEvents,
  InterServerEvents,
  ServerToClientEvents,
} from "../../../shared/types/socketEvents";
import type { verifySocketToken } from "../middleware/auth";

/** What a socket carries once `io.use` has authenticated it. */
export interface SocketData {
  user?: NonNullable<Awaited<ReturnType<typeof verifySocketToken>>>;
}

export type GameIO = Server<ClientToServerEvents, ServerToClientEvents, InterServerEvents, SocketData>;
export type GameSocket = Socket<ClientToServerEvents, ServerToClientEvents, InterServerEvents, SocketData>;
