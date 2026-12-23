/**
 * MD8 — directed skill awards, relative to the player.
 *
 * One rule for every activity that trains a skill: what it teaches depends on
 * how hard it was FOR YOU, in three bands —
 *
 *   chance of success ≥ SKILL_AWARD_ROUTINE_CHANCE  → 0  (routine)
 *   SKILL_AWARD_HARD_CHANCE ≤ chance < routine       → 1
 *   chance < SKILL_AWARD_HARD_CHANCE                 → 2  (genuinely hard)
 *
 * Activities that roll against a success chance (hacks, file-crack strategies,
 * message decryption, fragment.crack) use that chance directly. Activities with
 * a 1–10 difficulty and no roll (missions, puzzle minigames) convert it with
 * the model message decryption already uses: 50% at equal footing, one point
 * per skill point of difference against `difficulty × 10`.
 *
 * This replaces flat awards that ranged from +1 to +25 per win (a skill maxed
 * in four cipher storms) and a hack award that was exactly inverted — an easy
 * hack paid double a hard one (`successRate` arrived in a parameter named
 * `difficulty`). It self-limits: as the skill rises, the same target becomes
 * routine and stops paying.
 */
import {
  SKILL_AWARD_HARD_CHANCE,
  SKILL_AWARD_HARD_FAILURE,
  SKILL_AWARD_MAX,
  SKILL_AWARD_ROUTINE_CHANCE,
} from "../config/gameBalance";
import type { SkillName } from "../repositories/playerProgressRepository";

export type AwardBand = 0 | 1 | 2;

/** The band for an activity the player had `chance` (0..1) to succeed at. */
export function bandForChance(chance: number): AwardBand {
  if (!Number.isFinite(chance)) return 0;
  if (chance >= SKILL_AWARD_ROUTINE_CHANCE) return 0;
  if (chance >= SKILL_AWARD_HARD_CHANCE) return 1;
  return 2;
}

/** Equal footing (skill = difficulty × 10) is a coin flip. */
export function chanceForDifficulty(difficulty: number, skill: number): number {
  return 0.5 + (skill - difficulty * 10) / 100;
}

/** The band for a 1–10 difficulty against the player's level in the trained skill. */
export function bandForDifficulty(difficulty: number, skill: number): AwardBand {
  return bandForChance(chanceForDifficulty(difficulty, skill));
}

/**
 * Points for one outcome. A success pays its band (scaled by `multiplier`,
 * capped at SKILL_AWARD_MAX after scaling); a failure pays only when the
 * target was hard AND the caller allows failure awards (hacks only — see
 * SKILL_AWARD_HARD_FAILURE).
 */
export function skillAward(
  band: AwardBand,
  outcome: { success: boolean; multiplier?: number; failureTeaches?: boolean },
): number {
  if (!outcome.success) {
    return outcome.failureTeaches && band === 2 ? SKILL_AWARD_HARD_FAILURE : 0;
  }
  if (band === 0) return 0;
  const scaled = Math.ceil(band * Math.max(0, outcome.multiplier ?? 1));
  return Math.min(SKILL_AWARD_MAX, scaled);
}

/** The skill a mission trains, by its type. Story and tutorial train none. */
export const MISSION_SKILL: Readonly<Record<string, SkillName>> = {
  hack: "hacking",
  explore: "networking",
  steal: "stealth",
  social: "socialEng",
  mixed: "hacking",
};

export const SKILL_LABEL: Readonly<Record<SkillName, string>> = {
  hacking: "Hacking",
  networking: "Networking",
  cryptography: "Cryptography",
  stealth: "Stealth",
  socialEng: "Social Eng",
  forensics: "Forensics",
};

/** The player-facing line for a directed award. */
export function skillAwardLine(skill: SkillName, points: number): string {
  return points > 0
    ? `+${points} ${SKILL_LABEL[skill]}`
    : `No ${SKILL_LABEL[skill]} gained — routine for you now.`;
}

/** What the minigame sites need from the progress repository. */
interface SkillTrainer {
  get(userId: string): Promise<Partial<Record<SkillName, number>> | null>;
  addSkill(userId: string, skill: SkillName, delta: number): Promise<number>;
}

/**
 * Train `skill` for a WON challenge of `difficulty` (1–10): reads the current
 * level, awards by band, returns the points actually granted. It throws on a
 * failed read or write; every caller wraps it in its non-critical catch, so a
 * failed award costs the player a point, not the win.
 */
export async function trainForDifficulty(
  progress: SkillTrainer,
  userId: string,
  skill: SkillName,
  difficulty: number,
): Promise<number> {
  const current = (await progress.get(userId))?.[skill] ?? 0;
  const points = skillAward(bandForDifficulty(difficulty, current), { success: true });
  if (points > 0) await progress.addSkill(userId, skill, points);
  return points;
}
