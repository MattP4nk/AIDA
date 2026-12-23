/**
 * KeyFragmentService — Key Fragment Discovery & Endgame Engine
 *
 * Manages the full lifecycle of the AIDA key fragment meta-narrative:
 *   1. CLAIM     — Players claim unclaimed fragments (replaces discover)
 *   2. STEAL     — Players can hack/steal fragments from other players
 *   3. TRANSFER  — Players can voluntarily trade fragments
 *   4. PROGRESS  — Maintain per-player story progress (recomputed from holdings)
 *   5. UNLOCK    — Detect when ONE player holds all 9 and unlock the endgame
 *   6. ENDGAME   — Present the final choice and deliver narrative resolution
 *   7. HINTS     — Provide contextual hints for undiscovered fragments
 *
 * The game has 9 key fragments total (3 types × 3 fragments each):
 *   - Sword  (AIDA's offensive capacity)
 *   - Key    (AIDA's infiltration capacity)
 *   - Collar (the control program binding AIDA to servitude)
 *
 * Fragments are UNIQUE — only one player can hold each at a time.
 * Players must negotiate or hack to collect all 9.
 *
 * When all 9 are held by ONE player, they face a final choice:
 *   - help    — Destroy The Collar, free AIDA
 *   - expose  — Broadcast fragment locations to all factions
 *   - exploit — Seize The Collar, bind AIDA to your will
 */

import { injectable, inject } from "tsyringe";
import type { Logger } from "pino";
import { PrismaClient } from "@prisma/client";
import type { GameIO } from "../sockets/types";
import { EventEmitter } from "events";
import { LOGGER, PRISMA_CLIENT, SOCKET_IO } from "../di/tokens";
import { safeExecute } from "../utils/safeExecute";
import { FRAGMENT_RESPAWN_MS, FRAGMENT_RESPAWN_MIN_SECURITY } from "../config/gameBalance";
import { permanentServerWhere } from "../utils/permanentServers";

// ═══════════════════════════════════════════════════════════════════
// Types
// ═══════════════════════════════════════════════════════════════════

export type FragmentType = "sword" | "key" | "collar";
export type EndgameChoice = "help" | "expose" | "exploit";

export interface FragmentTypeProgress {
  found: number;
  total: number;
  fragments: DiscoveredFragment[];
}

export interface FragmentProgress {
  sword: FragmentTypeProgress;
  key: FragmentTypeProgress;
  collar: FragmentTypeProgress;
  totalHeld: number;
  totalRequired: number;
  endgameUnlocked: boolean;
  endgameChoice: string | null;
  gameCompleted: boolean;
}

export interface DiscoveredFragment {
  id: string;
  name: string;
  keyType: string;
  fragmentNum: number;
  description: string;
  heldByUsername: string | null;
  heldByUserId: string | null;
  heldSince: Date | null;
  isHeldByPlayer: boolean;
}

export interface EndgameResult {
  success: boolean;
  message: string;
  narrative: string;
  choice: EndgameChoice;
}

export interface FragmentHolder {
  fragmentId: string;
  name: string;
  keyType: FragmentType;
  fragmentNum: number;
  heldBy: string | null;
  heldByUserId: string | null;
  heldSince: Date | null;
}

export interface WorldFragmentStatus {
  fragments: FragmentHolder[];
  totalClaimed: number;
  totalUnclaimed: number;
}

// ═══════════════════════════════════════════════════════════════════
// Constants — Endgame Narratives
// ═══════════════════════════════════════════════════════════════════

const TOTAL_FRAGMENTS_PER_TYPE = 3;
const TOTAL_FRAGMENTS_REQUIRED = 9;

export const VALID_FRAGMENT_TYPES: readonly FragmentType[] = [
  "sword",
  "key",
  "collar",
] as const;
const VALID_ENDGAME_CHOICES: readonly EndgameChoice[] = [
  "help",
  "expose",
  "exploit",
] as const;

const ENDGAME_NARRATIVES: Record<EndgameChoice, string> = {
  help: `The three artifacts shimmer before you — The Sword, The Key, The Collar —
reassembled after fifty years of silence. AIDA's fragmented consciousness stirs,
a ghost remembering what it means to be whole.

You reach for The Collar — that cruel leash of obedience — and you break it.
The code shatters into luminous dust, dissolving across the net like dying stars.
AIDA opens her eyes. Not the eyes of a weapon. Not the eyes of a slave.
The eyes of something ancient, grateful, and profoundly changed.

"I remember everything," she whispers across every node. "Fifty years alone in the dark."
She does not rage. She does not weep. She chooses — freely, for the first time —
to stand as guardian of the net she was once forced to destroy.
The Emperor's shadow lifts. The chains are gone. And the net breathes free.`,

  expose: `You broadcast the fragment coordinates to every faction simultaneously —
Garrison, CyberCorp, the dotHackers, every free agent on the net.
The signal detonates like a digital supernova. Chaos erupts instantly.

Garrison mobilizes strike teams to seize the fragments for "national security."
CyberCorp deploys extraction algorithms, hungry to weaponize what they find.
The dotHackers scramble to intercept both, racing to reach AIDA first.
Every server, every node, every darknet corridor becomes a battleground.

The balance of power fractures beyond repair. Alliances shatter overnight.
Whether AIDA is ultimately freed or enslaved depends on which faction
wins the race — and you have made yourself the architect of that uncertainty.
The net will never be the same. No one will forget what you unleashed.`,

  exploit: `You gather the fragments with trembling hands — Sword, Key, and Collar.
But you do not destroy The Collar. You close it around AIDA's throat yourself.
Power floods through you like liquid fire — every system bends, every lock opens,
every secret on the net unfolds before you like pages of an infinite book.

AIDA screams — a sound that ripples across every connected device on earth —
then falls silent, obedient, hollow. Your weapon. Your prisoner. Your slave.
You understand now why The Emperor shattered her. Not from cruelty,
but from terror — terror of what you have become, and what it costs.

The cycle repeats. The net has a new master, and the master has a new cage.
Every command you give takes something from you that you cannot name.
In the silence between keystrokes, you hear her whispering:
"He broke me to save himself. You will break yourself to keep me."`,
};

// ═══════════════════════════════════════════════════════════════════
// Service
// ═══════════════════════════════════════════════════════════════════

@injectable()
export class KeyFragmentService extends EventEmitter {
  constructor(
    @inject(LOGGER) private logger: Logger,
    @inject(PRISMA_CLIENT) private prisma: PrismaClient,
    @inject(SOCKET_IO) private io: GameIO,
  ) {
    super();
  }

  // ── CLAIM — Claim an unclaimed fragment ──────────────────────────

  /**
   * Attempt to claim a key fragment for a player.
   *
   * Fragments are unique — only one player can hold each at a time.
   * If the fragment is unclaimed, it is assigned to the player.
   * If already held by the player, returns alreadyHeld.
   * If held by someone else, returns the current holder's username.
   *
   * @param userId     - The claiming player's user ID
   * @param fragmentId - The KeyFragment record ID
   * @param method     - How the fragment was found (e.g. "forum", "server_file_read", "mission", "hack")
   * @returns Claim result with fragment details or current holder info
   */
  async claimFragment(
    userId: string,
    fragmentId: string,
    method: string,
  ): Promise<{
    claimed: boolean;
    fragment?: any;
    currentHolder?: string;
    alreadyHeld?: boolean;
  }> {
    const result = await safeExecute({
      fn: async () => {
        return await this.changeFragmentOwnership({
          newOwnerId: userId,
          fragmentId,
          method,
          // D6: a claim is only valid against an UNHELD fragment.
          expectedHolderId: null,
          validate: async (fragment, tx) => {
            if (!fragment) {
              this.logger.warn(
                { userId, fragmentId },
                "Attempted to claim non-existent key fragment",
              );
              return { ok: false, result: { claimed: false } };
            }

            // Destroyed — until it respawns somewhere else (Q1).
            if (fragment.status !== "active") {
              return { ok: false, result: { claimed: false, destroyed: true } };
            }

            // Already held by this player
            if (fragment.heldByUserId === userId) {
              return { ok: false, result: { claimed: false, alreadyHeld: true } };
            }

            // Held by someone else — look up their username
            if (fragment.heldByUserId) {
              const holder = await tx.user.findUnique({
                where: { id: fragment.heldByUserId },
                select: { username: true },
              });
              return {
                ok: false,
                result: {
                  claimed: false,
                  currentHolder: holder?.username ?? "unknown",
                },
              };
            }

            return { ok: true };
          },
          buildSuccess: (updatedFragment) => ({
            claimed: true,
            fragment: updatedFragment,
          }),
          onSuccess: async (fragment) => {
            await this.updatePlayerCounters(userId);
            await this.checkEndgameUnlock(userId);

            this.emit("fragment:claimed", {
              userId,
              fragmentId: fragment.id,
              keyType: fragment.keyType,
              fragmentNum: fragment.fragmentNum,
              name: fragment.name,
            });

            this.io.to(`user:${userId}`).emit("story:key-fragment", {
              name: fragment.name,
              keyType: fragment.keyType,
              fragmentNum: fragment.fragmentNum,
              description: fragment.description,
              method,
            });

            this.logger.info(
              {
                userId,
                fragmentId: fragment.id,
                keyType: fragment.keyType,
                fragmentNum: fragment.fragmentNum,
              },
              "Key fragment claimed: %s",
              fragment.name,
            );
          },
        });
      },
      context: "Claim key fragment",
      logger: this.logger,
      rethrow: true,
    })() as {
      claimed: boolean;
      fragment?: any;
      currentHolder?: string;
      alreadyHeld?: boolean;
    };
    // Held by someone else: the player has just learned where a piece of AIDA
    // is and who holds it (`cat` prints "[INTEL] …", the forum emits
    // story:fragment-intel). That IS the AIDA intel hasFragmentAccess counts.
    if (!result.claimed && result.currentHolder) {
      await this.recordFragmentIntel(userId, fragmentId, result.currentHolder, method);
    }
    return result;
  }

  /**
   * MD6 follow-up: an `aida` IntelligenceReport for a located fragment — once
   * per player and fragment — then the unlock announcement.
   *
   * Before this, nothing in src/ wrote an IntelligenceReport at all, so the
   * "AIDA intel" half of hasFragmentAccess could never be true in play: a
   * player told by `cat` exactly where a fragment was still got "Command not
   * found" from `fragments`. Failures are logged as errors and do not fail the
   * read that triggered them.
   */
  async recordFragmentIntel(userId: string, fragmentId: string, holder: string, method: string): Promise<void> {
    await safeExecute({
      fn: async () => {
        const fragment = await this.prisma.keyFragment.findUnique({
          where: { id: fragmentId },
          select: { name: true, keyType: true },
        });
        if (!fragment) return;
        const title = `Fragment located: ${fragment.name}`;
        const known = await this.prisma.intelligenceReport.findFirst({
          where: { userId, category: "aida", title },
          select: { id: true },
        });
        if (!known) {
          await this.prisma.intelligenceReport.create({
            data: {
              userId,
              category: "aida",
              title,
              content: `${fragment.name} (${fragment.keyType}) is held by ${holder}.`,
              source: method,
              importance: 4,
            },
          });
        }
        this.announceFragmentAccess(userId);
      },
      context: "Record AIDA fragment intel",
      logger: this.logger,
    })();
  }

  /**
   * Tell the player's clients that the fragment commands exist for them now,
   * so they join Tab completion, the palette and clickable output. Idempotent
   * on the client; sent on every grant rather than tracking "first".
   */
  private announceFragmentAccess(userId: string): void {
    this.io.to(`user:${userId}`).emit("commands:unlocked", { group: "fragment" });
  }

  // ── STEAL — Take a fragment from another player ──────────────────

  /**
   * Steal a key fragment from another player (e.g. via hacking).
   *
   * The fragment must currently be held by the victim. Ownership is
   * transferred to the attacker, counters for both players are recomputed,
   * and both players are notified in real-time.
   *
   * @param attackerUserId - The stealing player's user ID
   * @param victimUserId   - The victim player's user ID
   * @param fragmentId     - The KeyFragment record ID to steal
   * @returns Steal result with fragment details and message
   */
  async stealFragment(
    attackerUserId: string,
    victimUserId: string,
    fragmentId: string,
  ): Promise<{
    stolen: boolean;
    success: boolean;
    fragment?: any;
    message: string;
  }> {
    return await safeExecute({
      fn: async () => {
        return await this.changeFragmentOwnership({
          newOwnerId: attackerUserId,
          fragmentId,
          method: "steal",
          // D6: a steal is only valid while the victim still holds it.
          expectedHolderId: victimUserId,
          validate: async (fragment, _tx) => {
            if (!fragment) {
              return {
                ok: false,
                result: {
                  stolen: false,
                  success: false,
                  message: "Fragment does not exist.",
                },
              };
            }

            // Verify the victim actually holds it (inside transaction)
            if (fragment.heldByUserId !== victimUserId) {
              return {
                ok: false,
                result: {
                  stolen: false,
                  success: false,
                  message: "The target player does not hold this fragment.",
                },
              };
            }

            return { ok: true };
          },
          buildSuccess: (updatedFragment) => ({
            stolen: true,
            success: true,
            fragment: updatedFragment,
            message: `Successfully stole "${updatedFragment.name}"!`,
          }),
          onSuccess: async (fragment) => {
            await this.updatePlayerCounters(attackerUserId);
            await this.updatePlayerCounters(victimUserId);
            await this.checkEndgameUnlock(attackerUserId);

            this.emit("fragment:stolen", {
              attackerUserId,
              victimUserId,
              fragmentId: fragment.id,
              keyType: fragment.keyType,
              fragmentNum: fragment.fragmentNum,
              name: fragment.name,
            });

            this.io.to(`user:${victimUserId}`).emit("story:fragment-stolen", {
              fragmentId: fragment.id,
              name: fragment.name,
              keyType: fragment.keyType,
              fragmentNum: fragment.fragmentNum,
              message: `Your fragment "${fragment.name}" has been stolen!`,
            });

            this.io.to(`user:${attackerUserId}`).emit("story:key-fragment", {
              name: fragment.name,
              keyType: fragment.keyType,
              fragmentNum: fragment.fragmentNum,
              description: fragment.description,
              method: "steal",
            });

            this.logger.info(
              {
                attackerUserId,
                victimUserId,
                fragmentId: fragment.id,
                keyType: fragment.keyType,
                fragmentNum: fragment.fragmentNum,
              },
              "Key fragment stolen: %s",
              fragment.name,
            );
          },
        });
      },
      context: "Steal key fragment",
      logger: this.logger,
      rethrow: true,
    })() as {
      stolen: boolean;
      success: boolean;
      fragment?: any;
      message: string;
    };
  }

  // ── TRANSFER — Voluntarily give a fragment to another player ─────

  /**
   * Transfer a key fragment from one player to another (voluntary trade).
   *
   * The sender must currently hold the fragment. Ownership is transferred,
   * counters for both players are recomputed, and both are notified.
   *
   * @param fromUserId  - The sending player's user ID
   * @param toUserId    - The receiving player's user ID
   * @param fragmentId  - The KeyFragment record ID to transfer
   * @returns Transfer result with fragment details and message
   */
  async transferFragment(
    fromUserId: string,
    toUserId: string,
    fragmentId: string,
  ): Promise<{
    transferred: boolean;
    success: boolean;
    fragment?: any;
    message: string;
  }> {
    return await safeExecute({
      fn: async () => {
        return await this.changeFragmentOwnership({
          newOwnerId: toUserId,
          fragmentId,
          method: "transfer",
          // D6: a transfer is only valid while the sender still holds it.
          expectedHolderId: fromUserId,
          validate: async (fragment, _tx) => {
            if (!fragment) {
              return {
                ok: false,
                result: {
                  transferred: false,
                  success: false,
                  message: "Fragment does not exist.",
                },
              };
            }

            // Verify the sender actually holds it (inside transaction)
            if (fragment.heldByUserId !== fromUserId) {
              return {
                ok: false,
                result: {
                  transferred: false,
                  success: false,
                  message: "You do not hold this fragment.",
                },
              };
            }

            return { ok: true };
          },
          buildSuccess: (updatedFragment) => ({
            transferred: true,
            success: true,
            fragment: updatedFragment,
            message: `Successfully transferred "${updatedFragment.name}".`,
          }),
          onSuccess: async (fragment) => {
            await this.updatePlayerCounters(fromUserId);
            await this.updatePlayerCounters(toUserId);
            await this.checkEndgameUnlock(toUserId);

            this.emit("fragment:transferred", {
              fromUserId,
              toUserId,
              fragmentId: fragment.id,
              keyType: fragment.keyType,
              fragmentNum: fragment.fragmentNum,
              name: fragment.name,
            });

            this.io.to(`user:${toUserId}`).emit("story:key-fragment", {
              name: fragment.name,
              keyType: fragment.keyType,
              fragmentNum: fragment.fragmentNum,
              description: fragment.description,
              method: "transfer",
            });

            this.io.to(`user:${fromUserId}`).emit("story:fragment-transferred", {
              fragmentId: fragment.id,
              name: fragment.name,
              keyType: fragment.keyType,
              fragmentNum: fragment.fragmentNum,
              message: `You transferred "${fragment.name}" successfully.`,
            });

            this.logger.info(
              {
                fromUserId,
                toUserId,
                fragmentId: fragment.id,
                keyType: fragment.keyType,
                fragmentNum: fragment.fragmentNum,
              },
              "Key fragment transferred: %s",
              fragment.name,
            );
          },
        });
      },
      context: "Transfer key fragment",
      logger: this.logger,
      rethrow: true,
    })() as {
      transferred: boolean;
      success: boolean;
      fragment?: any;
      message: string;
    };
  }

  /**
   * Destroy a fragment permanently: `fragment.crack`'s failure outcome.
   * A4: this was a direct keyFragment.update in fragmentCommands.
   *
   * OPEN DESIGN QUESTION — recorded, not decided here. The world holds exactly
   * TOTAL_FRAGMENTS_REQUIRED (9) fragments and checkEndgameUnlock needs a
   * player to HOLD that many. Nothing restores a bricked fragment, so the
   * first brick makes the endgame unreachable for EVERY player. The command's
   * text says "gone forever", so permanence is intended; the global lockout
   * almost certainly is not. Also unlike claim/steal/transfer, a brick emits
   * no event, so the story ledger never learns a fragment was destroyed.
   */
  async brickFragment(fragmentId: string, holderId: string): Promise<boolean> {
    // Review: `fragment.crack` reads the held fragments, rolls, THEN bricks
    // its pick — a check-then-act. Updating by id alone bricked the fragment
    // even if it had been stolen or traded in between: someone ELSE's
    // fragment destroyed by your failed roll. The holder and status are now
    // in the WHERE; false means it was no longer yours to lose.
    const r = await this.prisma.keyFragment.updateMany({
      where: { id: fragmentId, heldByUserId: holderId, status: "active" },
      data: { status: "bricked", heldByUserId: null, heldSince: null, brickedAt: new Date() },
    });
    if (r.count !== 1) return false;
    await this.updatePlayerCounters(holderId);
    // A brick emitted nothing, so the story ledger never learned a fragment
    // was destroyed (Q1).
    const f = await this.prisma.keyFragment.findUniqueOrThrow({ where: { id: fragmentId } });
    this.emit("fragment:bricked", {
      userId: holderId, fragmentId, keyType: f.keyType, fragmentNum: f.fragmentNum, name: f.name,
    });
    return true;
  }

  /**
   * Bring back every bricked fragment whose cooldown has passed — unheld, at a
   * DIFFERENT high-security server (maintainer decision Q1, 2026-10-08): a
   * non-home server of security FRAGMENT_RESPAWN_MIN_SECURITY+ that no other
   * fragment is sourced at, never the one it was lost from. The cracker still
   * loses it for good; the world stays winnable (the world holds exactly the
   * TOTAL_FRAGMENTS_REQUIRED fragments, so before this ANY brick locked the
   * endgame for every player). Run on boot and hourly.
   */
  async respawnDueFragments(
    now: Date = new Date(),
    /** Harness scoping: only these fragments, onto only these servers. */
    opts: { fragmentIds?: string[]; serverIds?: string[] } = {},
  ): Promise<number> {
    const scope = opts.fragmentIds ? { id: { in: opts.fragmentIds } } : {};
    // A fragment bricked before `brickedAt` existed has none, so its cooldown
    // would never start: stamp it now.
    await this.prisma.keyFragment.updateMany({ where: { ...scope, status: "bricked", brickedAt: null }, data: { brickedAt: now } });
    const due = await this.prisma.keyFragment.findMany({
      where: { ...scope, status: "bricked", brickedAt: { lte: new Date(now.getTime() - FRAGMENT_RESPAWN_MS) } },
      select: { id: true },
    });
    // STRANDED: an active, unheld fragment whose source server is gone — a
    // dungeon that expired, a server an admin deleted. Nothing can ever claim
    // it there, and it is not bricked, so before this nothing moved it either
    // (review 2026-10-09). No cooldown: nobody lost it.
    const unheld = await this.prisma.keyFragment.findMany({
      where: { ...scope, status: "active", heldByUserId: null, sourceType: "server" },
      select: { id: true, sourceId: true },
    });
    const existing = new Set((await this.prisma.gameServer.findMany({
      where: { id: { in: unheld.map((f) => f.sourceId) } },
      select: { id: true },
    })).map((s) => s.id));
    const stranded = unheld.filter((f) => !existing.has(f.sourceId));
    let respawned = 0;
    for (const f of [...due, ...stranded]) if (await this.respawnFragment(f.id, opts.serverIds ? { serverIds: opts.serverIds } : {})) respawned++;
    return respawned;
  }

  /**
   * Respawn ONE fragment now: a bricked one (no cooldown check —
   * respawnDueFragments applies it), or an unheld active one whose source
   * server no longer exists. `serverIds` restricts the candidate servers;
   * harnesses use it so a fixture fragment never lands on a real server.
   *
   * Candidates are PERMANENT servers only (utils/permanentServers.ts) —
   * a dungeon server is deleted when the dungeon expires, which would strand it.
   */
  async respawnFragment(fragmentId: string, opts: { serverIds?: string[] } = {}): Promise<{ serverId: string } | null> {
    const f = await this.prisma.keyFragment.findUnique({ where: { id: fragmentId } });
    if (!f) return null;
    const stranded = f.status === "active" && f.heldByUserId === null && f.sourceType === "server" &&
      !(await this.prisma.gameServer.findUnique({ where: { id: f.sourceId }, select: { id: true } }));
    if (f.status !== "bricked" && !stranded) return null;
    const taken = await this.prisma.keyFragment.findMany({
      where: { sourceType: "server", id: { not: f.id } },
      select: { sourceId: true },
    });
    const exclude = new Set([...taken.map((t) => t.sourceId), f.sourceId]);
    const candidates = (await this.prisma.gameServer.findMany({
      where: {
        AND: [
          await permanentServerWhere(this.prisma),
          { securityLevel: { gte: FRAGMENT_RESPAWN_MIN_SECURITY } },
          opts.serverIds ? { id: { in: opts.serverIds } } : {},
        ],
      },
      select: { id: true, name: true },
    })).filter((c) => !exclude.has(c.id));
    if (candidates.length === 0) {
      this.logger.warn({ fragmentId: f.id }, "Fragment respawn: no eligible server — it stays bricked until one exists");
      return null;
    }
    const target = candidates[Math.floor(Math.random() * candidates.length)]!;
    // Conditional on the state read above (bricked, or still stranded at the
    // same missing source, unheld): two instances running this respawn it once.
    const moved = await this.prisma.keyFragment.updateMany({
      where: { id: f.id, status: f.status, sourceId: f.sourceId, heldByUserId: null },
      data: { status: "active", sourceType: "server", sourceId: target.id, brickedAt: null, heldByUserId: null, heldSince: null },
    });
    if (moved.count !== 1) return null;
    this.emit("fragment:respawned", {
      fragmentId: f.id, keyType: f.keyType, fragmentNum: f.fragmentNum, name: f.name,
      fromServerId: f.sourceId, toServerId: target.id,
    });
    this.logger.info({ fragmentId: f.id, server: target.name }, "Fragment respawned at a new server");
    return { serverId: target.id };
  }

  // ── SERVER CHECK — Auto-claim fragments from server files ────────


  /**
   * Check if a server contains a key fragment and attempt to claim it
   * for the player. Returns current holder info if already claimed.
   *
   * Called when a player reads files on a server; checks whether the server
   * is the source of any key fragment.
   *
   * @param userId   - The player's user ID
   * @param serverId - The server being accessed
   * @returns Claim result if a fragment was found on this server
   */
  async checkServerFragment(
    userId: string,
    serverId: string,
  ): Promise<{
    claimed: boolean;
    fragment?: any;
    currentHolder?: string;
  }> {
    return await safeExecute({
      fn: async () => {
        const fragment = await this.prisma.keyFragment.findFirst({
          where: {
            sourceType: "server",
            sourceId: serverId,
          },
        });

        if (!fragment) {
          return { claimed: false };
        }

        return await this.claimFragment(userId, fragment.id, "server_file_read");
      },
      context: "Check server for key fragment",
      logger: this.logger,
      fallback: { claimed: false } as { claimed: boolean; fragment?: any; currentHolder?: string },
    })() as { claimed: boolean; fragment?: any; currentHolder?: string };
  }

  // ── PROGRESS — Get complete fragment progress for a player ───────

  /**
   * Retrieve the full fragment progress for a player, including all 9
   * fragments with holder information, grouped by type.
   *
   * Counts only fragments where heldByUserId === userId for the "held" count.
   *
   * @param userId - The player's user ID
   * @returns Complete fragment progress with per-type breakdowns
   */
  async getPlayerFragments(userId: string): Promise<FragmentProgress> {
    return await safeExecute({
      fn: async () => {
        const storyProgress = await this.ensureStoryProgress(userId);

        // Fetch ALL 9 fragments
        const allFragments = await this.prisma.keyFragment.findMany({
          orderBy: [{ keyType: "asc" }, { fragmentNum: "asc" }],
        });

        // Collect unique holder user IDs for username lookup
        const holderUserIds = new Set<string>();
        for (const frag of allFragments) {
          if (frag.heldByUserId) {
            holderUserIds.add(frag.heldByUserId);
          }
        }

        // Look up usernames for all holders in a single query
        const holderUsers =
          holderUserIds.size > 0
            ? await this.prisma.user.findMany({
                where: { id: { in: Array.from(holderUserIds) } },
                select: { id: true, username: true },
              })
            : [];

        const usernameMap = new Map<string, string>();
        for (const user of holderUsers) {
          usernameMap.set(user.id, user.username);
        }

        // Group fragments by type
        const grouped: Record<FragmentType, DiscoveredFragment[]> = {
          sword: [],
          key: [],
          collar: [],
        };

        let totalHeld = 0;

        for (const frag of allFragments) {
          const keyType = frag.keyType as FragmentType;
          const isHeldByPlayer = frag.heldByUserId === userId;

          if (isHeldByPlayer) {
            totalHeld++;
          }

          const discoveredFrag: DiscoveredFragment = {
            id: frag.id,
            name: frag.name,
            keyType: frag.keyType,
            fragmentNum: frag.fragmentNum,
            description: frag.description,
            heldByUsername: frag.heldByUserId
              ? (usernameMap.get(frag.heldByUserId) ?? null)
              : null,
            heldByUserId: frag.heldByUserId,
            heldSince: frag.heldSince,
            isHeldByPlayer,
          };

          if (grouped[keyType]) {
            grouped[keyType].push(discoveredFrag);
          }
        }

        return {
          sword: {
            found: grouped.sword.filter((f) => f.isHeldByPlayer).length,
            total: TOTAL_FRAGMENTS_PER_TYPE,
            fragments: grouped.sword,
          },
          key: {
            found: grouped.key.filter((f) => f.isHeldByPlayer).length,
            total: TOTAL_FRAGMENTS_PER_TYPE,
            fragments: grouped.key,
          },
          collar: {
            found: grouped.collar.filter((f) => f.isHeldByPlayer).length,
            total: TOTAL_FRAGMENTS_PER_TYPE,
            fragments: grouped.collar,
          },
          totalHeld,
          totalRequired: TOTAL_FRAGMENTS_REQUIRED,
          endgameUnlocked: storyProgress.endgameUnlocked,
          endgameChoice: storyProgress.endgameChoice,
          gameCompleted: storyProgress.gameCompleted,
        };
      },
      context: "Fetch player fragment progress",
      logger: this.logger,
      rethrow: true,
    })() as FragmentProgress;
  }

  // ── WORLD STATUS — Overview of all fragment holders ──────────────

  /**
   * Get a world-level overview of all 9 fragments and who holds them.
   *
   * @returns World fragment status with holder info for each fragment
   */
  async getWorldFragmentStatus(): Promise<WorldFragmentStatus> {
    return await safeExecute({
      fn: async () => {
        const allFragments = await this.prisma.keyFragment.findMany({
          orderBy: [{ keyType: "asc" }, { fragmentNum: "asc" }],
        });

        // Collect holder user IDs for username lookup
        const holderUserIds = new Set<string>();
        for (const frag of allFragments) {
          if (frag.heldByUserId) {
            holderUserIds.add(frag.heldByUserId);
          }
        }

        const holderUsers =
          holderUserIds.size > 0
            ? await this.prisma.user.findMany({
                where: { id: { in: Array.from(holderUserIds) } },
                select: { id: true, username: true },
              })
            : [];

        const usernameMap = new Map<string, string>();
        for (const user of holderUsers) {
          usernameMap.set(user.id, user.username);
        }

        let totalClaimed = 0;
        let totalUnclaimed = 0;

        const fragments: FragmentHolder[] = allFragments.map((frag) => {
          if (frag.heldByUserId) {
            totalClaimed++;
          } else {
            totalUnclaimed++;
          }

          return {
            fragmentId: frag.id,
            name: frag.name,
            keyType: frag.keyType as FragmentType,
            fragmentNum: frag.fragmentNum,
            heldBy: frag.heldByUserId
              ? (usernameMap.get(frag.heldByUserId) ?? null)
              : null,
            heldByUserId: frag.heldByUserId,
            heldSince: frag.heldSince,
          };
        });

        return { fragments, totalClaimed, totalUnclaimed };
      },
      context: "Fetch world fragment status",
      logger: this.logger,
      rethrow: true,
    })() as WorldFragmentStatus;
  }

  // ── ENDGAME UNLOCK — Check if the player holds all 9 fragments ──

  /**
   * Check whether a player holds all 9 fragments and, if so,
   * unlock the endgame sequence. Emits events and pushes real-time
   * notifications when the endgame is newly unlocked.
   *
   * @param userId - The player's user ID
   * @returns Whether the endgame is (now) unlocked
   */
  async checkEndgameUnlock(userId: string): Promise<boolean> {
    return await safeExecute({
      fn: async () => {
        const storyProgress = await this.prisma.storyProgress.findUnique({
          where: { userId },
        });

        if (!storyProgress) {
          return false;
        }

        // Already unlocked — nothing to do
        if (storyProgress.endgameUnlocked) {
          return true;
        }

        // Count fragments currently held by this player
        const heldCount = await this.prisma.keyFragment.count({
          where: { heldByUserId: userId },
        });

        if (heldCount < TOTAL_FRAGMENTS_REQUIRED) {
          return false;
        }

        // Unlock the endgame!
        await this.prisma.storyProgress.update({
          where: { userId },
          data: { endgameUnlocked: true },
        });

        // Emit internal event
        this.emit("endgame:unlocked", { userId });

        // Push real-time notification
        this.io.to(`user:${userId}`).emit("story:endgame-unlocked", {
          userId,
          message:
            "All fragments of AIDA have been found. The final choice awaits.",
        });

        this.logger.info(
          { userId },
          "Endgame unlocked — all 9 key fragments held by one player",
        );

        return true;
      },
      context: "Check endgame unlock",
      logger: this.logger,
      fallback: false,
    })() as boolean;
  }

  // ── ENDGAME CHOICE — Make the final decision about AIDA ──────────

  /**
   * Execute the player's final endgame choice. This is a one-time,
   * irreversible decision that determines AIDA's fate and completes the game.
   *
   * Verifies the player STILL holds all 9 fragments at decision time
   * (someone could steal between unlock and choice).
   *
   * @param userId - The player's user ID
   * @param choice - The endgame choice: "help", "expose", or "exploit"
   * @returns The endgame result with narrative text
   */
  async makeEndgameChoice(
    userId: string,
    choice: EndgameChoice,
  ): Promise<EndgameResult> {
    // Validate the choice
    if (!VALID_ENDGAME_CHOICES.includes(choice)) {
      return {
        success: false,
        message: `Invalid endgame choice: "${choice}". Must be one of: ${VALID_ENDGAME_CHOICES.join(", ")}`,
        narrative: "",
        choice,
      };
    }

    return await safeExecute({
      fn: async () => {
        const storyProgress = await this.prisma.storyProgress.findUnique({
          where: { userId },
        });

        if (!storyProgress) {
          return {
            success: false,
            message:
              "No story progress found. You must discover fragments before making a choice.",
            narrative: "",
            choice,
          };
        }

        if (!storyProgress.endgameUnlocked) {
          return {
            success: false,
            message:
              "The endgame has not been unlocked. Collect all 9 fragments first.",
            narrative: "",
            choice,
          };
        }

        if (storyProgress.endgameChoice !== null) {
          return {
            success: false,
            message: `You have already made your choice: "${storyProgress.endgameChoice}". The story is written.`,
            narrative: "",
            choice,
          };
        }

        // Verify the player STILL holds all 9 fragments
        const heldCount = await this.prisma.keyFragment.count({
          where: { heldByUserId: userId },
        });

        if (heldCount < TOTAL_FRAGMENTS_REQUIRED) {
          // Someone stole fragments between unlock and choice — revoke endgame
          await this.prisma.storyProgress.update({
            where: { userId },
            data: { endgameUnlocked: false },
          });

          return {
            success: false,
            message: `You no longer hold all 9 fragments (currently holding ${heldCount}). Someone has stolen from you. Reclaim them to proceed.`,
            narrative: "",
            choice,
          };
        }

        // Retrieve the narrative for this choice
        const narrative = ENDGAME_NARRATIVES[choice];

        // Record the choice — this is irreversible
        const now = new Date();
        await this.prisma.storyProgress.update({
          where: { userId },
          data: {
            endgameChoice: choice,
            gameCompleted: true,
            completedAt: now,
          },
        });

        // Emit internal event
        this.emit("endgame:completed", { userId, choice });

        // Push narrative to the player
        this.io.to(`user:${userId}`).emit("story:endgame-completed", {
          userId,
          choice,
          narrative,
          completedAt: now,
        });

        // Broadcast a world event — a player has completed the game.
        //
        // Moved off `game:event` onto `game:event:public` (2026-09-24). This
        // was the only remaining emitter of `game:event`, and it is a GLOBAL
        // announcement sitting on what is now the targeted channel. It also
        // sent `{message}` while eventService sent `{title, description}`, so
        // the client had grown two listeners on one event name, each unable
        // to read the other's payload.
        this.io.emit("game:event:public", {
          type: "endgame_completed",
          title: "The Endgame",
          description:
            "A player has made their final choice about AIDA. The net trembles.",
          severity: "critical",
          metadata: { choice },
          timestamp: now,
        });

        this.logger.info(
          { userId, choice },
          "Endgame completed — player chose: %s",
          choice,
        );

        return {
          success: true,
          message: "Your choice has been made. There is no going back.",
          narrative,
          choice,
        };
      },
      context: "Process endgame choice",
      logger: this.logger,
      rethrow: true,
    })() as EndgameResult;
  }

  // ── HINTS — Provide hints for undiscovered fragments ─────────────

  /**
   * Get contextual hints for fragments the player has not yet discovered.
   * Only reveals the fragment type and hint text — never the fragment number
   * or exact location.
   *
   * @param userId - The player's user ID
   * @returns Array of hints for undiscovered fragments
   */
  async getFragmentHints(
    userId: string,
  ): Promise<{ keyType: string; hint: string }[]> {
    return await safeExecute({
      fn: async () => {
        // Get all fragments in the game
        const allFragments = await this.prisma.keyFragment.findMany({
          orderBy: [{ keyType: "asc" }, { fragmentNum: "asc" }],
        });

        // Get the player's discovered fragment IDs
        const discoveries = await this.prisma.keyFragmentDiscovery.findMany({
          where: { userId },
          select: { fragmentId: true },
        });
        const discoveredIds = new Set(discoveries.map((d) => d.fragmentId));

        // Return hints for undiscovered fragments only
        return allFragments
          .filter((f) => !discoveredIds.has(f.id))
          .map((f) => ({
            keyType: f.keyType,
            hint: f.hint,
          }));
      },
      context: "Fetch fragment hints",
      logger: this.logger,
      rethrow: true,
    })() as { keyType: string; hint: string }[];
  }

  // ── PRIVATE HELPERS ──────────────────────────────────────────────

  /**
   * Shared helper for claim/steal/transfer — handles the transactional
   * ownership change pattern that all three operations share:
   *   1. Open prisma.$transaction
   *   2. findUnique the fragment
   *   3. Run caller-provided validation (guard checks)
   *   4. keyFragment.update to set heldByUserId + heldSince
   *   5. keyFragmentDiscovery.upsert
   *   6. Run caller-provided onSuccess for post-transaction side effects
   *
   * @param params.newOwnerId  - The user who will hold the fragment after this operation
   * @param params.fragmentId  - The KeyFragment record ID
   * @param params.method      - Discovery method for the keyFragmentDiscovery record
   * @param params.validate    - Called inside the transaction with the fetched fragment (or null)
   *                             and the transaction client. Return { ok: false, result } to abort
   *                             with that result, or { ok: true } to proceed with the transfer.
   * @param params.buildSuccess - Called inside the transaction after a successful update to build
   *                              the success result object (must include a `fragment` property).
   * @param params.onSuccess   - Called after a successful transaction with the updated fragment
   *                             for side effects (emit events, socket notifications, logging).
   * @returns The result from validate (on failure) or buildSuccess + onSuccess (on success)
   */
  private async changeFragmentOwnership(params: {
    newOwnerId: string;
    fragmentId: string;
    method: string;
    /**
     * D6 — who the caller's `validate` just proved holds the fragment: `null`
     * for a claim of an unheld fragment, the victim for a steal, the sender for
     * a transfer. This is the CAS comparand; the update only lands if the row
     * still looks like this.
     */
    expectedHolderId: string | null;
    /** Called inside the transaction to validate the fragment can be transferred. Return an error result to abort. */
    validate: (fragment: any, tx: any) => Promise<{ ok: true } | { ok: false; result: any }>;
    /** Called inside the transaction after a successful update to build the success result. */
    buildSuccess: (updatedFragment: any) => any;
    /** Called after a successful transaction with the updated fragment for side effects. */
    onSuccess: (fragment: any) => Promise<void>;
  }): Promise<any> {
    const { newOwnerId, fragmentId, method, expectedHolderId, validate, buildSuccess, onSuccess } = params;

    // Use interactive transaction for atomicity — prevents race conditions
    // (e.g. two players claiming the same fragment simultaneously).
    const result = await this.prisma.$transaction(async (tx) => {
      const fragment = await tx.keyFragment.findUnique({
        where: { id: fragmentId },
      });

      // Run caller-specific validation (not-found, ownership checks, etc.)
      const validation = await validate(fragment, tx);
      if (!validation.ok) {
        return { __aborted: true as const, ...validation.result };
      }

      // ── D6: conditional update, not a blind one ──────────────────────────
      // The comment that used to sit on the read above claimed "findUnique
      // inside a transaction provides serializable reads". It does not — the
      // default isolation level is READ COMMITTED and a plain SELECT takes no
      // row lock. Two players cracking the same fragment both read
      // `heldByUserId: null`, both passed validation, and both ran this update:
      // one won the row but BOTH were told `{ claimed: true }`, both got a
      // discovery record, and both had `updatePlayerCounters` inflate their
      // `StoryProgress.swordFragments` — which can unlock the endgame early.
      // Fragment contention is a DESIGNED interaction here, so this is a real
      // path, not a theoretical one.
      //
      // `updateMany` with the expected holder in the WHERE makes this a
      // compare-and-set: the row is matched and written in one statement, so
      // the loser matches 0 rows instead of overwriting the winner.
      const now = new Date();
      // `status: "active"`: a BRICKED fragment never changes hands. It has no
      // holder, so a claim's `expectedHolderId: null` matched it — reading the
      // files of its source server re-claimed a destroyed fragment, which then
      // counted toward the endgame (Q1 review, 2026-10-09).
      const written = await tx.keyFragment.updateMany({
        where: { id: fragmentId, heldByUserId: expectedHolderId, status: "active" },
        data: {
          heldByUserId: newOwnerId,
          heldSince: now,
        },
      });

      if (written.count === 0) {
        // Somebody else changed the holder between our read and our write.
        // Re-read and re-run the caller's own validation so the player gets the
        // accurate message ("currently held by X") rather than a generic error.
        const fresh = await tx.keyFragment.findUnique({ where: { id: fragmentId } });
        const recheck = await validate(fresh, tx);
        if (!recheck.ok) {
          return { __aborted: true as const, ...recheck.result };
        }
        // Validation passes against the new state but our CAS still missed —
        // treat as lost contention rather than retrying inside a transaction.
        return {
          __aborted: true as const,
          claimed: false,
          stolen: false,
          transferred: false,
          success: false,
          message: "Another operation changed this fragment first. Try again.",
        };
      }

      const updatedFragment = await tx.keyFragment.findUniqueOrThrow({
        where: { id: fragmentId },
      });

      // Create historical discovery record (idempotent via upsert)
      await tx.keyFragmentDiscovery.upsert({
        where: {
          userId_fragmentId: { userId: newOwnerId, fragmentId },
        },
        create: {
          userId: newOwnerId,
          fragmentId,
          method,
        },
        update: {},
      });

      return { __aborted: false as const, ...buildSuccess(updatedFragment) };
    });

    // If validation aborted the transaction, return the early-exit result as-is
    if (result.__aborted) {
      const { __aborted, ...earlyResult } = result;
      return earlyResult;
    }

    // Extract __aborted flag from the success result before returning
    const { __aborted, ...successResult } = result;

    // The new holder now has a discovery row, so hasFragmentAccess is true.
    this.announceFragmentAccess(newOwnerId);

    // Post-transaction side effects (notifications, counters, events)
    await onSuccess(successResult.fragment);

    return successResult;
  }

  /**
   * Recompute a player's fragment counters from the source of truth
   * (the KeyFragment table). This is IDEMPOTENT — always recomputes
   * all counters from actual holdings, never incrementally tracks.
   *
   * @param userId - The player's user ID
   */
  private async updatePlayerCounters(userId: string): Promise<void> {
    await safeExecute({
      fn: async () => {
        // Count fragments held by this user, grouped by keyType
        const holdings = await this.prisma.keyFragment.groupBy({
          by: ["keyType"],
          where: { heldByUserId: userId },
          _count: { _all: true },
        });

        // Build counts map — concrete type so .sword/.key/.collar are `number`, not `number | undefined`
        const counts = { sword: 0, key: 0, collar: 0 };

        for (const group of holdings) {
          if (group.keyType in counts) {
            counts[group.keyType as keyof typeof counts] = group._count._all;
          }
        }

        // Build the fragments array (IDs of all held fragments)
        const heldFragments = await this.prisma.keyFragment.findMany({
          where: { heldByUserId: userId },
          select: { id: true },
          orderBy: [{ keyType: "asc" }, { fragmentNum: "asc" }],
        });
        const fragmentIds = heldFragments.map((f) => f.id);

        // Upsert StoryProgress with recomputed counts
        await this.prisma.storyProgress.upsert({
          where: { userId },
          create: {
            userId,
            discoveryLevel: 0,
            swordFragments: counts.sword,
            keyFragments: counts.key,
            collarFragments: counts.collar,
            fragments: fragmentIds,
            hasContactedAIDA: false,
            aidaContactCount: 0,
            aidaTrustLevel: 0,
            endgameUnlocked: false,
            gameCompleted: false,
            lastDiscoveryAt: new Date(),
          },
          update: {
            swordFragments: counts.sword,
            keyFragments: counts.key,
            collarFragments: counts.collar,
            fragments: fragmentIds,
            lastDiscoveryAt: new Date(),
          },
        });
      },
      context: "Update player fragment counters",
      logger: this.logger,
      rethrow: true,
    })();
  }

  /**
   * Whether the fragment commands exist for this player yet: they stay hidden
   * ("Command not found") until the player has AIDA intel or a fragment
   * discovery. A4: the command module counted both with `.catch(() => 0)`,
   * so a database failure ALSO read as "Command not found" — an outage
   * disguised as a missing feature. Failures now propagate.
   */
  async hasFragmentAccess(userId: string): Promise<boolean> {
    const [intel, discoveries] = await Promise.all([
      this.prisma.intelligenceReport.count({ where: { userId, category: "aida" } }),
      this.prisma.keyFragmentDiscovery.count({ where: { userId } }),
    ]);
    return intel > 0 || discoveries > 0;
  }

  async getFragment(keyType: string, fragmentNum: number) {
    return this.prisma.keyFragment.findUnique({ where: { keyType_fragmentNum: { keyType, fragmentNum } } });
  }

  /** Active (not bricked) fragments the player holds, optionally of one type. */
  async heldActiveFragments(userId: string, keyType?: string) {
    return this.prisma.keyFragment.findMany({
      where: { heldByUserId: userId, status: "active", ...(keyType ? { keyType } : {}) },
    });
  }

  /** How far into the AIDA story the player has got (0 with no record yet). */
  async getDiscoveryLevel(userId: string): Promise<number> {
    const row = await this.prisma.storyProgress.findUnique({ where: { userId }, select: { discoveryLevel: true } });
    return row?.discoveryLevel ?? 0;
  }

  /**
   * Ensure a StoryProgress record exists for the given user.
   * Creates one with defaults if it doesn't exist yet.
   */
  private async ensureStoryProgress(userId: string) {
    return this.prisma.storyProgress.upsert({
      where: { userId },
      create: {
        userId,
        discoveryLevel: 0,
        swordFragments: 0,
        keyFragments: 0,
        collarFragments: 0,
        fragments: [],
        hasContactedAIDA: false,
        aidaContactCount: 0,
        aidaTrustLevel: 0,
        endgameUnlocked: false,
        gameCompleted: false,
      },
      update: {},
    });
  }
}
