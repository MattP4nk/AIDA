// Mission Types — the WIRE shapes. The server's stored shape is
// `StoredObjective` / `StoredPlayerMission` (server/src/repositories/
// playerMissionRepository.ts); `server/src/utils/missionWire.ts` is the ONE
// place that turns one into the other, for the `missions` state slice and the
// `mission:objective:updated` event alike.

/**
 * One mission as the player's client holds it (`GameState.missions`).
 */
export interface MissionInfo {
  id: string;
  title: string;
  description: string;
  type: string;
  status: `${MissionStatus}`;
  difficulty: number;
  objectives: MissionObjective[];
  reward: MissionReward;
  /** SECONDS — utils/missionTime.ts is the only conversion point. */
  timeLimit?: number;
  /** A Date on the server, an ISO string by the time the client sees it. */
  expiresAt?: Date | string;
}

/**
 * A2: these are the values actually written to `Mission.status` and
 * `PlayerMission.status`.
 *
 * `IN_PROGRESS = "in_progress"` was a phantom — declared here, written by
 * NOTHING (verified repo-wide and against the database, which holds only
 * "active"), and read by exactly one defensive admin filter. The value the
 * game really uses for an in-flight mission is "active", which was missing
 * from this enum entirely while `missionService` kept a private union that
 * had it. The two disagreed, and a cast at `gameStateManager.ts:456`
 * (`m.status as MissionStatus`) papered over the difference.
 *
 * NOT here, deliberately, though PLAN.md implied they belonged:
 *   - "abandoned" is a **StoryArc** status (storyMissionService.ts:808).
 *     `abandonMission` writes "failed" to the mission itself.
 *   - "pending" / "skipped" are **StoryStep** statuses
 *     (storyMissionService.ts:41), a different concept again.
 */
export enum MissionStatus {
  AVAILABLE = "available",
  ASSIGNED = "assigned",
  ACTIVE = "active",
  COMPLETED = "completed",
  FAILED = "failed",
  EXPIRED = "expired",
}

/**
 * One objective, as a COUNT — the only shape a client can render.
 *
 * Until 2026-12-22 "progress" meant two different things on the wire. The
 * state slice sent `progress`/`required` as numbers (and also leaked the raw
 * `current`/`metadata` through a spread, with `target` stringified), while
 * `mission:objective:updated` sent `progress` = the raw stored `current` — a
 * count, a flag, or a text answer. Storage keeps all three kinds; the wire
 * reduces each to a count: a did-it-happen objective is 0 or 1 out of 1.
 */
export interface MissionObjective {
  id: string;
  /** The semantic kind, e.g. "hack_stealth". Free-form: see missionObjectiveTypes.ts. */
  type: string;
  description: string;
  progress: number;
  required: number;
  completed: boolean;
  /** A bonus objective does not gate completion (utils/missionCompletion.ts). */
  isBonus?: boolean;
}

/**
 * The reward the mission ADVERTISES. The payout can differ: grantRewards
 * scales it by performance.
 *
 * Was `{credits, experience, items?, reputation?: Partial<FactionReputation>,
 * unlocks?}`. Every writer (missionGenerator, storyMissionService,
 * tutorialService) and every reader (missionCommands, the payout) uses `xp`;
 * `experience` was never written. Reputation is a number in some generators
 * and an object in templates, so it is not on the wire until something shows it.
 */
export interface MissionReward {
  xp: number;
  credits: number;
  items?: string[];
}

// `MissionObjectiveMetadata`, `MissionProgress`, `ObjectiveProgress` and the
// `MissionObjectiveType` enum DELETED 2026-12-22 — zero users each. The enum
// was a stale copy of the map in server/src/services/missionObjectiveTypes.ts,
// and the metadata holds target entity ids the client has no use for.
