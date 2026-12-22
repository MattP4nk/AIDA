import { writable, derived, get } from "svelte/store";
import type { Writable, Readable } from "svelte/store";
import { apiClient, type AuthResponse, AuthError } from "../services/api";
import {
  socketService,
  socketConnected,
  socketError,
  playerState,
} from "../services/socket";
import type {
  User,
  GameServerInfo,
  FileSystemNode,
} from "../../../shared/types";

// Local type – the server endpoint returns an untyped bag; we only rely on
// `discoveryLevel` today, so keep this open with an index signature.
export interface PlayerProgress {
  discoveryLevel?: number;
  [key: string]: any;
}

// Alias so the rest of the file can keep using the short name "GameServer"
type GameServer = GameServerInfo;

// ==================== OUTPUT & TERMINAL ====================

export interface OutputLine {
  text: string;
  id: number;
  timestamp: Date;
  type?: "info" | "error" | "warning" | "success" | "system";
}

let outputIdCounter = 0;
const MAX_OUTPUT_LINES = 1000;

export const outputLines = writable<OutputLine[]>([]);
export const commandHistory = writable<string[]>([]);
export const historyIndex = writable<number>(-1);

// ==================== USER & AUTHENTICATION ====================

export const currentUser = writable<User | null>(null);
export const isAuthenticated = writable<boolean>(false);
export const authLoading = writable<boolean>(false);
export const authError = writable<string | null>(null);

// ==================== GAME STATE ====================

export const networkAccess = writable<boolean>(false);
export const currentServer = writable<GameServer | null>(null);
export const currentDirectory = writable<FileSystemNode | null>(null);
export const playerProgress = writable<PlayerProgress | null>(null);
export const discoveryLevel = writable<number>(0);

// ==================== SERVERS & FILE SYSTEM ====================

export const knownServers = writable<GameServer[]>([]);
export const connectedServers = writable<string[]>([]);

// ==================== REAL-TIME DATA ====================

export const onlinePlayerCount = writable<number>(0);
export const recentActivity = writable<any[]>([]);
export const unreadMessages = writable<number>(0);
export const securityAlerts = writable<any[]>([]);

// ==================== CONNECTION STATUS ====================

export const connectionStatus = derived(
  [socketConnected, authLoading],
  ([$socketConnected, $authLoading]) => {
    if ($authLoading) return "connecting";
    if ($socketConnected) return "connected";
    return "disconnected";
  },
);

// ==================== TERMINAL PROMPT ====================

export const terminalPrompt: Readable<string> = derived(
  [currentUser, currentDirectory, currentServer],
  ([$currentUser, $currentDirectory, $currentServer]) => {
    const username = $currentUser?.username || "guest";
    const serverName = $currentServer?.name || "unknown";
    const dirName = $currentDirectory?.name || "~";
    return `${username}@${serverName}:${dirName}$ `;
  },
);

// ==================== OUTPUT HELPERS ====================

export function addOutput(
  text: string,
  type: OutputLine["type"] = "info",
): void {
  outputLines.update((lines) => {
    const updated = [
      ...lines,
      {
        text,
        id: ++outputIdCounter,
        timestamp: new Date(),
        type,
      },
    ];
    // Cap buffer to prevent unbounded memory growth
    if (updated.length > MAX_OUTPUT_LINES) {
      return updated.slice(-MAX_OUTPUT_LINES);
    }
    return updated;
  });
}

export function addSystemOutput(text: string): void {
  addOutput(`[SYSTEM] ${text}`, "system");
}

export function addErrorOutput(text: string): void {
  addOutput(`[ERROR] ${text}`, "error");
}

export function addSuccessOutput(text: string): void {
  addOutput(`[SUCCESS] ${text}`, "success");
}

export function clearOutput(): void {
  outputLines.set([]);
}

// ==================== COMMAND HISTORY ====================

export function addToHistory(command: string): void {
  if (command.trim()) {
    commandHistory.update((history) => {
      const newHistory = [...history, command];
      return newHistory.slice(-100); // Keep last 100 commands
    });
    historyIndex.set(-1);
  }
}

export function navigateHistory(direction: "up" | "down"): string | null {
  const history = get(commandHistory);
  const currentIndex = get(historyIndex);

  if (direction === "up") {
    const newIndex =
      currentIndex < history.length - 1 ? currentIndex + 1 : currentIndex;
    historyIndex.set(newIndex);
    return history[history.length - 1 - newIndex] || null;
  } else {
    const newIndex = currentIndex > -1 ? currentIndex - 1 : -1;
    historyIndex.set(newIndex);
    return newIndex === -1
      ? ""
      : history[history.length - 1 - newIndex] || null;
  }
}

// ==================== AUTHENTICATION ACTIONS ====================

export async function registerUser(
  username: string,
  email: string,
  password: string,
): Promise<boolean> {
  authLoading.set(true);
  authError.set(null);

  try {
    const response = await apiClient.register({ username, password, email });

    if (response.success && response.user) {
      currentUser.set(response.user);
      isAuthenticated.set(true);
      networkAccess.set(true);

      addSystemOutput(">>> NEURAL INTERFACE AUTHENTICATION <<<");
      addSystemOutput("Biometric scan initiated...");
      addSystemOutput("Retinal pattern analysis... VERIFIED");
      addSystemOutput("Neural signature mapping... AUTHENTICATED");
      addSystemOutput("Establishing encrypted connection...");
      addSystemOutput("");
      addSystemOutput(">>> NETWORK ACCESS GRANTED <<<");
      addSystemOutput(`Welcome to the AIDA Network, ${username}`);
      addSystemOutput("Neural interface synchronized | Secure channels active");
      addSystemOutput("Type 'help' for available commands");

      // Initialize socket connection
      socketService.connect();

      // Load initial game data
      await loadInitialGameData();

      return true;
    } else {
      throw new Error(response.message || "Registration failed");
    }
  } catch (error) {
    const errorMessage =
      error instanceof AuthError
        ? error.message
        : "Registration failed. Please try again.";

    authError.set(errorMessage);
    addErrorOutput(errorMessage);
    return false;
  } finally {
    authLoading.set(false);
  }
}

export async function loginUser(
  username: string,
  password: string,
): Promise<boolean> {
  authLoading.set(true);
  authError.set(null);

  try {
    const response = await apiClient.login({ username, password });

    if (response.success && response.user) {
      currentUser.set(response.user);
      isAuthenticated.set(true);
      networkAccess.set(true);

      addSystemOutput(">>> NEURAL INTERFACE AUTHENTICATION <<<");
      addSystemOutput("Identity verification... COMPLETE");
      addSystemOutput("Establishing secure connection...");
      addSystemOutput("");
      addSystemOutput(">>> WELCOME BACK <<<");
      addSystemOutput(`Neural interface synchronized for ${username}`);
      addSystemOutput("Type 'help' for available commands");

      // Initialize socket connection
      socketService.connect();

      // Load initial game data
      await loadInitialGameData();

      return true;
    } else {
      throw new Error(response.message || "Login failed");
    }
  } catch (error) {
    const errorMessage =
      error instanceof AuthError
        ? error.message
        : "Login failed. Please check your credentials.";

    authError.set(errorMessage);
    addErrorOutput(errorMessage);
    return false;
  } finally {
    authLoading.set(false);
  }
}

export async function logoutUser(): Promise<void> {
  try {
    await apiClient.logout();
    socketService.disconnect();

    // Clear all state
    currentUser.set(null);
    isAuthenticated.set(false);
    networkAccess.set(false);
    currentServer.set(null);
    currentDirectory.set(null);
    playerProgress.set(null);
    knownServers.set([]);
    connectedServers.set([]);

    addSystemOutput(">>> DISCONNECTED <<<");
    addSystemOutput("Neural interface terminated");
    addSystemOutput("All secure channels closed");
  } catch (error) {
    console.error("Logout error:", error);
  }
}

export async function verifyAuthentication(): Promise<boolean> {
  authLoading.set(true);

  try {
    // Always call the server — httpOnly cookie is sent automatically
    // via credentials:'include', even when in-memory token is gone after reload.
    const response = await apiClient.verifyToken();

    if (response.success && response.user) {
      currentUser.set(response.user);
      isAuthenticated.set(true);
      networkAccess.set(true);

      // Reconnect socket if needed
      if (!socketService.isConnected()) {
        socketService.connect();
      }

      // Load initial game data
      await loadInitialGameData();

      return true;
    } else {
      await logoutUser();
      return false;
    }
  } catch (error) {
    await logoutUser();
    return false;
  } finally {
    authLoading.set(false);
  }
}

// ==================== GAME DATA LOADING ====================

/**
 * Mirror the pushed state into the legacy stores.
 *
 * `playerState` (services/socket.ts), fed by `state:update` and `state:delta`,
 * is the source of truth. This used to fetch the same data over REST from
 * routes that are not mounted.
 */
async function loadInitialGameData(): Promise<void> {
  const state = get(playerState);
  if (!state) {
    // Not an error: `state:update` arrives just after authentication, and the
    // subscription below picks it up whenever it lands. Failing loudly here
    // would fire on every normal login.
    return;
  }
  mirrorPlayerState(state);
}

/**
 * Keep the legacy progress stores in step with the pushed state.
 *
 * Do NOT add `currentServer` here. `applyStateDelta` copies only along the
 * delta's path, so `state.currentServer` stays frozen at whatever the last
 * full `state:update` captured — mirroring it meant every credit, XP or
 * inventory delta reverted the player to the server they were on at login.
 * It can be mirrored once the server sends a real `currentServer` delta.
 *
 * New code should prefer `playerState` and its derived stores.
 */
function mirrorPlayerState(state: any): void {
  if (state?.player) {
    playerProgress.set(state.player as PlayerProgress);
    discoveryLevel.set(state.player.discoveryLevel ?? 0);
  }
}

// One subscription for the life of the module: every `state:update` and every
// applied `state:delta` flows through here.
playerState.subscribe((state) => {
  if (state) mirrorPlayerState(state);
});

// ==================== SERVER ACTIONS ====================
//
// `connectToServer` / `connectToServerInternal` / `disconnectFromServer` were
// removed: they called `/api/servers/:id/connect` and `/api/servers/:id/
// disconnect`, neither of which is mounted, and nothing called them. Connecting
// to a server is `connect <ip>` through the command path.

// FILE SYSTEM ACTIONS — deleted 2026-12-22. `loadServerFileSystem` had zero
// callers and fetched `/api/files`, which is not a route; every helper below it
// read the cache only it filled, so all of them returned empty. The terminal
// prompt still reads `currentDirectory` (always null, so it shows "~").

// MESSAGING / HACKING ACTIONS — deleted 2026-12-22. `sendMessage` and
// `attemptHack` had zero callers. `sendMessage` POSTed the message AND emitted
// `message:send`, so had anything called it every message would have been
// delivered twice; `attemptHack` POSTed to `/hack/attempt`, which is not a
// route. Mail and chat send with the `mail`/`msg` commands; hacks are commands.

// ==================== INITIALIZATION ====================

export async function initializeGameState(): Promise<void> {
  // Clear any existing socket errors
  socketError.set(null);

  // Request notification permission
  socketService.requestNotificationPermission();

  // Always attempt session restore — httpOnly cookie is sent automatically
  // via credentials:'include', even after page reload when in-memory token is gone.
  const restored = await verifyAuthentication();
  if (!restored) {
    addSystemOutput(">>> AIDA NEURAL INTERFACE <<<");
    addSystemOutput("Connection established to neural network");
    addSystemOutput("Authentication required for network access");
    addSystemOutput("");
    addSystemOutput(
      "Type 'register <username> <email> <password>' to create account",
    );
    addSystemOutput("Type 'login <username> <password>' to authenticate");
    addSystemOutput("Type 'help' for available commands");
  }
}

// ==================== ERROR HANDLING ====================

// Listen to socket errors and display them
socketError.subscribe((error) => {
  if (error) {
    addErrorOutput(`Connection error: ${error}`);
  }
});

// ==================== TEMPORARY ALIASES FOR OLD EXPORTS ====================

// These are temporary aliases to fix build errors while we migrate commands
export const user = currentUser;
export const setUser = loginUser; // This will need to be updated in commands
export const servers = knownServers;
export const getKnownServers = () => get(knownServers);
export const findServerByIP = (ip: string) =>
  get(knownServers).find((s) => s.ipAddress === ip);

// Compatibility exports for old commands
// getCurrentDirectoryAdapter is imported from adapters/fileSystemAdapter.ts

// ==================== EXPORTS ====================

export { socketConnected, socketError, socketService };
