/**
 * Forum discovery, access, live-feed rooms, the proxy network, and honeypots.
 *
 * A8: split out of forumService.ts (3,102 lines). Methods moved verbatim; only
 * calls into another forum domain were re-pointed (`this.x(` -> `this.access.x(`).
 */
import { EventEmitter } from "events";
import { prisma } from "../database/client";
import type { Forum, Post, ForumMember, ProxyConnection } from "@prisma/client";
import { injectable, inject } from "tsyringe";
import type { GameIO } from "../sockets/types";
import type { Logger } from "pino";
import { safeExecute } from "../utils/safeExecute";
import { forumHandle } from "../utils/forumHandle";
import { GameError, NotFoundError, AuthorizationError, ValidationError } from "../../../shared/types";
import { KEY_FRAGMENT_SERVICE, LOGGER, REPUTATION_ENGINE, SOCKET_IO } from "../di/tokens";
import type { ReputationEngine } from "./reputationEngine";

export interface ForumWithCounts extends Forum {
  _count?: {
    members: number;
    posts: number;
  };
}

/**
 * A faction's own board — only that faction's members may enter it. Not every
 * forum with a factionId: the honeypot is CyberCorp's and the Underground
 * Market DarkNet's, and both exist for outsiders to walk into.
 */
export function isFactionBoard(forum: { category: string; factionId: string | null }): boolean {
  return forum.category === "faction" && forum.factionId !== null;
}

/** What each security level asks of a player (calculateMaxSecurityLevel, in words). */
const LEVEL_REQUIREMENT: Record<number, string> = {
  2: "Networking 20",
  3: "Networking 40 and Hacking 30",
  4: "Networking 60, Hacking 50 and a proxy",
  5: "Networking 80, Hacking 70 and a proxy",
};

export type EntryVerdict = { ok: true; discovered: boolean } | { ok: false; reason: string };

export interface ProxyServer {
  id: string;
  name: string;
  location: string;
  status: "active" | "offline";
  anonymityLevel: number; // 1-5
  speed: "slow" | "medium" | "fast";
}

export interface ForumAccessResult {
  forum: ForumWithCounts;
  isMember: boolean;
  requiresProxy: boolean;
  isHoneypot: boolean;
  canPost: boolean;
}

export interface ScanResult {
  /** Other factions' boards — named, never entered (FA). */
  membersOnly?: string[];
  forums: Forum[];
  newDiscoveries: number;
  requiresHigherSkills: string[];
}

/** A forum handle: the username rule (middleware/validation.ts validateUsername). */
export const FORUM_HANDLE = /^[a-zA-Z0-9_-]{3,20}$/;

@injectable()
export class ForumAccessService extends EventEmitter {
  private io: GameIO;

  // Available proxy servers
  private readonly PROXY_SERVERS: ProxyServer[] = [
    {
      id: "proxy1",
      name: "proxy1.onion",
      location: "Unknown",
      status: "active",
      anonymityLevel: 3,
      speed: "medium",
    },
    {
      id: "proxy2",
      name: "relay7.darknet",
      location: "Netherlands",
      status: "active",
      anonymityLevel: 4,
      speed: "fast",
    },
    {
      id: "proxy3",
      name: "anon-gate.tor",
      location: "Switzerland",
      status: "active",
      anonymityLevel: 5,
      speed: "slow",
    },
    {
      id: "proxy4",
      name: "ghost-relay.i2p",
      location: "Germany",
      status: "offline",
      anonymityLevel: 4,
      speed: "medium",
    },
    {
      id: "proxy5",
      name: "stealth-proxy.onion",
      location: "Iceland",
      status: "active",
      anonymityLevel: 5,
      speed: "medium",
    },
  ];

  constructor(
    @inject(SOCKET_IO) io: GameIO,
    @inject(LOGGER) private logger: Logger,
  ) {
    super();
    this.io = io;
  }

  /**
   * FA (2026-12-23): THE rule for entering a forum — every player-facing
   * path (access, read, search, tags, members, profiles, register, post,
   * reply, vote, report, forum moderation) asks it, through assertCanEnter.
   *
   *   1. A faction's own board: members of that faction only, checked LIVE —
   *      leaving the faction locks you out of a board you registered on.
   *      Membership stands in for the skill level (it is your home board).
   *   2. A proxy-only forum needs a LIVE proxy connection. (The `--proxy`
   *      flag used to be the whole check: typing it was enough.)
   *   3. Found already (`forum scan`, or an earlier entry): in.
   *   4. Not found: in only if `forum scan` would find it now — an id or a
   *      name works as a targeted scan. It saves typing, not skill.
   *
   * Before this, `accessForum` discovered ANY forum it was handed an id for,
   * with no level check, and reading, searching, tags, member lists and
   * profiles checked nothing at all.
   */
  public async checkEntry(
    userId: string,
    forum: { id: string; name: string; category: string; factionId: string | null; securityLevel: number; requiresProxy: boolean },
    proxied: boolean,
  ): Promise<EntryVerdict> {
    let factionMember = false;
    if (isFactionBoard(forum)) {
      const member = await prisma.factionMember.findUnique({
        where: { userId_factionId: { userId, factionId: forum.factionId! } },
        select: { id: true },
      });
      if (!member) {
        const faction = await prisma.faction.findUnique({ where: { id: forum.factionId! }, select: { name: true } });
        return { ok: false, reason: `${forum.name} is for members of ${faction?.name ?? "its faction"} only.` };
      }
      factionMember = true;
    }
    if (forum.requiresProxy && !proxied) {
      return { ok: false, reason: `${forum.name} requires a proxy connection. Use 'proxy connect <id>' first.` };
    }
    const discovered = !!(await prisma.forumDiscovery.findUnique({
      where: { userId_forumId: { userId, forumId: forum.id } },
      select: { id: true },
    }));
    if (discovered || factionMember) return { ok: true, discovered };
    const progress = await prisma.playerProgress.findUnique({ where: { userId }, select: { networking: true, hacking: true } });
    const reach = progress ? this.calculateMaxSecurityLevel(progress.networking, progress.hacking, proxied) : 1;
    if (forum.securityLevel > reach) {
      return {
        ok: false,
        reason: `${forum.name} is a level ${forum.securityLevel} forum — it needs ${LEVEL_REQUIREMENT[forum.securityLevel] ?? `security level ${forum.securityLevel}`}.`,
      };
    }
    return { ok: true, discovered: false };
  }

  /**
   * checkEntry, throwing its reason; records the forum as found when this
   * entry is how the player found it. Returns the forum.
   */
  public async assertCanEnter(userId: string, forumId: string, method = "direct_access"): Promise<Forum> {
    const forum = await prisma.forum.findUnique({ where: { id: forumId } });
    if (!forum) throw new NotFoundError("Forum not found");
    const proxied = (await this.getProxyStatus(userId)).connected;
    const verdict = await this.checkEntry(userId, forum, proxied);
    if (!verdict.ok) throw new AuthorizationError(verdict.reason);
    if (!verdict.discovered) await this.discoverForum(userId, forumId, method);
    return forum;
  }

  /**
   * A `--proxy` flag means "through my proxy" — refused when there is none,
   * rather than (as it used to) standing in for one.
   */
  private async proxyFor(userId: string, requested: boolean): Promise<boolean> {
    const connected = (await this.getProxyStatus(userId)).connected;
    if (requested && !connected) throw new ValidationError("No proxy connected. Use 'proxy connect <id>' first.");
    return connected;
  }

  /**
   * SEED2: the forum a player means. An exact id passes through unchanged.
   * Anything else is matched case-insensitively by short name, url or name
   * among active forums and the ones this player has found. (SEED2 matched
   * only forums already found, because `accessForum` then discovered
   * anything it was handed; FA put the entry rule behind every path, so
   * naming a forum is now asking for it — the rule answers.)
   */
  public async resolveForumRef(userId: string, ref: string): Promise<string> {
    if (await prisma.forum.findUnique({ where: { id: ref }, select: { id: true } })) return ref;
    const wanted = ref.toLowerCase();
    const forums = await prisma.forum.findMany({
      where: { OR: [{ isActive: true }, { discoveredBy: { some: { userId } } }] },
      select: { id: true, name: true, url: true },
    });
    const matches = forums
      .filter((f) => forumHandle(f) === wanted || f.url.toLowerCase() === wanted || f.name.toLowerCase() === wanted);
    if (matches.length === 1) return matches[0]!.id;
    if (matches.length > 1) {
      throw new ValidationError(`'${ref}' matches ${matches.length} forums: ${matches.map((f) => f.id).join(", ")} — use the id.`);
    }
    throw new NotFoundError(`No forum called '${ref}'. 'forum' lists the ones you have found; 'forum scan' finds more.`);
  }

  /**
   * Scan for available forums based on player skills and proxy usage
   */
  public async scanForForums(
    userId: string,
    useProxy: boolean = false,
  ): Promise<ScanResult> {
    try {
      // Get player's skills to determine what they can find
      const progress = await prisma.playerProgress.findUnique({
        where: { userId },
      });

      if (!progress) {
        throw new Error("Player progress not found");
      }

      // Get already discovered forums
      const discovered = await prisma.forumDiscovery.findMany({
        where: { userId },
        select: { forumId: true },
      });

      const discoveredIds = discovered.map((d: any) => d.forumId);

      // Determine what security level player can find. FA: a proxy counts
      // only if one is connected — `--proxy` alone used to reach level 4-5.
      const proxied = await this.proxyFor(userId, useProxy);
      const maxSecurityLevel = this.calculateMaxSecurityLevel(
        progress.networking,
        progress.hacking,
        proxied,
      );
      const myFactions = (await prisma.factionMember.findMany({ where: { userId }, select: { factionId: true } }))
        .map((m) => m.factionId);
      const notABoard = { NOT: { category: "faction", factionId: { not: null } } };

      // Find forums player can discover: in reach and not a faction's board,
      // or the board of a faction they belong to (whatever its level).
      const availableForums = await prisma.forum.findMany({
        where: {
          isActive: true,
          OR: [
            { securityLevel: { lte: maxSecurityLevel }, ...notABoard },
            { category: "faction", factionId: { in: myFactions } },
          ],
        },
        include: {
          _count: {
            select: {
              members: true,
              posts: { where: { isHidden: false } },
            },
          },
        },
      });

      // Separate into discovered and new
      const alreadyDiscovered = availableForums.filter((f: any) =>
        discoveredIds.includes(f.id),
      );

      const newForums = availableForums.filter(
        (f: any) => !discoveredIds.includes(f.id),
      );

      // Mark new forums as discovered
      for (const forum of newForums) {
        await prisma.forumDiscovery.create({
          data: {
            userId,
            forumId: forum.id,
            method: proxied ? "scan_proxy" : "scan_direct",
          },
        });
      }

      // Get forums that require higher skills
      const higherLevelForums = await prisma.forum.findMany({
        where: {
          isActive: true,
          securityLevel: {
            gt: maxSecurityLevel,
          },
          id: {
            notIn: discoveredIds,
          },
          ...notABoard,
        },
        select: {
          name: true,
          securityLevel: true,
        },
      });
      const otherBoards = await prisma.forum.findMany({
        where: { isActive: true, category: "faction", factionId: { not: null, notIn: myFactions } },
        select: { name: true, faction: { select: { name: true } } },
      });

      // `forum:scan-complete` DELETED 2026-10-07 — no listener anywhere, and
      // `scanForForums`'s one caller (socialCommands:583) renders a FORUM SCAN
      // RESULTS box carrying the same counts.

      return {
        forums: [...alreadyDiscovered, ...newForums],
        newDiscoveries: newForums.length,
        requiresHigherSkills: higherLevelForums.map(
          (f: any) => `${f.name} (Level ${f.securityLevel})`,
        ),
        membersOnly: otherBoards.map((f) => `${f.name} (${f.faction?.name ?? "faction"})`),
      };
    } catch (error) {
      if (!(error instanceof GameError)) this.logger.error({ err: error }, "Error scanning forums");
      throw error;
    }
  }

  /**
   * Get all forums discovered by user
   */
  public async getDiscoveredForums(userId: string): Promise<Forum[]> {
    try {
      const discoveries = await prisma.forumDiscovery.findMany({
        where: { userId },
        include: {
          forum: {
            include: {
              _count: {
                select: {
                  members: true,
                  posts: { where: { isHidden: false } },
                },
              },
            },
          },
        },
        orderBy: {
          discoveredAt: "desc",
        },
      });

      // FA: a board you found while in its faction is not yours to list
      // once you have left it.
      const myFactions = new Set((await prisma.factionMember.findMany({ where: { userId }, select: { factionId: true } }))
        .map((m) => m.factionId));
      return discoveries
        .map((d: any) => d.forum)
        .filter((f: any) => !isFactionBoard(f) || myFactions.has(f.factionId));
    } catch (error) {
      if (!(error instanceof GameError)) this.logger.error({ err: error }, "Error getting discovered forums");
      throw error;
    }
  }

  /**
   * Mark a forum as discovered by user
   */
  public async discoverForum(
    userId: string,
    forumId: string,
    method: string,
  ): Promise<void> {
    try {
      await prisma.forumDiscovery.upsert({
        where: {
          userId_forumId: {
            userId,
            forumId,
          },
        },
        create: {
          userId,
          forumId,
          method,
        },
        update: {},
      });
    } catch (error) {
      if (!(error instanceof GameError)) this.logger.error({ err: error }, "Error discovering forum");
      throw error;
    }
  }

  // ==================== FORUM ACCESS ====================

  /**
   * Access a forum and get its content
   */
  public async accessForum(
    userId: string,
    forumId: string,
    useProxy: boolean = false,
  ): Promise<ForumAccessResult> {
    try {
      // Get forum
      const forum = await prisma.forum.findUnique({
        where: { id: forumId },
        include: {
          _count: {
            select: {
              members: true,
              posts: { where: { isHidden: false } },
            },
          },
        },
      });

      if (!forum) {
        throw new NotFoundError("Forum not found");
      }

      // FA: the entry rule (faction, live proxy, found-or-in-reach). This
      // used to discover ANY forum it was given an id for, and the proxy
      // check accepted the bare `--proxy` flag.
      const proxied = await this.proxyFor(userId, useProxy);
      const verdict = await this.checkEntry(userId, forum, proxied);
      if (!verdict.ok) throw new AuthorizationError(verdict.reason);
      if (!verdict.discovered) await this.discoverForum(userId, forumId, "direct_access");

      // Check membership
      const membership = await prisma.forumMember.findUnique({
        where: {
          userId_forumId: {
            userId,
            forumId,
          },
        },
      });

      const isMember = !!membership;

      // Check if this is a honeypot and player isn't behind a proxy
      if (forum.isHoneypot && !proxied) {
        await this.triggerHoneypot(userId, forumId);
      }

      // `forum:accessed` DELETED 2026-10-07 — no listener anywhere, and
      // `accessForum`'s one caller (socialCommands:620) prints the honeypot
      // warning and the proxy requirement inline.

      return {
        forum: forum as ForumWithCounts,
        isMember,
        requiresProxy: forum.requiresProxy,
        isHoneypot: forum.isHoneypot,
        canPost: isMember && !forum.isHoneypot,
      };
    } catch (error) {
      if (!(error instanceof GameError)) this.logger.error({ err: error }, "Error accessing forum");
      throw error;
    }
  }

  /**
   * THE rule for who may receive a forum's live feed, as a Prisma predicate.
   *
   * It is not `accessForum`. That one is request-scoped and interactive: it
   * takes a `useProxy` flag and auto-discovers the forum as a side effect, so
   * running it per forum on every authenticate would mutate state and ask a
   * question a socket join cannot answer.
   *
   * `requiresProxy` forums are excluded outright rather than proxy-checked.
   * Room membership is decided at join time while proxy status changes during
   * a session, so there is no answer that stays true; excluding them keeps the
   * live feed from pushing posts `accessForum` would refuse to show. Those
   * forums are still readable interactively, where the proxy check applies.
   *
   * Stated ONCE because it has four consumers — the authenticate-time join,
   * registration, ban and unban. The first version restated it in two of them
   * and the other two had no rule at all, so a mid-session registration
   * subscribed a player to feeds the authenticate path would have refused, and
   * the same player saw them in one session and not the next.
   */
  private static liveFeedMembership(userId: string) {
    return {
      isBanned: false,
      forum: {
        isActive: true,
        requiresProxy: false,
        // FA: a faction board streams only to the faction's members.
        OR: [
          { category: { not: "faction" } },
          { factionId: null },
          { faction: { members: { some: { userId } } } },
        ],
      },
    };
  }

  public async getLiveFeedForums(userId: string): Promise<string[]> {
    const memberships = await prisma.forumMember.findMany({
      where: { userId, ...ForumAccessService.liveFeedMembership(userId) },
      select: { forumId: true },
    });
    return memberships.map((m) => m.forumId);
  }

  /**
   * Make a player's `forum:<forumId>` room membership match the rule above —
   * joining if they now qualify, leaving if they no longer do.
   *
   * Call this after ANYTHING that can change the answer. A flag flipped in the
   * database only gates the paths that re-check it; a socket already in the
   * room keeps receiving posts until it reconnects, which made `banMember`
   * inert for the rest of a session and `unbanMember` inert in the other
   * direction.
   *
   * Over `user:<id>` so every tab is covered — `socket.join` on one socket
   * would leave the player's other tabs subscribed.
   */
  public async syncLiveFeedRoom(userId: string, forumId: string): Promise<void> {
    try {
      const eligible = await prisma.forumMember.findFirst({
        where: { userId, forumId, ...ForumAccessService.liveFeedMembership(userId) },
        select: { id: true },
      });
      const room = `forum:${forumId}`;
      if (eligible) this.io?.in(`user:${userId}`).socketsJoin(room);
      else this.io?.in(`user:${userId}`).socketsLeave(room);
    } catch (err) {
      this.logger.warn({ err, userId, forumId }, "Could not sync forum live-feed room");
    }
  }

  /** FA: after joining or leaving a faction — its boards' rooms follow. */
  public async syncFactionBoardRooms(userId: string, factionId: string): Promise<void> {
    const boards = await prisma.forum.findMany({ where: { category: "faction", factionId }, select: { id: true } });
    for (const b of boards) await this.syncLiveFeedRoom(userId, b.id);
  }

  /**
   * Register an account on a forum
   */

  public async registerForumAccount(
    userId: string,
    forumId: string,
    handle: string,
  ): Promise<ForumMember> {
    try {
      // A handle is a name others type (`forum profile <handle>`): the
      // username rule, which every seeded handle meets. Any text was stored —
      // "The Real Admin", or 500 characters (code review 2026-12-26).
      if (!FORUM_HANDLE.test(handle)) {
        throw new ValidationError("A handle is 3-20 characters: letters, numbers, _ and -.");
      }

      // Check if forum exists
      const forum = await prisma.forum.findUnique({
        where: { id: forumId },
      });

      if (!forum) {
        throw new NotFoundError("Forum not found");
      }

      // FA: the entry rule. Registration used to check only that the forum
      // had been found — and finding one by id checked nothing — plus the
      // proxy; a faction board took anyone's account.
      await this.assertCanEnter(userId, forumId);
      const proxyStatus = await this.getProxyStatus(userId);

      // Check if honeypot
      if (forum.isHoneypot && !proxyStatus.connected) {
        await this.triggerHoneypot(userId, forumId);
      }

      // Check if already a member
      const existing = await prisma.forumMember.findUnique({
        where: {
          userId_forumId: {
            userId,
            forumId,
          },
        },
      });

      if (existing) {
        throw new GameError("Already registered on this forum", "CONFLICT", 409);
      }

      // Check if handle is taken on this forum
      // Taken ignoring case, as usernames are: `GH0ST` beside the NPC
      // `gh0st` was a second, near-identical name on the same board.
      const handleTaken = await prisma.forumMember.findFirst({
        where: {
          forumId,
          handle: { equals: handle, mode: "insensitive" },
        },
      });

      if (handleTaken) {
        throw new GameError("Handle already taken on this forum", "CONFLICT", 409);
      }

      // A handle may not be ANOTHER player's name — their username or their
      // alias — or anyone could post as them (aliases are identities now,
      // 2026-12-26). Your own username or alias is yours to use.
      const [nameOwner, aliasOwner] = await Promise.all([
        prisma.user.findFirst({ where: { username: { equals: handle, mode: "insensitive" } }, select: { id: true } }),
        prisma.playerAlias.findFirst({ where: { aliasName: { equals: handle, mode: "insensitive" } }, select: { userId: true } }),
      ]);
      if ((nameOwner && nameOwner.id !== userId) || (aliasOwner && aliasOwner.userId !== userId)) {
        throw new GameError("That handle is another player's name", "CONFLICT", 409);
      }

      // Create membership
      const member = await prisma.forumMember.create({
        data: {
          userId,
          forumId,
          handle,
          reputation: 0,
          postCount: 0,
        },
      });

      // `forum:registered` DELETED 2026-10-07 — no listener anywhere, and
      // `registerForumAccount`'s one caller (socialCommands:702) returns
      // "Successfully registered on forum as '<handle>'".

      // Subscribe to the live feed if — and only if — this membership
      // qualifies. Joining unconditionally here handed the player feeds that
      // the authenticate-time join excludes, so the same forum streamed in
      // this session and went quiet in the next.
      await this.syncLiveFeedRoom(userId, forumId);
      return member;
    } catch (error) {
      if (!(error instanceof GameError)) this.logger.error({ err: error }, "Error registering forum account");
      throw error;
    }
  }

  // ==================== POST MANAGEMENT ====================

  /**
   * Get list of available proxy servers
   */
  public async listProxyServers(_userId: string): Promise<ProxyServer[]> {
    return this.PROXY_SERVERS;
  }

  /**
   * Connect to a proxy server
   */
  public async connectToProxy(
    userId: string,
    proxyId: string,
  ): Promise<ProxyConnection> {
    try {
      // Find proxy server
      const proxy = this.PROXY_SERVERS.find((p) => p.id === proxyId);

      if (!proxy) {
        throw new NotFoundError("Proxy server not found");
      }

      if (proxy.status === "offline") {
        throw new ValidationError("Proxy server is offline");
      }

      // Check if already connected
      const existing = await prisma.proxyConnection.findUnique({
        where: { userId },
      });

      if (existing && existing.active) {
        // Disconnect old, connect new
        await this.disconnectProxy(userId);
      }

      // Create connection (expires in 1 hour)
      const expiresAt = new Date();
      expiresAt.setHours(expiresAt.getHours() + 1);

      const connection = await prisma.proxyConnection.create({
        data: {
          userId,
          proxyServer: proxy.name,
          location: proxy.location,
          active: true,
          expiresAt,
        },
      });

      // `proxy:connected` DELETED 2026-10-07 — no listener anywhere, and
      // `connectToProxy`'s one caller (socialCommands:1419) renders a PROXY
      // CONNECTED box with Status/Server/Location/Expires, a superset of this.

      return connection;
    } catch (error) {
      if (!(error instanceof GameError)) this.logger.error({ err: error }, "Error connecting to proxy");
      throw error;
    }
  }

  /**
   * Disconnect from proxy
   */
  public async disconnectProxy(userId: string): Promise<void> {
    try {
      await prisma.proxyConnection.deleteMany({
        where: { userId },
      });

      // `proxy:disconnected` DELETED 2026-10-07 — no listener anywhere, it
      // carried an EMPTY payload, and `disconnectProxy`'s one caller
      // (socialCommands:1447) returns "Disconnected from proxy server".
    } catch (error) {
      if (!(error instanceof GameError)) this.logger.error({ err: error }, "Error disconnecting proxy");
      throw error;
    }
  }

  /**
   * Get current proxy status
   */
  public async getProxyStatus(userId: string): Promise<{
    connected: boolean;
    proxyServer?: string;
    location?: string;
    expiresAt?: Date;
  }> {
    try {
      const connection = await prisma.proxyConnection.findUnique({
        where: { userId },
      });

      if (!connection || !connection.active) {
        return { connected: false };
      }

      // Check if expired
      if (connection.expiresAt < new Date()) {
        await this.disconnectProxy(userId);
        return { connected: false };
      }

      return {
        connected: true,
        proxyServer: connection.proxyServer,
        location: connection.location,
        expiresAt: connection.expiresAt,
      };
    } catch (error) {
      if (!(error instanceof GameError)) this.logger.error({ err: error }, "Error getting proxy status");
      throw error;
    }
  }

  // ==================== SECURITY & HONEYPOTS ====================

  /**
   * Trigger honeypot detection - player accessed honeypot without proxy
   */
  private async triggerHoneypot(
    userId: string,
    forumId: string,
  ): Promise<void> {
    await safeExecute({
      fn: async () => {
        const forum = await prisma.forum.findUnique({
          where: { id: forumId },
          include: { faction: true },
        });

        if (!forum) return;

        this.logger.info({ userId, forumName: forum.name }, "Honeypot triggered");

        // Get player's home IP for tracking
        const user = await prisma.user.findUnique({
          where: { id: userId },
          select: { homeIp: true },
        });

        // Create audit log
        await prisma.auditLog.create({
          data: {
            userId,
            action: "HONEYPOT_TRIGGERED",
            resource: "forum",
            resourceId: forumId,
            ipAddress: user?.homeIp || null,
            metadata: {
              forumName: forum.name,
              factionId: forum.factionId,
              timestamp: new Date(),
            },
          },
        });

        // If forum belongs to a faction, decrease reputation via ReputationEngine.
        // Bind the id to a local first: narrowing from `if (forum.factionId)`
        // does not survive into the async closure below, because TS cannot
        // prove the property is unchanged by the time the callback runs.
        const honeypotFactionId = forum.factionId;
        if (honeypotFactionId) {
          await safeExecute({
            fn: async () => {
              const { getService } = await import("../di/container");
              const reputationEngine = getService<ReputationEngine>(REPUTATION_ENGINE);
              await reputationEngine.onCaughtByFaction(
                userId,
                honeypotFactionId,
                "high",
              );
            },
            context: "Apply honeypot reputation",
            logger: this.logger,
            silent: true,
          })();

        }

        // Emit warning to player
        if (this.io) {
          this.io.to(`user:${userId}`).emit("security:warning", {
            type: "honeypot",
            message:
              "SECURITY ALERT: Your activities have been logged. IP address recorded.",
            forumName: forum.name,
            severity: "high",
          });
        }
      },
      context: "Trigger honeypot",
      logger: this.logger,
    })();
  }

  /**
   * Calculate maximum security level player can discover
   */
  private calculateMaxSecurityLevel(
    networking: number,
    hacking: number,
    useProxy: boolean,
  ): number {
    let baseLevel = 1; // Everyone can find level 1 (public)

    // Level 2: networking >= 20
    if (networking >= 20) baseLevel = 2;

    // Level 3: networking >= 40 AND hacking >= 30
    if (networking >= 40 && hacking >= 30) baseLevel = 3;

    // Level 4: networking >= 60 AND hacking >= 50 AND using proxy
    if (networking >= 60 && hacking >= 50 && useProxy) baseLevel = 4;

    // Level 5: networking >= 80 AND hacking >= 70 AND using proxy
    if (networking >= 80 && hacking >= 70 && useProxy) baseLevel = 5;

    return baseLevel;
  }

  // ==================== STORY INTEGRATION ====================

  /**
   * Check if post triggers story progression
   */
  public async checkStoryTriggers(userId: string, post: Post): Promise<void> {
    await safeExecute({
      fn: async () => {
        if (!post.storyRelevant) return;

        // Emit story event for StoryService to handle
        this.emit("story:post-read", {
          userId,
          postId: post.id,
          forumId: post.forumId,
          title: post.title,
        });

        this.logger.info(
          { userId, postTitle: post.title },
          "Story-relevant post read",
        );
      },
      context: "Check story triggers",
      logger: this.logger,
      silent: true,
    })();
  }

  /**
   * Check if post contains a key fragment
   */
  public async checkKeyFragment(userId: string, post: Post): Promise<void> {
    await safeExecute({
      fn: async () => {
        if (!post.keyFragmentId) return;

        // Delegate to KeyFragmentService for ownership-based claiming
        let keyFragmentService:
          | import("./keyFragmentService").KeyFragmentService
          | null = null;
        try {
          const { getService } = await import("../di/container");
          keyFragmentService =
            getService<import("./keyFragmentService").KeyFragmentService>(
              KEY_FRAGMENT_SERVICE,
            );
        } catch {
          // KeyFragmentService not available — fall through silently
          return;
        }

        const result = await keyFragmentService.claimFragment(
          userId,
          post.keyFragmentId,
          "forum_post",
        );

        if (result.claimed && result.fragment) {
          this.logger.info(
            { userId, fragmentName: result.fragment.name },
            "Key fragment claimed via forum post",
          );
        } else if (result.currentHolder) {
          // Fragment already held — notify player who has it
          if (this.io) {
            this.io.to(`user:${userId}`).emit("story:fragment-intel", {
              fragmentId: post.keyFragmentId,
              currentHolder: result.currentHolder,
              message: `This fragment is held by ${result.currentHolder}. You'll need to negotiate or take it by force.`,
            });
          }
        }
        // If alreadyHeld (player already has it), do nothing
      },
      context: "Check key fragment",
      logger: this.logger,
      silent: true,
    })();
  }

}
