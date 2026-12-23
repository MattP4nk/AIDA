import { Logger } from "pino";
import { prisma } from "../database/client";
import { injectable, inject } from "tsyringe";
import { LOGGER } from "../di/tokens";
import { safeExecute } from "../utils/safeExecute";
import { creditIntel, walletDefence, whoisEvidenceBonus, type CreditIntel } from "../utils/whoisIntel";

/**
 * Online player information
 */
export interface OnlinePlayer {
  userId: string;
  username: string;
  level: number;
  reputation: number;
  currentServerId?: string | undefined;
  currentServerName?: string | undefined;
  connectedAt: Date;
  lastActivity: Date;
  socketId: string;
}

/**
 * Player details for whois command
 */
export interface PlayerDetails extends OnlinePlayer {
  email?: string;
  joinedAt: Date;
  totalHacks: number;
  successfulHacks: number;
  credits: number;
  skills: {
    hacking: number;
    stealth: number;
    networking: number;
    cryptography: number;
    socialEng: number;
    forensics: number;
  };
  reputation: number;
  achievements: string[];
  isNPC: boolean;
}

/**
 * Server occupancy info
 */
export interface ServerOccupancy {
  serverId: string;
  serverName: string;
  players: OnlinePlayer[];
  playerCount: number;
  maxConnections: number;
  isPublic: boolean;
}

/**
 * PlayerPresenceService - Track and broadcast online player status
 *
 * Features:
 * - Real-time online player tracking
 * - Server occupancy monitoring
 * - Player discovery and search
 * - Activity tracking
 * - Presence broadcasting via Socket.IO
 */
@injectable()
export class PlayerPresenceService {
    private presenceTimer: NodeJS.Timeout | null = null;
  private onlinePlayers: Map<string, OnlinePlayer>;
  private playersByServer: Map<string, Set<string>>;
  private activityTimeouts: Map<string, NodeJS.Timeout>;
  private readonly ACTIVITY_TIMEOUT = 5 * 60 * 1000; // 5 minutes

  /**
   * No `io`. This service no longer emits anything: its two global broadcasts
   * duplicated `user:status_change` and its two per-server ones duplicated the
   * room emit in gameStateManager. What it does is TRACK — `playersByServer`
   * is what `who` reads — and that tracking is now actually reached from the
   * live connect path.
   */
  constructor(@inject(LOGGER) private logger: Logger) {
    this.onlinePlayers = new Map();
    this.playersByServer = new Map();
    this.activityTimeouts = new Map();

    this.logger.info("Player Presence Service initialized");

    // Clean up inactive players every minute
    this.presenceTimer = setInterval(() => this.cleanupInactivePlayers(), 60000);
  }

  // ==================== PLAYER ONLINE STATUS ====================

  /**
   * Mark player as online
   */
  public async playerConnected(
    userId: string,
    socketId: string,
  ): Promise<void> {
    try {
      // Get player data from database
      const user = await prisma.user.findUnique({
        where: { id: userId },
        include: {
          progress: true,
        },
      });

      if (!user) {
        this.logger.error({ userId }, "User not found");
        return;
      }

      const onlinePlayer: OnlinePlayer = {
        userId: user.id,
        username: user.username,
        level: user.progress?.level || 1,
        reputation: 0, // Reputation now tracked per-faction via FactionStanding
        connectedAt: new Date(),
        lastActivity: new Date(),
        socketId,
      };

      this.onlinePlayers.set(userId, onlinePlayer);

      // Set activity timeout
      this.resetActivityTimeout(userId);

      // Update database
      await prisma.user.update({
        where: { id: userId },
        data: { isOnline: true, lastLogin: new Date() },
      });

      // GLOBAL BROADCAST REMOVED 2026-10-07. `presence:player_online` was a
      // duplicate of `user:status_change`, which `handlers.ts` emits on this
      // same authenticate path and the client HAS always handled — it feeds
      // the online list in ChatDialog. Two global broadcasts for one fact,
      // only one of which anything listened to.

      this.logger.info({ username: user.username }, "Player is now online");
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.logger.debug?.({ err, context: "playerConnected" }, `[playerConnected] ${err.message}`);
    }
  }

  /**
   * Mark player as offline
   */
  public async playerDisconnected(userId: string): Promise<void> {
    try {
      const player = this.onlinePlayers.get(userId);
      if (!player) return;

      // Remove from server if connected
      if (player.currentServerId) {
        await this.playerLeftServer(userId, player.currentServerId);
      }

      // Clear activity timeout
      const timeout = this.activityTimeouts.get(userId);
      if (timeout) {
        clearTimeout(timeout);
        this.activityTimeouts.delete(userId);
      }

      // Remove from online list
      this.onlinePlayers.delete(userId);

      // Update database
      await prisma.user.update({
        where: { id: userId },
        data: { isOnline: false },
      });

      // Removed with its twin above, for the same reason: `user:status_change`
      // is emitted on the disconnect path in `handlers.ts` and is the one the
      // client consumes.

      this.logger.info({ username: player.username }, "Player is now offline");
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.logger.debug?.({ err, context: "playerDisconnected" }, `[playerDisconnected] ${err.message}`);
    }
  }

  /**
   * Update player activity timestamp
   */
  public updateActivity(userId: string): void {
    const player = this.onlinePlayers.get(userId);
    if (player) {
      player.lastActivity = new Date();
      this.resetActivityTimeout(userId);
    }
  }

  /**
   * Reset activity timeout for player
   */
  private resetActivityTimeout(userId: string): void {
    // Clear existing timeout
    const existing = this.activityTimeouts.get(userId);
    if (existing) clearTimeout(existing);

    // Set new timeout
    const timeout = setTimeout(() => {
      this.logger.info({ userId }, "Player inactive, marking as away");
      // Could mark as "away" status here
    }, this.ACTIVITY_TIMEOUT);

    this.activityTimeouts.set(userId, timeout);
  }

  /**
   * Clean up players who have been inactive
   */
  private cleanupInactivePlayers(): void {
    const now = Date.now();
    const timeout = 30 * 60 * 1000; // 30 minutes

    // Collect inactive IDs first to avoid modifying Map during iteration
    const inactiveIds: string[] = [];
    this.onlinePlayers.forEach((player, userId) => {
      if (now - player.lastActivity.getTime() > timeout) {
        inactiveIds.push(userId);
      }
    });

    for (const userId of inactiveIds) {
      const player = this.onlinePlayers.get(userId);
      this.logger.info({ username: player?.username }, "Cleaning up inactive player");
      this.playerDisconnected(userId);
    }
  }

  // ==================== SERVER OCCUPANCY ====================

  /**
   * Player joined a server
   */
  public async playerJoinedServer(
    userId: string,
    serverId: string,
  ): Promise<void> {
    try {
      const player = this.onlinePlayers.get(userId);
      if (!player) return;

      // Update player's current server
      player.currentServerId = serverId;

      // Get server info
      const server = await prisma.gameServer.findUnique({
        where: { id: serverId },
      });

      if (server) {
        player.currentServerName = server.name;
      }

      // Add to server player list
      if (!this.playersByServer.has(serverId)) {
        this.playersByServer.set(serverId, new Set());
      }
      this.playersByServer.get(serverId)!.add(userId);

      // PER-SOCKET BROADCAST REMOVED 2026-10-07.
      //
      // It looped occupants and emitted to `p.socketId`, so a player with two
      // tabs was told on one of them. `gameStateManager` emits the same fact to
      // the `server:<id>` ROOM, which covers every tab, and now carries the
      // username this payload was richer for. Two events for one fact, with the
      // worse delivery kept only because it had the better payload.
      //
      // The tracking above is what matters here and is now actually reached:
      // `playerJoinedServer` was called ONLY from the dead `server:connect`
      // socket handler, so `playersByServer` was never populated for a real
      // connection and `who` always answered "No other players on this server."

      this.logger.info({ username: player.username, serverName: server?.name || serverId }, "Player joined server");
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.logger.debug?.({ err, context: "playerJoinedServer" }, `[playerJoinedServer] ${err.message}`);
    }
  }

  /**
   * Player left a server
   */
  public async playerLeftServer(
    userId: string,
    serverId: string,
  ): Promise<void> {
    try {
      const player = this.onlinePlayers.get(userId);
      if (!player) return;

      // PER-SOCKET BROADCAST REMOVED 2026-10-07.
      //
      // It looped occupants and emitted to `p.socketId`, so a player with two
      // tabs was told on one of them. `gameStateManager` emits the same fact to
      // the `server:<id>` ROOM, which covers every tab, and now carries the
      // username this payload was richer for. Two events for one fact, with the
      // worse delivery kept only because it had the better payload.
      //
      // The tracking above is what matters here and is now actually reached:
      // `playerJoinedServer` was called ONLY from the dead `server:connect`
      // socket handler, so `playersByServer` was never populated for a real
      // connection and `who` always answered "No other players on this server."

      // Remove from server player list
      const serverPlayers = this.playersByServer.get(serverId);
      if (serverPlayers) {
        serverPlayers.delete(userId);
        if (serverPlayers.size === 0) {
          this.playersByServer.delete(serverId);
        }
      }

      // Clear current server
      delete player.currentServerId;
      delete player.currentServerName;

      this.logger.info({ username: player.username, serverId }, "Player left server");
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.logger.debug?.({ err, context: "playerLeftServer" }, `[playerLeftServer] ${err.message}`);
    }
  }

  /**
   * Get all players on a specific server
   */
  public getPlayersOnServer(serverId: string): OnlinePlayer[] {
    const playerIds = this.playersByServer.get(serverId);
    if (!playerIds) return [];

    return Array.from(playerIds)
      .map((id) => this.onlinePlayers.get(id))
      .filter((p) => p !== undefined) as OnlinePlayer[];
  }

  /**
   * Get server occupancy info
   */
  public async getServerOccupancy(
    serverId: string,
  ): Promise<ServerOccupancy | null> {
    return (await safeExecute({
      fn: async () => {
        const server = await prisma.gameServer.findUnique({
          where: { id: serverId },
        });

        if (!server) return null;

        const players = this.getPlayersOnServer(serverId);

        return {
          serverId: server.id,
          serverName: server.name,
          players,
          playerCount: players.length,
          maxConnections: server.maxConnections,
          isPublic: true, // Could be based on server.accessRules
        };
      },
      context: "Get server occupancy",
      logger: this.logger,
      fallback: null as ServerOccupancy | null,
    })()) ?? null;
  }

  // ==================== PLAYER DISCOVERY ====================

  /**
   * Get all online players
   */
  public getOnlinePlayers(): OnlinePlayer[] {
    return Array.from(this.onlinePlayers.values());
  }

  /**
   * Get online player count
   */
  public getOnlineCount(): number {
    return this.onlinePlayers.size;
  }

  /**
   * Get player by username
   */
  public findPlayerByUsername(username: string): OnlinePlayer | undefined {
    return Array.from(this.onlinePlayers.values()).find(
      (p) => p.username.toLowerCase() === username.toLowerCase(),
    );
  }

  /**
   * Search players by partial username
   */
  public searchPlayers(query: string): OnlinePlayer[] {
    const lowerQuery = query.toLowerCase();
    return Array.from(this.onlinePlayers.values()).filter((p) =>
      p.username.toLowerCase().includes(lowerQuery),
    );
  }

  /**
   * MD6: may `viewerId` read `targetId`'s credit balance? See utils/whoisIntel.
   *
   * Evidence is what the VIEWER holds: the target's DETECTED hacks on the
   * viewer's own servers (HackLog: attacker = target, target = viewer — the
   * evidence they left behind is what the viewer's logs recorded), and a trace
   * the viewer is running on them. Someone else's evidence does not count.
   */
  public async getCreditIntel(viewerId: string, targetId: string): Promise<CreditIntel> {
    if (viewerId === targetId) return creditIntel(0, 0, 0); // your own wallet
    const [viewer, target, best, trace] = await Promise.all([
      prisma.playerProgress.findUnique({ where: { userId: viewerId }, select: { socialEng: true } }),
      prisma.playerProgress.findUnique({ where: { userId: targetId }, select: { cryptography: true, homeWallet: true } }),
      prisma.hackLog.aggregate({
        where: { attackerId: targetId, targetId: viewerId, detected: true },
        _max: { evidenceLeft: true },
      }),
      prisma.activeTrace.findFirst({
        where: { initiatedBy: viewerId, targetId, status: "active" },
        select: { id: true },
      }),
    ]);
    const bonus = whoisEvidenceBonus(best._max.evidenceLeft ?? null, !!trace);
    return creditIntel(viewer?.socialEng ?? 0, walletDefence(target?.cryptography ?? 0, target?.homeWallet ?? 1), bonus);
  }

  /**
   * Get detailed player info (whois)
   */
  public async getPlayerDetails(userId: string): Promise<PlayerDetails | null> {
    try {
      const user = await prisma.user.findUnique({
        where: { id: userId },
        include: {
          progress: true,
        },
      });

      if (!user) return null;

      const onlinePlayer = this.onlinePlayers.get(userId);

      // Count successful hacks
      const hackLogs = await prisma.hackLog.findMany({
        where: { attackerId: userId },
      });

      const successfulHacks = hackLogs.filter((log) => log.success).length;

      const details: PlayerDetails = {
        userId: user.id,
        username: user.username,
        email: user.email, // Only show to admins/self
        level: user.progress?.level ?? 1,
        reputation: 0, // Reputation now tracked per-faction via FactionStanding
        joinedAt: user.createdAt,
        totalHacks: hackLogs.length,
        successfulHacks,
        // `??`, not `||` (MD6): a skill trained down to 0 displayed as the
        // default (10 or 5), and 0 credits likewise fell through.
        credits: user.progress?.credits ?? 0,
        skills: {
          hacking: user.progress?.hacking ?? 10,
          stealth: user.progress?.stealth ?? 10,
          networking: user.progress?.networking ?? 10,
          cryptography: user.progress?.cryptography ?? 5,
          socialEng: user.progress?.socialEng ?? 5,
          forensics: user.progress?.forensics ?? 5,
        },
        achievements: user.progress?.achievements || [],
        isNPC: false, // Not available in current schema
        connectedAt: onlinePlayer?.connectedAt || new Date(),
        lastActivity: onlinePlayer?.lastActivity || new Date(),
        currentServerId: onlinePlayer?.currentServerId || undefined,
        currentServerName: onlinePlayer?.currentServerName || undefined,
        socketId: onlinePlayer?.socketId || "",
      };

      return details;
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      // Was debug: a database failure read as "Failed to retrieve player
      // information" with nothing in the log at normal levels (found in MD6).
      this.logger.error({ err, context: "getPlayerDetails" }, `[getPlayerDetails] ${err.message}`);
      return null;
    }
  }

  /**
   * Check if player is online
   */
  public isPlayerOnline(userId: string): boolean {
    return this.onlinePlayers.has(userId);
  }

  /**
   * Get player's socket ID
   */
  public getPlayerSocketId(userId: string): string | undefined {
    return this.onlinePlayers.get(userId)?.socketId;
  }

  // ==================== STATISTICS ====================

  /**
   * Get presence statistics
   */
  public getStats() {
    return {
      totalOnline: this.onlinePlayers.size,
      serversOccupied: this.playersByServer.size,
      averagePlayersPerServer:
        this.playersByServer.size > 0
          ? Array.from(this.playersByServer.values()).reduce(
              (sum, set) => sum + set.size,
              0,
            ) / this.playersByServer.size
          : 0,
    };
  }

  /**
   * Get top online players by level
   */
  public getTopPlayers(limit: number = 10): OnlinePlayer[] {
    return Array.from(this.onlinePlayers.values())
      .sort((a, b) => b.level - a.level)
      .slice(0, limit);
  }

  // ==================== UTILITY ====================

  /**
   * Format online players list for terminal output
   */
  public formatOnlinePlayersList(): string {
    const players = this.getOnlinePlayers();

    if (players.length === 0) {
      return "No players currently online.";
    }

    let output = "=== ONLINE PLAYERS ===\n\n";

    players
      .sort((a, b) => b.level - a.level)
      .forEach((player) => {
        const status = player.currentServerName
          ? `@ ${player.currentServerName}`
          : "Idle";
        output += `[Lv${player.level}] ${player.username} - ${status}\n`;
        output += `  Rep: ${player.reputation} | Online for: ${this.getOnlineDuration(player)}\n`;
      });

    output += `\nTotal: ${players.length} player${players.length !== 1 ? "s" : ""} online`;

    return output;
  }

  /**
   * Get how long player has been online
   */
  private getOnlineDuration(player: OnlinePlayer): string {
    const minutes = Math.floor(
      (Date.now() - player.connectedAt.getTime()) / 60000,
    );
    if (minutes < 60) return `${minutes}m`;
    const hours = Math.floor(minutes / 60);
    return `${hours}h ${minutes % 60}m`;
  }

  /**
   * Format server occupancy for terminal
   */
  public formatServerOccupancy(serverId: string): string {
    const players = this.getPlayersOnServer(serverId);

    if (players.length === 0) {
      return "No other players on this server.";
    }

    let output = "=== PLAYERS ON THIS SERVER ===\n\n";

    players.forEach((player) => {
      output += `• [Lv${player.level}] ${player.username}\n`;
    });

    output += `\nTotal: ${players.length} player${players.length !== 1 ? "s" : ""}`;

    return output;
  }

  /**
   * O9 — stop the inactive-player sweep.
   *
   * This one is NOT `unref`'d, and its callback emits presence events over
   * Socket.IO. A tick landing after `io.close()` is the concrete hazard here —
   * not the database, which this path never touches.
   *
   * (An earlier version of this comment claimed a `db.disconnect()` hazard,
   * which the callback in this same file disproves.)
   */
  public stop(): void {
    if (this.presenceTimer) {
      clearInterval(this.presenceTimer);
      this.presenceTimer = null;
    }
  }

}

export default PlayerPresenceService;