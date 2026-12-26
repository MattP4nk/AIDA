import { injectable, inject } from "tsyringe";
import { PrismaClient } from "@prisma/client";
import { Logger } from "pino";
import { PlayerAliasInfo } from "../../../shared/types";
import {
  LOGGER,
  MISSION_INTEGRATION_SERVICE,
  PLAYER_PROGRESS_REPOSITORY,
} from "../di/tokens";
import type MissionIntegrationService from "./missionIntegration";
import type PlayerProgressRepository from "../repositories/playerProgressRepository";

const BASE_ALIAS_COST = 10000;
const REPLACEMENT_MULTIPLIER = 3;

/**
 * After a FAILED reveal roll, the same observer waits this long before trying
 * the same alias again. With no wait the 60-95% roll was just repeated until
 * it landed (code review 2026-12-26, review 12).
 */
export const REVEAL_COOLDOWN_MS = 10 * 60 * 1000;

/** An alias name: the username rule (middleware/validation.ts validateUsername). */
const ALIAS_NAME = /^[A-Za-z0-9_-]{3,20}$/;

/**
 * The key a hidden player is known by in payloads: `alias:<PlayerAlias.id>`.
 * Their User.id would undo the alias — the chat files messages under the
 * sender's id, so an aliased message landed in the thread with their real
 * name above it.
 */
export const ALIAS_KEY_PREFIX = "alias:";

/** How one player appears to another. */
export interface PublicIdentity {
  /** User.id, or `alias:<id>` while hidden from this observer. */
  id: string;
  /** Username, or the alias name. */
  name: string;
  /** Hidden from this observer: show `apparentFactionId`, not the real faction. */
  aliased: boolean;
  apparentFactionId: string | null;
}

@injectable()
export default class AliasService {
  private missionIntegration: MissionIntegrationService | null = null;
  /** `${observerId}:${PlayerAlias.id}` → when that observer may try again. In
   *  memory (a singleton): a restart forgives a wait, which is acceptable. */
  private revealCooldowns = new Map<string, number>();
  /** The reveal's random draw — a field so a harness can fix the outcome. */
  roll: () => number = Math.random;

  constructor(
    @inject("PrismaClient") private prisma: PrismaClient,
    @inject(LOGGER) private logger: Logger,
    @inject(PLAYER_PROGRESS_REPOSITORY)
    private playerProgress: PlayerProgressRepository,
    @inject(MISSION_INTEGRATION_SERVICE)
    missionIntegrationService?: MissionIntegrationService,
  ) {
    this.missionIntegration = missionIntegrationService || null;
  }

  /**
   * Create an alias for a player. Requires finding the Forger NPC first
   * (caller should validate that the player is on the correct server).
   */
  async createAlias(
    userId: string,
    aliasName: string,
    apparentFactionId?: string,
  ): Promise<{ success: boolean; message: string }> {
    // Check if player already has an alias
    const existing = await this.prisma.playerAlias.findUnique({
      where: { userId },
    });
    const cost = existing
      ? BASE_ALIAS_COST * REPLACEMENT_MULTIPLIER
      : BASE_ALIAS_COST;

    // An alias is addressed like a player (`msg <alias>`), so it follows the
    // username rule and is unique against usernames and other aliases,
    // ignoring case — or `msg` could reach the wrong person. Nor may it be the
    // handle somebody else posts under (registerForumAccount refuses the
    // reverse; review 12).
    if (!ALIAS_NAME.test(aliasName)) {
      return { success: false, message: "An alias is 3-20 letters, numbers, _ or -." };
    }
    const [aliasTaken, userTaken, handleTaken] = await Promise.all([
      this.prisma.playerAlias.findFirst({ where: { aliasName: { equals: aliasName, mode: "insensitive" }, NOT: { userId } } }),
      this.prisma.user.findFirst({ where: { username: { equals: aliasName, mode: "insensitive" } }, select: { id: true } }),
      this.prisma.forumMember.findFirst({ where: { handle: { equals: aliasName, mode: "insensitive" }, NOT: { userId } }, select: { id: true } }),
    ]);
    if (aliasTaken || userTaken || handleTaken) {
      return { success: false, message: "That alias name is already in use." };
    }

    // D4 — charge atomically. This site previously read the balance, compared
    // it in JS, then decremented in a SEPARATE statement with no transaction at
    // all (the audit called it "same pattern, no transaction"), so two
    // concurrent `alias create` commands could both pass the check and charge
    // the player twice for one alias. The balance test now lives in the WHERE
    // clause, so the decision and the write are the same statement.
    const spend = await this.playerProgress.spendCredits(userId, cost);
    if (!spend.ok) {
      return {
        success: false,
        message: `Insufficient credits. An alias costs ${cost} credits${existing ? " (replacement cost: 3x)" : ""}.`,
      };
    }

    // Track credit spending for mission objectives
    if (this.missionIntegration) {
      this.missionIntegration
        .onCreditsTransaction(userId, cost, "spent")
        .catch((err) =>
          this.logger.error(
            { err },
            "Mission integration onCreditsTransaction error",
          ),
        );
    }

    // Delete existing alias if replacing
    if (existing) {
      await this.prisma.playerAlias.delete({ where: { userId } });
    }

    // Create new alias
    await this.prisma.playerAlias.create({
      data: {
        userId,
        aliasName,
        aliasEmail: `${aliasName.toLowerCase().replace(/\s/g, ".")}@shadow.net`,
        apparentFactionId: apparentFactionId || null,
        cost,
        isActive: true,
      },
    });

    this.logger.info({ userId, aliasName, cost }, "Alias created");
    return {
      success: true,
      message: `Alias "${aliasName}" created. You are now hidden behind this identity.`,
    };
  }

  /**
   * Destroy the player's alias.
   */
  async destroyAlias(
    userId: string,
  ): Promise<{ success: boolean; message: string }> {
    const alias = await this.prisma.playerAlias.findUnique({
      where: { userId },
    });
    if (!alias) {
      return { success: false, message: "You don't have an alias." };
    }

    await this.prisma.playerAlias.delete({ where: { userId } });
    this.logger.info({ userId, aliasName: alias.aliasName }, "Alias destroyed");
    return {
      success: true,
      message: `Alias "${alias.aliasName}" has been destroyed. Your true identity is now visible.`,
    };
  }

  /**
   * Get a player's alias info (for display purposes).
   */
  async getAlias(userId: string): Promise<PlayerAliasInfo | null> {
    const alias = await this.prisma.playerAlias.findUnique({
      where: { userId },
    });
    if (!alias || !alias.isActive) return null;
    return {
      aliasName: alias.aliasName,
      apparentFactionId: alias.apparentFactionId,
      isActive: alias.isActive,
    };
  }

  /**
   * How each player appears to `observerId` — THE one rule, for the forums,
   * chat, mail, contacts and hacking traces (maintainer, 2026-12-26). Hidden
   * behind an active alias unless the observer is that player or has revealed
   * them. `observerId` null: a public surface (a world file, a forum post),
   * where nobody's reveal applies.
   *
   * It replaces getApparentIdentity, which had zero callers: aliases were sold
   * for 10000 credits ("You are now hidden behind this identity") and hid
   * nothing. Resolved when shown, so destroying an alias shows the real name
   * on old messages too — as `alias destroy` says.
   */
  async publicIdentities(userIds: readonly string[], observerId: string | null): Promise<Map<string, PublicIdentity>> {
    const ids = [...new Set(userIds.filter(Boolean))];
    const out = new Map<string, PublicIdentity>();
    if (ids.length === 0) return out;
    const [users, aliasRows] = await Promise.all([
      this.prisma.user.findMany({ where: { id: { in: ids } }, select: { id: true, username: true } }),
      this.prisma.playerAlias.findMany({ where: { userId: { in: ids }, isActive: true } }),
    ]);
    const byUser = new Map(aliasRows.map((a) => [a.userId, a]));
    for (const u of users) {
      const a = byUser.get(u.id);
      const hidden = !!a && u.id !== observerId && !(observerId && a.revealedBy.includes(observerId));
      out.set(u.id, hidden
        ? { id: `${ALIAS_KEY_PREFIX}${a.id}`, name: a.aliasName, aliased: true, apparentFactionId: a.apparentFactionId }
        : { id: u.id, name: u.username, aliased: false, apparentFactionId: null });
    }
    return out;
  }

  /** One player's identity to `observerId`; a deleted user reads "unknown". */
  async publicIdentity(userId: string, observerId: string | null): Promise<PublicIdentity> {
    return (await this.publicIdentities([userId], observerId)).get(userId)
      ?? { id: userId, name: "unknown", aliased: false, apparentFactionId: null };
  }

  /**
   * The player a typed name means: a username, or an active alias name —
   * so `msg <alias>` and a mail reply to an alias reach them. Both ignore
   * case and cannot collide: createAlias and registration check each other,
   * and a synthetic NPC account takes its id as its name when a player or an
   * alias already holds the one it wanted (aiUserIdentity).
   */
  async resolveName(name: string): Promise<{ id: string; username: string } | null> {
    const user = await this.prisma.user.findFirst({ where: { username: { equals: name, mode: "insensitive" } }, select: { id: true, username: true } });
    if (user) return user;
    const alias = await this.prisma.playerAlias.findFirst({
      where: { aliasName: { equals: name, mode: "insensitive" }, isActive: true },
      select: { user: { select: { id: true, username: true } } },
    });
    return alias?.user ?? null;
  }

  /** A User.id from a payload key: `alias:<id>` back to its player, any other id as it is. */
  async resolveKey(key: string): Promise<string | null> {
    if (!key.startsWith(ALIAS_KEY_PREFIX)) return key;
    const alias = await this.prisma.playerAlias.findFirst({ where: { id: key.slice(ALIAS_KEY_PREFIX.length), isActive: true }, select: { userId: true } });
    return alias?.userId ?? null;
  }

  /**
   * Attempt to reveal who is behind an alias, BY THE ALIAS NAME. Requires
   * forensics + socialEng; a failed roll starts REVEAL_COOLDOWN_MS.
   *
   * It took a User.id, which the command found with resolveName — so a real
   * username was accepted too, and "doesn't appear to have an alias" versus
   * "skills insufficient" told anyone, free, which players were hiding.
   * Only alias names now, and any other name gets one answer.
   */
  async attemptReveal(
    observerId: string,
    aliasName: string,
  ): Promise<{ success: boolean; message: string; realName?: string }> {
    const alias = await this.prisma.playerAlias.findFirst({
      where: { aliasName: { equals: aliasName, mode: "insensitive" }, isActive: true },
      include: { user: { select: { username: true } } },
    });

    if (!alias) {
      return { success: false, message: `No one is going by the alias "${aliasName}".` };
    }
    if (alias.userId === observerId) {
      return { success: false, message: "That alias is yours." };
    }

    if (alias.revealedBy.includes(observerId)) {
      return {
        success: false,
        message: `You already know this is ${alias.user.username}.`,
      };
    }

    const cooldownKey = `${observerId}:${alias.id}`;
    const waitUntil = this.revealCooldowns.get(cooldownKey) ?? 0;
    if (waitUntil > Date.now()) {
      // A wait kept after a SUCCESS means an overlapping attempt just revealed
      // it: say so, not "went cold" (review 16). One read, only on this path.
      const nowKnown = await this.prisma.playerAlias.findFirst({
        where: { id: alias.id, revealedBy: { has: observerId } },
        select: { id: true },
      });
      if (nowKnown) return { success: false, message: `You already know this is ${alias.user.username}.` };
      const minutes = Math.ceil((waitUntil - Date.now()) / 60000);
      return { success: false, message: `Your last lead on "${alias.aliasName}" went cold. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.` };
    }
    // Claim the wait NOW, before any await: it was written only after a failed
    // roll, so ten concurrent attempts all passed the check above and rolled
    // ten times (review 13). It is KEPT when a roll failed and when a reveal
    // was saved; every other way out releases it, a throw included — a DB
    // error after a successful roll locked the player out for ten minutes
    // with nothing saved (review 14). Kept after a success because an attempt
    // that read the alias before the save would otherwise pass the check,
    // roll again and save the reveal twice (review 15); later attempts are
    // answered by revealedBy before they reach the wait.
    const now = Date.now();
    for (const [k, until] of this.revealCooldowns) if (until <= now) this.revealCooldowns.delete(k);
    this.revealCooldowns.set(cooldownKey, now + REVEAL_COOLDOWN_MS);
    let keepWait = false;
    try {
      // Skill check: forensics + socialEng vs threshold. They are COLUMNS: this
      // read the `skills` Json, which nothing fills (default {}), so every
      // attempt scored 0/40 and no alias could ever be revealed (found
      // 2026-12-26).
      const observerProgress = await this.prisma.playerProgress.findFirst({
        where: { userId: observerId },
        select: { forensics: true, socialEng: true },
      });
      if (!observerProgress) {
        return { success: false, message: "Cannot assess your skills." };
      }

      const forensics = observerProgress.forensics;
      const socialEng = observerProgress.socialEng;
      const combinedSkill = forensics + socialEng;
      const threshold = 40; // Combined skill needed to reveal

      if (combinedSkill < threshold) {
        return {
          success: false,
          message: `Your investigation skills are insufficient. (forensics + socialEng: ${combinedSkill}/${threshold})`,
        };
      }

      // Random element: 60% base chance + skill bonus
      const chance = Math.min(0.95, 0.6 + (combinedSkill - threshold) * 0.01);
      if (this.roll() > chance) {
        keepWait = true;
        return {
          success: false,
          message: `Your investigation didn't uncover anything this time. Try again in ${REVEAL_COOLDOWN_MS / 60000} minutes.`,
        };
      }

      // Reveal successful. The write refuses a second copy itself — the wait
      // is in memory and per process; the database is the one owner (review 16).
      await this.prisma.playerAlias.updateMany({
        where: { id: alias.id, NOT: { revealedBy: { has: observerId } } },
        data: { revealedBy: { push: observerId } },
      });
      keepWait = true;

      this.logger.info(
        { observerId, targetUserId: alias.userId, aliasName: alias.aliasName },
        "Alias revealed",
      );
      return {
        success: true,
        message: `Investigation complete! "${alias.aliasName}" is actually ${alias.user.username}.`,
        realName: alias.user.username,
      };
    } finally {
      if (!keepWait) this.revealCooldowns.delete(cooldownKey);
    }
  }
}
