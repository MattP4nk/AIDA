/**
 * Stored mission state -> the wire shapes in shared/types/mission.ts.
 *
 * The ONE conversion, used by the `missions` state slice (full state and
 * delta, gameStateManager) and by `mission:objective:updated` (missionService).
 * Until 2026-12-22 those two each built their own "progress", and they meant
 * different things: a number in the slice, the raw stored value — count, flag
 * or text — in the event.
 */
import type { StoredObjective } from "../repositories/playerMissionRepository";
import type { MissionInfo, MissionObjective, MissionReward } from "../../../shared/types/mission";
import { boundMissionRewards, boundMissionDifficulty } from "./missionRewards";

/** The fields of a stored objective the wire needs. */
export type ObjectiveState = Pick<StoredObjective, "id" | "type" | "target" | "current" | "completed"> & {
  description?: string | null | undefined;
  isBonus?: boolean | undefined;
};

/**
 * Progress semantics follow the TARGET's runtime type, as everywhere else
 * (missionService.updateObjective, the repository's column split): a number
 * target counts, anything else is did-it-happen, so it is 0 or 1 out of 1.
 * A count is not clamped to its target — "6,000 / 5,000 credits" is true.
 */
export function toWireObjective(o: ObjectiveState): MissionObjective {
  const counted = typeof o.target === "number";
  return {
    id: o.id,
    type: o.type,
    description: o.description ?? "",
    progress: counted ? (typeof o.current === "number" ? o.current : 0) : o.completed ? 1 : 0,
    required: counted ? (o.target as number) : 1,
    completed: o.completed,
    ...(o.isBonus ? { isBonus: true } : {}),
  };
}

/** The advertised reward, through the same bounds the payout applies. */
export function toWireReward(raw: unknown): MissionReward {
  const r = boundMissionRewards(raw);
  return { xp: r.xp, credits: r.credits, ...(r.items.length > 0 ? { items: r.items } : {}) };
}

/** A player's mission as `getPlayerMissions` returns it (enriched with its Mission row). */
export interface MissionRowForWire {
  missionId: string;
  status: MissionInfo["status"];
  objectives: readonly ObjectiveState[];
  title?: string | undefined;
  description?: string | undefined;
  type?: string | undefined;
  difficulty?: number | undefined;
  reward?: unknown;
  timeLimit?: number | null | undefined;
  expiresAt?: Date | string | null | undefined;
}

export function toWireMission(m: MissionRowForWire): MissionInfo {
  return {
    id: m.missionId,
    // A row whose Mission is gone comes back unenriched (getPlayerMissions).
    title: m.title || "Unknown Mission",
    description: m.description || "Loading...",
    type: m.type || "hack",
    status: m.status,
    difficulty: boundMissionDifficulty(m.difficulty, 1),
    objectives: m.objectives.map(toWireObjective),
    reward: toWireReward(m.reward),
    ...(typeof m.timeLimit === "number" ? { timeLimit: m.timeLimit } : {}),
    ...(m.expiresAt ? { expiresAt: m.expiresAt } : {}),
  };
}
