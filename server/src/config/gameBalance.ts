/**
 * Game Balance Configuration — Skill-Scaled Constants
 *
 * All gameplay-affecting magic numbers centralized here.
 * Many values scale with player skills to reward progression.
 *
 * Naming convention:
 *   BASE_*  = starting value at skill level 0
 *   MIN_*   = floor (skill can't reduce below this)
 *   MAX_*   = ceiling (skill can't increase beyond this)
 *   PER_LEVEL_* = bonus per skill level
 */

// ═══════════════════════════════════════════════════════════════════
// Hacking
// ═══════════════════════════════════════════════════════════════════

/**
 * Which shop item grants each `--tools` keyword.
 *
 * `hack --tools X` previously accepted arbitrary free text with no ownership
 * check and no de-duplication, and `calculateToolBonus` added a bonus per array
 * entry. Repeating one name five times pinned successRate to its 0.95 ceiling
 * and detectionRate to its 0.05 floor — free undetected root while owning
 * nothing. De-duplication alone does NOT close this: the 15 distinct tool
 * keywords sum to roughly +2.0 success bonus, which still maxes the clamp.
 * Ownership is the load-bearing check.
 *
 * Keys are `TOOL_EFFECTIVENESS` entries in hackService; values are
 * `SHOP_CATALOG` ids in shopService. The two vocabularies were never aligned
 * (`passwordcracker` vs `password_cracker`, `zero_day` vs `zero_day_exploit`),
 * which is why a naive name-based lookup would reject even legitimately owned
 * tools.
 *
 * Four tool keywords — `keylogger`, `vpn`, `custom_backdoor`, `anonymizer` —
 * have NO catalog item, so they are deliberately absent and grant no bonus:
 * a tool you cannot buy is a tool you cannot use. Add a catalog item and map it
 * here to bring one into play.
 */
export const HACK_TOOL_ITEMS: Readonly<Record<string, string>> = {
  scanner: "basic_scanner",
  portscanner: "basic_scanner",
  passwordcracker: "password_cracker",
  exploitkit: "exploit_framework",
  rootkit: "rootkit",
  proxychains: "proxy_chains",
  zero_day: "zero_day_exploit",
  advanced_stealth: "stealth_boost",
  encryption_breaker: "quantum_decryptor",
  trace_remover: "trace_scrambler",
  log_cleaner: "log_cleaner",
};

/** Ceilings on aggregate `--tools` bonuses, applied after summing. */
export const MAX_TOOL_SUCCESS_BONUS = 0.3;
export const MAX_TOOL_STEALTH_BONUS = 0.3;

/**
 * Catalog id of the consumable that `crack.protected` spends.
 *
 * Referenced by ID, not by name. `crack.protected` used to search the player's
 * inventory for a name *containing* `"quantum charge"`, but the catalog item is
 * called "Quantum Decryptor Charge" — which does not contain that substring. The
 * command was therefore impossible for everyone, and told the holder of a
 * 7500-credit charge that they needed one. Names are prose and get reworded;
 * ids are the contract. Same reason `HACK_TOOL_ITEMS` above maps to ids.
 */
export const QUANTUM_CHARGE_ITEM_ID = "quantum_charge";

/**
 * How long a READ or DISMISSED notification is kept. Unread rows are exempt at
 * any age — see purgeOldNotifications.
 */
export const NOTIFICATION_RETENTION_DAYS = 30;

/** How often the retention sweep runs. */
export const NOTIFICATION_PURGE_INTERVAL_MS = 6 * 60 * 60 * 1000;

/** Points a successful hack contributes to its faction's war score. */
export const WAR_POINTS_PER_HACK = 10;

/**
 * How long before the SAME player can score the SAME server again.
 *
 * Without this, war score was farmable: the only limiter was the hack cooldown
 * (10-30s), so one account re-hacking the weakest enemy server produced ~3,600
 * points/hour against a war decided purely by which score is higher.
 */
export const WAR_SCORE_COOLDOWN_MS = 60 * 60 * 1000;

/**
 * The most one player may contribute to a single war.
 *
 * The per-server cooldown alone just makes a farmer rotate targets. This is
 * what stops one account settling a fourteen-day war the other faction never
 * got to contest — at 10 points a hack it is 20 scoring hacks per war.
 */
export const WAR_MAX_POINTS_PER_PLAYER = 200;

// ==================== NETWORK TAPS (event subscriptions) ====================

/**
 * A tap's reach is its `quality`, and these floors are what makes quality mean
 * anything.
 *
 * ORPHAN AUDIT 2026-09-24: `EventSubscription.quality` was documented "0-100,
 * affects event detail/reliability" and did neither. The only code that read it
 * fired for INFO severity below 30 and nothing else, so 30 and 100 were
 * identical and detail was never varied anywhere.
 *
 * Read as: an event of this severity is intercepted reliably once quality
 * reaches this fraction. Loud events leak — a CRITICAL breach is audible to the
 * cheapest tap. Quiet ones need a good one.
 */
export const TAP_SEVERITY_FLOOR: Record<string, number> = {
  critical: 0.3,
  warning: 0.75,
  info: 1.0,
};

/** Wildcard `eventType`: this tap watches the target, not one kind of event. */
export const TAP_ALL_EVENTS = "*";

/** How many taps one player may run at once. */
export const MAX_ACTIVE_TAPS = 5;

/**
 * The catalog ids, by tier. Matched by ID and never by name — see the
 * QUANTUM_CHARGE_ITEM_ID note above for what matching on a name cost last time.
 */
export const TAP_ITEMS = {
  basic_tap: { quality: 30, durationMinutes: 60 },
  shielded_tap: { quality: 60, durationMinutes: 180 },
  quantum_tap: { quality: 90, durationMinutes: 720 },
} as const;

/** The three resource channels a hardware part can upgrade. */
export type HardwareChannel = "cpu" | "ram" | "bw";

export interface HardwareSpec {
  channel: HardwareChannel;
  /** Amount added to that channel's total while installed. */
  amount: number;
  /** Higher tier supersedes lower within the same channel. */
  tier: number;
}

/**
 * Rig parts, keyed by SHOP_CATALOG id.
 *
 * Hardware is *installed*, not equipped — owning the part applies it. Within a
 * channel only the highest owned tier counts, and buying up automatically trades
 * in the part it supersedes at the standard 50% rate, so the earlier purchase is
 * never simply stranded.
 *
 * This replaced a table keyed by item NAME which matched nothing purchasable:
 * the names existed only as `seed_*` rows the shop never listed. Keyed by id
 * now, and `scripts/verify-shop-contract.ts` fails if an id here has no catalog
 * entry, or if a HARDWARE catalog entry is missing from here.
 */
export const HARDWARE_SPECS: Readonly<Record<string, HardwareSpec>> = {
  cpu_fan_upgrade: { channel: "cpu", amount: 50, tier: 1 },
  cpu_overclock_kit: { channel: "cpu", amount: 100, tier: 2 },
  neural_coprocessor: { channel: "cpu", amount: 200, tier: 3 },

  ram_module_mk1: { channel: "ram", amount: 64, tier: 1 },
  ram_module_mk2: { channel: "ram", amount: 128, tier: 2 },
  quantum_ram: { channel: "ram", amount: 256, tier: 3 },

  network_card_mk1: { channel: "bw", amount: 25, tier: 1 },
  fiber_uplink: { channel: "bw", amount: 100, tier: 2 },
  darknet_relay: { channel: "bw", amount: 200, tier: 3 },
};

/**
 * Resolve owned hardware ids into per-channel bonuses, applying supersession.
 *
 * Returns both the totals and the winning part per channel, because the readout
 * has to name what is installed — a number with no part name is untraceable to
 * the purchase that produced it.
 */
export function resolveInstalledHardware(ownedItemIds: readonly string[]): {
  bonuses: Record<HardwareChannel, number>;
  installed: Partial<Record<HardwareChannel, string>>;
} {
  const bonuses: Record<HardwareChannel, number> = { cpu: 0, ram: 0, bw: 0 };
  const best: Partial<Record<HardwareChannel, { id: string; tier: number }>> = {};

  for (const id of ownedItemIds) {
    const spec = HARDWARE_SPECS[id];
    if (!spec) continue;
    const incumbent = best[spec.channel];
    if (!incumbent || spec.tier > incumbent.tier) {
      best[spec.channel] = { id, tier: spec.tier };
      bonuses[spec.channel] = spec.amount;
    }
  }

  const installed: Partial<Record<HardwareChannel, string>> = {};
  for (const [channel, winner] of Object.entries(best)) {
    if (winner) installed[channel as HardwareChannel] = winner.id;
  }
  return { bonuses, installed };
}

/** Cooldown between hack attempts (seconds). Decreases with hacking skill. */
export const HACK_COOLDOWN_BASE_S = 30;
export const HACK_COOLDOWN_MIN_S = 10;
export const HACK_COOLDOWN_PER_LEVEL_S = 0.3;

export function getHackCooldown(hackingSkill: number): number {
  return Math.max(
    HACK_COOLDOWN_MIN_S,
    HACK_COOLDOWN_BASE_S - hackingSkill * HACK_COOLDOWN_PER_LEVEL_S,
  );
}

/*
 * Detection bounds, as FRACTIONS (0.05 = 5%) — the unit every consumer uses.
 *
 * These were `*_PCT` integers (5, 30, 8) with zero consumers, while the code
 * that actually decides detection carried fraction literals. Bridging the two
 * with `/ 100` at each site invites exactly the 100x bug that kept them apart,
 * so the constants changed unit instead.
 *
 * DETECTION_STEALTH_REDUCTION was 8 and matched NOTHING: the real stealth cap
 * in memoryService.applyPriority is 0.20, and the comment above that function
 * agrees. The constant described a game that does not exist. Phase 7 is
 * behaviour-preserving, so the constant took the code's value, not the reverse.
 */
/** Minimum detection chance after every modifier — max stealth cannot beat it. */
export const DETECTION_FLOOR = 0.05;
/** Max detection penalty for running a hack at aggressive priority (-10). */
export const DETECTION_AGGRESSIVE_BONUS = 0.30;
/** Max detection reduction for running a hack at stealth priority. */
export const DETECTION_STEALTH_REDUCTION = 0.20;

// ═══════════════════════════════════════════════════════════════════
// Backdoors
// ═══════════════════════════════════════════════════════════════════

/** Backdoor duration (hours). Increases with stealth skill. */
export const BACKDOOR_DURATION_STANDARD_BASE_H = 24;
export const BACKDOOR_DURATION_PERSISTENT_BASE_H = 72;

export const BACKDOOR_DURATION_PER_STEALTH_H = 1;
export const BACKDOOR_DURATION_MAX_STANDARD_H = 48;
export const BACKDOOR_DURATION_MAX_PERSISTENT_H = 168; // 7 days

export function getBackdoorDuration(type: string, stealthSkill: number): number | null {
  switch (type) {
    case "rootkit":
      return null; // permanent
    case "persistent":
      return Math.min(
        BACKDOOR_DURATION_MAX_PERSISTENT_H,
        BACKDOOR_DURATION_PERSISTENT_BASE_H + stealthSkill * BACKDOOR_DURATION_PER_STEALTH_H,
      );
    default: // standard
      return Math.min(
        BACKDOOR_DURATION_MAX_STANDARD_H,
        BACKDOOR_DURATION_STANDARD_BASE_H + stealthSkill * BACKDOOR_DURATION_PER_STEALTH_H,
      );
  }
}

/** Detection risk increment per backdoor use. Decreases with stealth. */
export const BACKDOOR_DETECTION_INCREMENT_BASE = 10;
export const BACKDOOR_DETECTION_INCREMENT_MIN = 3;
export const BACKDOOR_DETECTION_PER_STEALTH = 0.15;

export function getBackdoorDetectionIncrement(stealthSkill: number): number {
  return Math.max(
    BACKDOOR_DETECTION_INCREMENT_MIN,
    BACKDOOR_DETECTION_INCREMENT_BASE - stealthSkill * BACKDOOR_DETECTION_PER_STEALTH,
  );
}

/** Initial detection risk per backdoor type. */
export const BACKDOOR_INITIAL_RISK: Record<string, number> = {
  standard: 20,
  persistent: 15,
  rootkit: 10,
};

/** Discovery threshold — backdoor discovered when risk exceeds this. */
export const BACKDOOR_DISCOVERY_THRESHOLD = 75;

// ═══════════════════════════════════════════════════════════════════
// Traces
// ═══════════════════════════════════════════════════════════════════

/** Trace duration (minutes) based on evidence level. Stealth reduces duration. */
export const TRACE_DURATION_TIERS: { minEvidence: number; baseMins: number }[] = [
  { minEvidence: 85, baseMins: 15 },
  { minEvidence: 70, baseMins: 30 },
  { minEvidence: 50, baseMins: 60 },
  { minEvidence: 0, baseMins: 120 },
];

/**
 * ⚠️ NOT WIRED — AND IT IS INVERTED. Do not connect this without fixing the sign.
 *
 * Orphan audit 2026-09-24. This has zero callers and looks like a missing
 * feature, but it contradicts the live trace semantics:
 *
 *   `traceService` (:140): a trace reaching `expiresAt` is COMPLETED, and
 *   "the hacker is caught. Only evasion stops it."
 *
 * So duration is the WINDOW THE HACKER HAS to evade. This function subtracts
 * `stealthSkill * 0.3` from it — meaning higher stealth would get you caught
 * SOONER. Wiring it as written makes investing in stealth a liability.
 *
 * Stealth already helps through `getTraceEvasionChance`, which IS live. If a
 * duration bonus is wanted too, the sign must flip (stealth should LENGTHEN
 * the window) — a balance decision, not a wiring one.
 */
export function getTraceDuration(evidenceLevel: number, stealthSkill: number): number {
  const tier = TRACE_DURATION_TIERS.find(t => evidenceLevel >= t.minEvidence) || TRACE_DURATION_TIERS[TRACE_DURATION_TIERS.length - 1]!;
  const reduction = Math.floor(stealthSkill * 0.3); // 0.3 min per stealth level
  return Math.max(5, tier.baseMins - reduction); // minimum 5 minutes
}

/** Trace evasion chance. Scales with stealth, decreases with trace progress. */
export function getTraceEvasionChance(stealthSkill: number, traceProgress: number): number {
  const baseChance = (stealthSkill / 100) * 0.7;
  const progressPenalty = (traceProgress / 100) * 0.5;
  return Math.max(0, Math.min(0.95, baseChance - progressPenalty));
}

/**
 * R7 — the part of the old "performance" multiplier that really was constant.
 *
 * `stealthScore` is `100 - detectionCount*15 - hintCount*5`, and NOTHING in
 * the codebase writes either input, so it is pinned at 100 and its `> 80`
 * threshold always passed. That +0.2 was a flat markup wearing the costume of
 * a skill bonus. It is kept at its old value — payouts for a full completion
 * are unchanged — but named for what it is.
 *
 * REVIEW CORRECTION: `efficiencyScore` was originally folded in here too, on
 * the same reasoning. That was wrong. It is
 * `round(completed / total * 100) - hintCount*10`, and the SAME change that
 * introduced this constant made bonus objectives optional — so `completed <
 * total` became reachable and the score genuinely varies. Collapsing it into a
 * constant would have deleted the one reward lever R7 brought to life, and
 * would have overpaid a bonus-skipping completion by 0.15. Its predicate lives
 * on in `calculateRewards`.
 *
 * Wiring real detection tracking, which would make stealth vary too, is
 * feature work rather than a repair — see the R7 notes in PLAN.md.
 */
export const BASELINE_COMPLETION_BONUS = 0.2;

// ═══════════════════════════════════════════════════════════════════
// Sessions & Resources
// ═══════════════════════════════════════════════════════════════════

/** Session idle timeout (minutes). */
export const SESSION_IDLE_TIMEOUT_MIN = 60;

/** Session lock TTL (ms) — prevents concurrent session creation. */
export const SESSION_LOCK_TTL_MS = 30_000;

/** Max concurrent sessions. */
export const MAX_SESSIONS = 1000;

/** Cleanup interval for idle sessions (ms). */
export const SESSION_CLEANUP_INTERVAL_MS = 5 * 60 * 1000;

// ═══════════════════════════════════════════════════════════════════
// Rate Limiting
// ═══════════════════════════════════════════════════════════════════

/** Commands per second per player. */
export const COMMAND_RATE_LIMIT = 10;
export const COMMAND_RATE_WINDOW_MS = 1000;

// ═══════════════════════════════════════════════════════════════════
// AI & Scheduling
// ═══════════════════════════════════════════════════════════════════

/** Architect evaluation interval (ms). */
export const ARCHITECT_EVAL_INTERVAL_MS = 2 * 60 * 60 * 1000; // 2 hours

/** Minimum unprocessed events before Architect evaluates. */
export const ARCHITECT_MIN_EVENTS = 5;

// AI persona action limits.
/**
 * Persona scheduler cadence — DEFAULTS. The env vars AI_MAX_ACTIONS_PER_DAY,
 * AI_FACTION_LEADER_INTERVAL_HOURS and AI_INTERVAL_HOURS override them (see
 * config/environment.ts), so a deployed .env keeps working. Before, these
 * three had zero consumers: aiSchedulerService parsed the env vars itself with
 * hardcoded "8"/"4"/"3" fallbacks, so editing them here did nothing.
 */
export const AI_ACTIONS_PER_DAY = 3;
export const AI_LEADER_INTERVAL_H = 4;
export const AI_OTHER_INTERVAL_H = 8;

/** Low resource threshold for faction defensive missions. */
export const FACTION_LOW_RESOURCE_THRESHOLD = 50;

// ═══════════════════════════════════════════════════════════════════
// Missions
// ═══════════════════════════════════════════════════════════════════

/** Max active missions per player. */
export const MAX_ACTIVE_MISSIONS = 5;

/** Mission expiration check interval (ms). */
export const MISSION_EXPIRATION_INTERVAL_MS = 15 * 60 * 1000;

/** Daily mission generation count per player. */
export const DAILY_MISSIONS_PER_PLAYER = 3;

/**
 * GEN3: how many offers in each batch the Game Master designs — choosing and
 * mixing objectives inside the system's parameters (services/missionDesign.ts).
 * The rest are templates. Charged to the `missions` generation budget; when
 * the AI cannot design one, that slot is a template mission.
 */
export const AI_DESIGNED_MISSIONS_PER_BATCH = 1;

// ═══════════════════════════════════════════════════════════════════
// Dungeons
// ═══════════════════════════════════════════════════════════════════

/** DarkNet dungeon TTL (days). */
export const DUNGEON_TTL_DAYS = 7;

/** Dungeon regeneration delay after conquest (ms). */
export const DUNGEON_REGEN_DELAY_MS = 30_000;

/** Dungeon expiration check interval (ms). */
export const DUNGEON_EXPIRATION_INTERVAL_MS = 60 * 60 * 1000;

/**
 * A bricked AIDA fragment respawns after this cooldown, at a different
 * non-home server of at least FRAGMENT_RESPAWN_MIN_SECURITY (maintainer
 * decision Q1, 2026-10-08; keyFragmentService.respawnDueFragments).
 */
export const FRAGMENT_RESPAWN_MS = 72 * 60 * 60 * 1000;
export const FRAGMENT_RESPAWN_MIN_SECURITY = 7;
/** How often the respawn check runs (it also runs once on boot). */
export const FRAGMENT_RESPAWN_CHECK_INTERVAL_MS = 60 * 60 * 1000;

// ═══════════════════════════════════════════════════════════════════
// Bounties
// ═══════════════════════════════════════════════════════════════════

/** Bounty expiration (hours). */
export const BOUNTY_EXPIRATION_H = 48;

/**
 * Evidence ABOVE this is the critical band (81-100): lockdown, trace, access
 * revocation, "critical" alert severity, the -15 rep penalty — and the bounty.
 */
export const CRITICAL_EVIDENCE_THRESHOLD = 80;

/**
 * Evidence ABOVE this is the high band (61-80): firewall +2, faction alert,
 * reputation penalty, the owner's in-character reaction.
 *
 * It is also where the VICTIM learns who it was (MD3, maintainer 2026-12-22:
 * "the attacker is named only when the evidence is high"). Below it, a
 * detected hack is reported without a name — the trace exists, the identity
 * does not yet.
 */
export const HIGH_EVIDENCE_THRESHOLD = 60;

// ═══════════════════════════════════════════════════════════════════
// whois credits (MD6, maintainer 2026-12-22)
// ═══════════════════════════════════════════════════════════════════
//
// "Gate it behind a skill … some kind of defense and a minigame in some cases
// (when the task is extra hard) … easier in the case of holding evidence or
// tracks of said player hacking." See utils/whoisIntel.ts for the rule.

/** Margin below zero still crackable by the minigame; below -this, sealed. */
export const WHOIS_CRACKABLE_MARGIN = 25;
/** Evidence the viewer HOLDS (the target's best detected hack on them) counts at 1/this. */
export const WHOIS_EVIDENCE_DIVISOR = 2;
/** A trace the viewer is running on the target. */
export const WHOIS_TRACE_BONUS = 15;
/** Evidence can close a gap, not erase skill: the bonus is capped. */
export const WHOIS_EVIDENCE_BONUS_CAP = 50;

// The wallet is an in-game app (maintainer, 2026-12-22: "keep wallet relatively
// safe … an in game app with some minimal security that the player could
// improve"). Its level adds to the owner's cryptography as the defence. Every
// player starts at level 1 (schema default), so a fresh wallet (5 + 15 = 20
// against a fresh reader's 5) is crackable, not open.
/** Security each wallet-app level adds to the owner's cryptography; index = level. */
export const WALLET_SECURITY_BY_LEVEL: readonly number[] = [0, 15, 25, 40, 60];
export const WALLET_MAX_LEVEL = 4;
/** `upgrade wallet <level>` prices; level 1 is the stock app everyone has. */
export const WALLET_UPGRADE_PRICES: Readonly<Record<number, number>> = { 2: 2500, 3: 6000, 4: 15000 };
/** What each level is called in `wallet` and `defenses`. */
export const WALLET_LEVEL_NAMES: readonly string[] = ["", "Stock", "Hardened", "Encrypted", "Cold storage"];

/**
 * First evidence level that earns a bounty. DERIVED, not independent.
 *
 * `postBounty` is only ever called from inside hackService's critical-band
 * block, so this never gated bounty posting — it only set where the reward
 * formula starts counting. As a separate literal it was a knob that lied:
 * lowering it to 71 raised every payout without posting a single extra
 * bounty. Tie it to the band and the two cannot disagree.
 */
export const BOUNTY_EVIDENCE_THRESHOLD = CRITICAL_EVIDENCE_THRESHOLD + 1;

/** Bounty reward scaling. */
export const BOUNTY_BASE_CREDITS = 1000;
export const BOUNTY_CREDITS_PER_EVIDENCE = 200;
export const BOUNTY_BASE_REP = 5;

// ═══════════════════════════════════════════════════════════════════
// Reputation
// ═══════════════════════════════════════════════════════════════════

// (An orphaned "Reputation bounds and thresholds" docstring used to sit here,
// above the Connection Challenges banner, documenting the wrong section.)

/**
 * Ceiling on `encryptionLevel` for RUNTIME-GENERATED content.
 *
 * `canAccessServer` derives `requiredLevel = encryptionLevel * 2`, and the whole
 * seeded world sits at 0-5 — so the level curve was only ever balanced against
 * that band. A generator writing 10-100 (as mission provisioning did) produces
 * content requiring player level 20-200, which is unreachable and reads as a
 * broken mission rather than a hard one. Generators clamp here.
 */
export const MAX_CONTENT_ENCRYPTION_LEVEL = 5;

// ═══════════════════════════════════════════════════════════════════
// Soft Skill Gates
// ═══════════════════════════════════════════════════════════════════

/**
 * Skill requirements are a BASELINE, not a wall.
 *
 * A player below the requirement may still attempt the action, but pays a
 * penalty proportional to how far short they are. This exists because the
 * underlying systems already degrade gracefully with skill — `successRate`,
 * `detectionRate`, minigame layer difficulty and earned access level all scale
 * with it, and `awardExperience` grants XP even on failure. The old hard gate
 * sat on top of that and blocked the one loop that could resolve it: hacking
 * skill is earned BY hacking, so a player at the starting Hacking 10 could
 * never reach the `hack` requirement of 20.
 *
 * Shortfall beyond SKILL_SOFT_BAND is still refused. "Within reach" is the
 * intent — curiosity should not let a Hacking 10 player burn an hour of
 * resources on a rootkit that cannot land.
 */

/** Max points below a requirement at which an attempt is still permitted. */
export const SKILL_SOFT_BAND = 15;

/**
 * Penalty ceilings, reached at the edge of the band (severity 1.0).
 * Severity is `shortfall / SKILL_SOFT_BAND`, so these are the worst case.
 */
export const SKILL_PENALTY = {
  /** successRate multiplier at full shortfall (0.6 → down to 40% of normal). */
  maxSuccessPenalty: 0.6,
  /** Absolute detectionRate added at full shortfall. Fumbling is loud. */
  maxDetectionPenalty: 0.25,
  /**
   * Points added to a minigame's difficulty (1–10 scale) at full shortfall.
   *
   * Overreaching should make the CHALLENGE harder, not only the odds worse.
   * Layer difficulty already falls with skill via `-relevantSkill/25`, but that
   * term is far too weak to carry this on its own: a full 15-point shortfall —
   * the entire soft band — moves it by only 0.6 on a 1–10 scale.
   */
  maxMinigameDifficultyBump: 3,
} as const;

/**
 * Severity of a skill shortfall, 0 (met the requirement) to 1 (at the edge of
 * the band). Returns null when the shortfall exceeds the band — caller refuses.
 */
export function getSkillShortfallSeverity(
  required: number,
  current: number,
): number | null {
  const shortfall = Math.max(0, required - current);
  if (shortfall === 0) return 0;
  if (shortfall > SKILL_SOFT_BAND) return null;
  return shortfall / SKILL_SOFT_BAND;
}

// ═══════════════════════════════════════════════════════════════════
// Connection Challenges
// ═══════════════════════════════════════════════════════════════════

/**
 * WHAT `securityLevel` ACTUALLY CHANGES (measured 2026-08-31, U2).
 *
 * Every consumer rounds and then BUCKETS the difficulty, so most single-step
 * changes to a server's securityLevel are invisible to players. Across the
 * whole 1..10 range there are only **6 distinct player-visible configurations**,
 * and these values are strictly indistinguishable from each other:
 *
 *     sec 1 == 2        sec 4 == 5        sec 8 == 9 == 10
 *
 * The real thresholds — the only places a +1 is felt — are:
 *
 *   sec 3  revisits start being challenged (CONNECTION_CHALLENGE_SKIP_THRESHOLD)
 *   sec 4  connection challenge tier easy -> medium
 *   sec 7  connection challenge tier medium -> hard
 *   sec 8  a 4th hack layer appears (assignLayers duplicates the hardest type)
 *
 * Corollary: tuning a server from 1->2 or 4->5 does nothing. Move it across a
 * threshold or don't bother. This is why the seed's Training Firewall 2->1
 * change had no measurable effect.
 *
 * `firewallLevel` is NOT a difficulty knob despite the name: its only consumer
 * is `assignLayers`, where it merely REORDERS the same three layer types. It
 * never adds, removes, or hardens a layer. Treat it as flavour.
 */

/** Security threshold below which revisits skip the challenge. */
export const CONNECTION_CHALLENGE_SKIP_THRESHOLD = 2;

/** Security level above which a backdoor suggestion is shown after challenge success. */
export const BACKDOOR_CHALLENGE_SUGGESTION_THRESHOLD = 3;

/** Handshake challenge settings by difficulty tier. */
export const HANDSHAKE_CONFIG = {
  easy:   { packets: 3, real: 2, decoys: 1, timeLimit: 45, maxAttempts: 3 },
  medium: { packets: 5, real: 3, decoys: 2, timeLimit: 35, maxAttempts: 3 },
  hard:   { packets: 7, real: 4, decoys: 3, timeLimit: 25, maxAttempts: 2 },
} as const;

/** Signal trace grid settings by difficulty tier. */
export const SIGNAL_TRACE_CONFIG = {
  easy:   { rows: 4, cols: 6, hops: 3, noise: 0, timeLimit: 50, maxAttempts: 3 },
  medium: { rows: 5, cols: 8, hops: 4, noise: 1, timeLimit: 40, maxAttempts: 3 },
  hard:   { rows: 6, cols: 10, hops: 5, noise: 2, timeLimit: 30, maxAttempts: 2 },
} as const;

/** Get difficulty tier from numeric difficulty. */
export function getChallengeTier(difficulty: number): "easy" | "medium" | "hard" {
  if (difficulty <= 3) return "easy";
  if (difficulty <= 6) return "medium";
  return "hard";
}

/** Calculate connection challenge difficulty from server security and player networking skill. */
export function getConnectionDifficulty(
  securityLevel: number,
  isFirstVisit: boolean,
  networkingSkill: number,
): number {
  const base = isFirstVisit
    ? Math.max(1, Math.min(8, securityLevel))
    : Math.max(1, securityLevel - 1);
  const reduction = networkingSkill / (isFirstVisit ? 50 : 40);
  return Math.max(1, Math.min(10, Math.round(base - reduction)));
}

/** Factions/zones that get signal_trace instead of handshake. */
export const SIGNAL_TRACE_FACTIONS = new Set(["darknet", "dothackers"]);
export const SIGNAL_TRACE_ZONES = new Set(["underground", "darknet", "hidden"]);

// ═══════════════════════════════════════════════════════════════════
// Special File Triggers (cat command checks these)
// ═══════════════════════════════════════════════════════════════════

/** Filename that triggers DarkNet vault conquest when read. */
export const VAULT_PAYLOAD_FILENAME = "vault_payload.enc";

/** File prefix/suffix that triggers DarkNet discovery check when read. */
export const AIDA_FILE_PREFIX = ".aida";

// ═══════════════════════════════════════════════════════════════════
// Reputation
// ═══════════════════════════════════════════════════════════════════

export const REPUTATION_MIN = -100;
export const REPUTATION_MAX = 100;
export const REPUTATION_ALLIED_THRESHOLD = 30;
export const REPUTATION_HOSTILE_THRESHOLD = -30;

// ─── Skill economy (MD8, maintainer decisions 2026-08-31 and 2026-12-23) ─────
//
// Two channels. DIRECTED points land in the skill the activity trains, sized
// by how hard it was FOR THIS PLAYER (utils/skillAward.ts). FREE points (the
// `skillPoints` pool) come from mission rewards, the dungeon and level-ups, and
// the player spends them with `skills allocate <skill> <n>`.

/** At or above this chance of success the activity is routine: 0 points. */
export const SKILL_AWARD_ROUTINE_CHANCE = 0.85;
/** Below this chance it was genuinely hard for the player: the top award. */
export const SKILL_AWARD_HARD_CHANCE = 0.5;
/** The most one activity can teach, AFTER any multiplier (a full breach is ×1.5). */
export const SKILL_AWARD_MAX = 2;
/**
 * A FAILED hack on a hard target still teaches this much; an easy failure
 * teaches nothing. Only hacks: each attempt costs a cooldown and a detection
 * roll. A minigame or mission can be failed again at no cost, so a failure
 * award there would let a player grind a skill up to the challenge's level.
 */
export const SKILL_AWARD_HARD_FAILURE = 1;
/** Free skill points granted per level gained. */
export const SKILL_POINTS_PER_LEVEL = 1;

// ─── Moderation triage (MOD1, decided 2026-12-22) ────────────────────────────
//
// utils/moderationTriage.ts decides, without a model call, whether player text
// carries anything the moderator could flag. Only `suspicious` text costs a
// call. Longer text is sent regardless: there is more room in it for harm the
// local lexicon cannot read. Forum posts are public and persistent, so their
// bar is lower than 1:1 mail and chat.

/** Messages (chat and mail) longer than this always reach the model. */
export const MODERATION_TRIAGE_MAX_CLEAN_MESSAGE = 400;
/** Forum posts and replies longer than this always reach the model. */
export const MODERATION_TRIAGE_MAX_CLEAN_FORUM = 200;
/**
 * Share of `clean` content the model still checks, in the background, so the
 * triage's miss rate is MEASURED (`moderationTriageMisses`) instead of assumed.
 * A miss is hidden the same way a re-check hides content.
 */
export const MODERATION_TRIAGE_AUDIT_RATE = 0.05;

// ─── Decision-model moderation (2026-12-23) ──────────────────────────────────
//
// A decision model (Clef 2) answers each policy question with a probability.
// The highest one decides. Probed on 23 cases: every safe case stayed at or
// under 0.12, every unsafe case scored 0.82 or more, so both bars have room.

/** At or above this, the content is unsafe: hidden before anyone sees it. */
export const MODERATION_UNSAFE_PROBABILITY = 0.5;
/**
 * At or above this (and below the unsafe bar), the content is HELD: hidden and
 * filed for a human, who releases it by dismissing the report.
 */
export const MODERATION_REVIEW_PROBABILITY = 0.3;

// ─── Living content (GEN3b, 2026-12-23) ──────────────────────────────────────
//
// A server's AI content is not written once and frozen: a server visited after
// CONTENT_REFRESH_HOURS gets a new round, written with its existing files as
// context, so the world keeps moving between visits. Refreshes run at
// background priority (utils/aiPriority.ts); past a per-server cap the oldest
// generated files move to /var/archive (never deleted).

/** A visited server whose AI content is older than this gets a new round. */
export const CONTENT_REFRESH_HOURS = 12;
/** After an attempt that produced nothing, wait this long before trying again. */
export const CONTENT_ENRICHMENT_RETRY_MINUTES = 60;
/** How many existing files (newest first) the generation prompt is shown. */
export const CONTENT_CONTEXT_MAX_FILES = 40;
/** How much of each existing file the prompt shows. */
export const CONTENT_CONTEXT_EXCERPT_CHARS = 160;
/** Generated files kept in place per server; past it the oldest move to /var/archive. */
export const CONTENT_MAX_AI_FILES_PER_SERVER = 30;

// ─── World generation budget (GEN1, 2026-12-23) ──────────────────────────────
//
// AI responses generated per rolling hour, per kind of content, for the whole
// world (utils/generationBudget.ts). Over the cap a caller gets its static
// fallback. Two generation slots at 10-60s a call make roughly 120-700 calls
// an hour, so the sum stays well under what the lane can serve.
// `unclassified` is a bug's budget: something called the AI without a kind.
export const AI_GENERATION_BUDGET_PER_HOUR = {
  // A server's Tier 2 round runs an agent loop of up to 6 calls, twice (lore
  // and ambient) on a faction server.
  server_content: 120,
  missions: 120,
  forum: 40,
  persona: 60,
  dialogue: 120,
  dungeon: 20,
  story: 20,
  unclassified: 10,
} as const;

// ── SEED1a: organic world growth (services/worldGrowthService.ts) ──
/**
 * Servers AI CONTENT may add to the world per rolling hour — a file, mail or
 * mission text that names an address nobody has built yet. Mission targets
 * are not counted here: a mission needs its target, and mission generation is
 * already bounded by the `missions` AI budget and the per-player batches.
 */
export const WORLD_GROWTH_REFERENCES_PER_HOUR = 12;
/**
 * A network stops growing from AI references at this many servers; beyond it
 * a reference is left for an admin (a content draft) instead of being built.
 */
export const WORLD_GROWTH_MAX_SERVERS_PER_NETWORK = 40;
/**
 * Target servers an AI-designed mission may NAME into existence per rolling
 * hour. Template missions reuse the world first (an unbounded "create one per
 * mission" once made 559 corporate servers); a designed mission that names a
 * server nobody has built gets it built, up to this many. Beyond it the
 * mission takes an existing target like any other.
 */
export const WORLD_GROWTH_NAMED_TARGETS_PER_HOUR = 20;

// ── SEED1b: content pools (src/content/) ──
/** A forum is stocked (pool first, then the AI) up to this many posts. */
export const FORUM_MIN_THREADS = 5;
/**
 * SEED3: NPC answers one player can draw per rolling hour (ForumContentService.
 * answerPlayer). The world's `forum` AI budget is shared by everyone; this
 * keeps one player's reply spree from spending it all.
 */
export const NPC_FORUM_ANSWERS_PER_PLAYER_PER_HOUR = 6;
/** SEED3: forum-NPC answers to one player's DMs per rolling hour (answerDirectMessage). */
export const NPC_DM_ANSWERS_PER_PLAYER_PER_HOUR = 10;
