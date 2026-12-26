import { backfillWorldReferences } from "./referenceValidationService";
import { injectable, inject } from "tsyringe";
import type { Logger } from "pino";
import { safeExecute, safeAI } from "../utils/safeExecute";
import { withAiPriority } from "../utils/aiPriority";
import {
  LOGGER,
  MISSION_SERVICE,
  PERSONA_SERVICE,
  AI_SERVICE,
  SERVER_CONTENT_SERVICE,
  PLAYER_MISSION_REPOSITORY,
} from "../di/tokens";
import type PlayerMissionRepository from "../repositories/playerMissionRepository";
import MissionService from "./missionService";
import { levelForExperience } from "../repositories/playerProgressRepository";
import { PersonaService } from "./personaService";
import { AIService } from "./aiService";
import type { MissionProvisionResult, ServerContentService } from "./serverContentService";
import { db } from "../database/client";
import { CronJob } from "cron";
import {
  MissionTemplate,
  getEligibleTemplates,
  selectWeightedTemplate,
  MISSION_TEMPLATES,
} from "./missionTemplatePool";
import { validateObjective, OBJECTIVE_TYPES } from "./missionObjectiveTypes";
import { AI_DESIGNED_MISSIONS_PER_BATCH, DAILY_MISSIONS_PER_PLAYER } from "../config/gameBalance";
import { validateMissionOutput } from "../utils/aiOutputValidator";
import {
  DESIGNABLE_MISSION_TYPES,
  DESIGNABLE_TARGET_ROLES,
  DESIGNED_OBJECTIVES_MIN,
  sanitizeDesignedTarget,
  buildDesignedObjectives,
  deriveObjectiveRules,
} from "./missionDesign";
import { pickUnused } from "../content/pick";

/**
 * MissionGenerator Service
 *
 * Generates missions dynamically based on:
 * - Player level and progression
 * - Faction affiliations
 * - Story progression
 * - AI-generated narrative content
 *
 * Uses hybrid approach:
 * - 90% Template-based (fast, balanced)
 * - 10% AI-generated (narrative, special)
 */

interface GeneratedMission {
  title: string;
  description: string;
  type: string;
  difficulty: number;
  objectives: any[];
  reward: any;
  timeLimit?: number;
  factionId?: string;
  issuedBy?: string;
  /** SEED1a: a designed mission's own target — reused by name, else built. */
  targetName?: string;
  targetRole?: string;
  tier?: number;
  targetServerId?: string;
}

@injectable()
export class MissionGeneratorService {
  private generationStats = {
    totalGenerated: 0,
    templateBased: 0,
    aiGenerated: 0,
    lastReset: new Date(),
  };
  private midnightJob: CronJob | null = null;

  private serverContent: ServerContentService | null = null;

  constructor(
    @inject(LOGGER) private logger: Logger,
    @inject(MISSION_SERVICE) private missionService: MissionService,
    @inject(PERSONA_SERVICE) private personaService: PersonaService,
    @inject(AI_SERVICE) private aiService: AIService,
    @inject(PLAYER_MISSION_REPOSITORY)
    private playerMissions: PlayerMissionRepository,
    @inject(SERVER_CONTENT_SERVICE)
    serverContentService?: ServerContentService,
  ) {
    this.serverContent = serverContentService || null;
    this.startMidnightScheduler();
  }

  // ==================== TEMPLATE ACCESS ====================

  private get templates(): MissionTemplate[] {
    return Array.from(MISSION_TEMPLATES.values());
  }

  // ==================== MISSION GENERATION ====================

  /**
   * Batches running now, by player (MD7, 2026-12-22).
   *
   * A batch is minutes of wall-clock under load: every mission provisions a
   * target server whose content waits on the AI lane. And the player's offers
   * list only changes when the batch ENDS (the mutateAll below), so `missions`
   * keeps seeing "no open offers" for that whole time and used to start another
   * batch on every call — measured: four `missions` a few seconds apart made 16
   * missions where 5 were meant, each one more job on the shared AI queue. A
   * load test of 150 players kept generating for minutes after it stopped.
   */
  private readonly inFlight = new Map<string, Promise<string[]>>();

  /** For /health: player batches still generating. */
  public get generationsInFlight(): number {
    return this.inFlight.size;
  }

  /**
   * Generate missions for a player. A call while that player's batch is still
   * running joins it (and gets its ids) instead of starting a second one.
   */
  public generateMissionsForPlayer(userId: string, count: number = 5): Promise<string[]> {
    const running = this.inFlight.get(userId);
    if (running) return running;
    const run = this.runGeneration(userId, count).finally(() => this.inFlight.delete(userId));
    this.inFlight.set(userId, run);
    return run;
  }

  /**
   * A batch outlives the request that started it by minutes under load, and
   * its player can be deleted meanwhile. Provisioning already declines a
   * missing player, but the insert went ahead and failed on the creator FK —
   * once per remaining mission, each logged as an error (MD7 load test: 86).
   */
  private async playerExists(userId: string): Promise<boolean> {
    return (await db.client.user.count({ where: { id: userId } })) > 0;
  }

  private async runGeneration(userId: string, count: number): Promise<string[]> {
    return await safeExecute({
      fn: async () => {
      // Get player progress
      const progress = await db.client.playerProgress.findUnique({
        where: { userId },
      });

      if (!progress) {
        throw new Error("Player progress not found");
      }

      const playerLevel = this.calculateLevel(progress.experience);
      const missionIds: string[] = [];

      // Track used template IDs for deduplication within this batch
      const usedTemplateIds = new Set<string>();
      // SEED1b: briefings this player has had (any mission they hold or
      // held), so a template's title and description come unused-first.
      const seenBriefings = await this.seenBriefings(userId);

      // GEN3 (2026-12-23): the first AI_DESIGNED_MISSIONS_PER_BATCH offers are
      // designed by the Game Master — it chooses and mixes the objectives,
      // inside parameters derived from the system (services/missionDesign.ts).
      // This was `floor(count * 0.1)` AI missions: 0 for both callers (5 and
      // 3), so the AI path never ran; its template fallback sat in a catch
      // nothing reached, its objectives were only WARNED about, and its retry
      // made a mission with no player. When the AI cannot design one (down,
      // invalid, budget spent, or provisioning could not bind it), that slot
      // is a template mission: a player never gets fewer offers.
      for (let i = 0; i < count; i++) {
        if (!(await this.playerExists(userId))) break;
        if (i < AI_DESIGNED_MISSIONS_PER_BATCH) {
          const designed = await this.designWithAI(playerLevel);
          const designedId = designed ? await this.createMission(designed, userId, { requireProvisioned: true }) : null;
          if (designedId) {
            // SEED1a: an address the briefing names is built (the world grows).
            await backfillWorldReferences(
              [designed!.title, designed!.description, ...designed!.objectives.map((o: { description?: string }) => o.description ?? "")].join("\n"),
              "ai_content", this.logger, designedId);
            missionIds.push(designedId);
            this.generationStats.aiGenerated++;
            continue;
          }
        }
        const template = this.selectTemplate(
          playerLevel,
          undefined,
          usedTemplateIds,
        );
        if (!template) continue;
        usedTemplateIds.add(template.id);
        const mission = this.generateFromTemplate(template, progress, seenBriefings);
        const missionId = await this.createMission(mission, userId);
        if (missionId) {
          missionIds.push(missionId);
          this.generationStats.templateBased++;
        }
      }

      this.generationStats.totalGenerated += missionIds.length;

      // Add generated missions to the player's missionProgress as "available"
      // so they appear in getPlayerMissions() results
      if (missionIds.length > 0) {
        try {
          const missions = await db.client.mission.findMany({
            where: { id: { in: missionIds } },
          });

          // ── D3: the worst stale-snapshot in the codebase ─────────────
          // This used to merge into `progress.missionProgress` — a snapshot
          // taken at the TOP of generateMissionsForPlayer, before the
          // template loop and the AI-backed generation that follows it. That
          // is minutes of wall-clock on a cloud model, and writing the
          // snapshot back wiped every mission acceptance, objective credit
          // and completion the player made in the meantime.
          //
          // `mutateAll` re-reads inside the user's lock, so the merge happens
          // against the CURRENT blob and only adds keys.
          await this.playerMissions.mutateAll(userId, (blob) => {
            for (const mission of missions) {
              const objectives = (mission.objectives as unknown as any[]) || [];

              blob[mission.id] = {
                missionId: mission.id,
                userId,
                status: "available",
                objectives: objectives.map((obj: any) => ({
                  ...obj,
                  current:
                    typeof obj.target === "number"
                      ? 0
                      : typeof obj.target === "boolean"
                        ? false
                        : "",
                  completed: false,
                })),
                startedAt: null,
                completedAt: null,
                // R7 REVIEW: offers do NOT carry a run-expiry. The clock
                // starts at accept (see `missionService.acceptMission`), and
                // `findExpired` only matches `status:"active"` — so stamping
                // here was inert until the unit fix, at which point it began
                // expiring offers the moment they were accepted.
                expiresAt: null,
              } as never;
            }
            return true;
          });

          this.logger.info(
            { userId, count: missionIds.length },
            "Generated missions added to player missionProgress",
          );
        } catch (err) {
          // The player was deleted while generation ran (minutes, on an AI
          // model): the offers could not be given to anyone, and their rows —
          // and anything provisioned for them — were orphaned for good
          // (2026-10-09, test accounts deleted mid-`missions`).
          const stillThere = await db.client.user.findUnique({ where: { id: userId }, select: { id: true } });
          if (!stillThere) {
            await db.client.mission.deleteMany({ where: { id: { in: missionIds } } });
            await this.serverContent?.discardAllGeneratedFor(userId);
            this.logger.info({ userId, count: missionIds.length }, "Player gone before their offers were added; discarded them");
            return [];
          }
          this.logger.error({ err, userId }, "Could not add generated missions to the player");
        }
      }

      return missionIds;
      },
      context: "Generate missions for player",
      logger: this.logger,
      fallback: [] as string[],
    })() as unknown as Promise<string[]>;
  }

  /**
   * Select appropriate template based on player level
   */
  private selectTemplate(
    playerLevel: number,
    missionType?: string,
    excludeIds?: Set<string>,
  ): MissionTemplate | null {
    let eligible = getEligibleTemplates(playerLevel);

    // Exclude already-used template IDs in this batch
    if (excludeIds && excludeIds.size > 0) {
      eligible = eligible.filter((t) => !excludeIds.has(t.id));
    }

    // Filter by type if specified
    if (missionType) {
      const typed = eligible.filter((t) => t.type === missionType);
      if (typed.length > 0) eligible = typed;
    }

    if (eligible.length === 0) return null;
    return selectWeightedTemplate(eligible, playerLevel) ?? null;
  }

  /** SEED1b: the titles and descriptions of every mission the player holds or held. */
  private async seenBriefings(userId: string): Promise<{ titles: Set<string>; descriptions: Set<string> }> {
    const held = await this.playerMissions.list(userId);
    const missions = held.length
      ? await db.client.mission.findMany({
        where: { id: { in: held.map((h) => h.missionId) } },
        select: { title: true, description: true },
      })
      : [];
    return {
      titles: new Set(missions.map((m) => m.title)),
      descriptions: new Set(missions.map((m) => m.description)),
    };
  }

  /**
   * Generate mission from template
   */
  private generateFromTemplate(
    template: MissionTemplate,
    progress: any,
    /** What the player has had (seenBriefings); none given = no history. */
    seen: { titles: Set<string>; descriptions: Set<string> } = { titles: new Set(), descriptions: new Set() },
  ): GeneratedMission {
    const playerLevel = this.calculateLevel(progress.experience);

    // SEED1b: a title and description the player has not had, else any.
    const title = pickUnused(template.titleTemplates, seen.titles, (t) => t) ?? "Mission";
    const description =
      pickUnused(template.descriptionTemplates, seen.descriptions, (d) => d) ?? "Complete the mission objectives.";
    seen.titles.add(title);
    seen.descriptions.add(description);

    // Pick a difficulty value from the template's range
    const difficulty =
      Math.floor(
        Math.random() * (template.difficulty.max - template.difficulty.min + 1),
      ) + template.difficulty.min;

    // Generate objectives with unique IDs
    const objectives = template.objectives.map((obj) => {
      const descriptionText = obj.descriptionTemplate || "";

      const built = {
        id: `obj_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`,
        type: obj.type,
        description: this.interpolateString(descriptionText, {
          count: obj.target,
          target: obj.target,
          level: playerLevel + 5,
          xp: 1000,
          amount: 5000,
        }),
        target: obj.target,
        current:
          typeof obj.target === "number"
            ? 0
            : typeof obj.target === "boolean"
              ? false
              : "",
        completed: false,
        metadata: obj.metadata,
        // R7: carry the flag through. `isBonus` was declared on templates and
        // set on 39 objectives, then DROPPED here — so it never reached
        // storage, `allCompleted` demanded every objective including the
        // "optional" ones, and `bonusObjectivesCompleted` could only ever
        // be 0.
        ...(obj.isBonus ? { isBonus: true } : {}),
      };

      // Validate objective against canonical types
      const validation = validateObjective({
        type: built.type,
        target: built.target,
        ...(built.metadata !== undefined && { metadata: built.metadata }),
      });

      // Reject a TARGET/progressType mismatch; only log missing metadata.
      //
      // The distinction matters and I got it wrong once here. Required metadata
      // (`serverId`, `fileId`, `networkId`, …) is deliberately absent at this
      // point — `provisionMissionInfrastructure` backfills it later in
      // `createMission`. Treating the full validation as fatal rejects **49 of
      // 134** template objectives, i.e. almost every mission.
      //
      // A target/progressType mismatch is different: it is a genuine authoring
      // error, knowable here, and unfixable later. It is how two unwinnable
      // missions shipped — `kingmaker` gave a count-credited `install_backdoor` a
      // boolean-era target of 2, and `intelligence_sweep` did the same to
      // `decode_content`. The validator caught both; the warning was discarded.
      const definition = OBJECTIVE_TYPES.get(built.type);
      if (!definition) {
        throw new Error(
          `Template "${template.id}" uses unknown objective type "${built.type}"`,
        );
      }
      const targetKind = typeof built.target;
      const wantsNumber = definition.progressType === "count";
      if (
        (wantsNumber && targetKind !== "number") ||
        (!wantsNumber && targetKind !== "boolean")
      ) {
        this.logger.error(
          {
            templateId: template.id,
            objectiveType: built.type,
            progressType: definition.progressType,
            target: built.target,
          },
          "Rejecting malformed objective — target type does not match progressType",
        );
        throw new Error(
          `Template "${template.id}": ${built.type} has progressType "${definition.progressType}" ` +
            `but target is ${targetKind} (${JSON.stringify(built.target)})`,
        );
      }

      // Metadata gaps are expected pre-provisioning — record, don't fail.
      if (!validation.valid) {
        this.logger.debug(
          { templateId: template.id, objectiveType: built.type, errors: validation.errors },
          "Objective metadata pending provisioning",
        );
      }

      return built;
    });

    // Calculate rewards using RewardScaling: base + perLevel * playerLevel
    const xpReward = Math.floor(
      template.rewards.xp.base + template.rewards.xp.perLevel * playerLevel,
    );
    const creditsReward = Math.floor(
      template.rewards.credits.base +
        template.rewards.credits.perLevel * playerLevel,
    );

    // R7: SECONDS, stored as-is. This converted to ms while all three readers
    // multiplied by 1000 again, so every template mission expired 1000x too
    // late — "1–2 hours" became 41–83 days. See utils/missionTime.ts.
    const timeLimit =
      Math.floor(
        Math.random() * (template.timeLimit.max - template.timeLimit.min + 1),
      ) + template.timeLimit.min;

    return {
      title: this.interpolateString(title, {
        count: objectives[0]?.target || 3,
        target: "Agent_X",
        codename: this.generateCodename(),
        level: playerLevel + 5,
        amount: 5000,
      }),
      description: this.interpolateString(description, {
        count: objectives[0]?.target || 3,
        target: objectives[0]?.target || 3,
        level: playerLevel + 5,
        xp: 1000,
        amount: 5000,
      }),
      type: template.type,
      difficulty,
      objectives,
      reward: {
        xp: xpReward,
        credits: creditsReward,
        reputation: template.rewards.reputation,
        items: template.rewards.items || [],
      },
      timeLimit,
      tier: template.tier,
    };
  }

  /**
   * GEN3: the Game Master designs a mission — title, briefing, type, and a mix
   * of objectives it chooses — held to the parameters the system derives for
   * this level (deriveObjectiveRules / buildDesignedObjectives). Null when it
   * cannot: no Game Master, AI down, invalid output, budget spent. No retry:
   * by then the slot holds a template mission.
   */
  private async designWithAI(playerLevel: number): Promise<GeneratedMission | null> {
    if (!this.aiService) return null;
    const gameMaster = await this.personaService.getPersonaByType("game_master");
    if (!gameMaster) return null;
    const rules = deriveObjectiveRules(playerLevel, this.templates);
    if (rules.size === 0) return null;
    const menu = [...rules.values()]
      .map((r) => {
        const target = r.progressType === "count" ? `target: a number ${r.min}-${r.max}` : "target: true";
        const meta = Object.entries(r.values).map(([k, v]) => `metadata.${k}: one of ${v.map((x) => JSON.stringify(x)).join(", ")}`);
        return `- ${r.type} — ${r.description}; ${[target, ...meta].join("; ")}`;
      })
      .join("\n");
    const prompt = `Design a mission for a level ${playerLevel} operative. Choose and mix 2-4 objectives from the list below — combine different kinds of work so the mission is interesting, and make the objectives tell one story.
Use ONLY these objective types, with targets inside the given ranges. Do not invent IP addresses: the system assigns them.
You MAY name the server this job is against ("target": a name, and a role: ${DESIGNABLE_TARGET_ROLES.join("|")}) — if it does not exist yet it will be built and connected to the network. You MAY name the file a steal/download/delete/exfiltrate objective is after (metadata.fileName, e.g. "q3_payroll.db") — it will be planted there.

${menu}

Mission type: one of ${DESIGNABLE_MISSION_TYPES.join(", ")}.
Title under 60 chars; description 1-3 sentences: who wants this done, and why.
Respond ONLY with JSON:
{ "title": "...", "description": "...", "type": "...", "target": { "name": "...", "role": "..." }, "objectives": [ { "type": "...", "description": "...", "target": ..., "metadata": { } } ] }`;
    const { enrichWithTopology } = await import("./worldTopologyContext");
    const systemPrompt = await enrichWithTopology(gameMaster.systemPrompt, db.client, this.logger);
    const expectedFormat = '{ "title": "string (3-80 chars)", "description": "string (10-500 chars)", "type": "string", "objectives": [{ "type": "string", "description": "string", "target": "number or true", "metadata": {} }] }';
    const validate = (parsed: any) => {
      const words = validateMissionOutput(parsed);
      if (!words) return null;
      const objectives = buildDesignedObjectives(parsed.objectives, rules);
      if (objectives.length < DESIGNED_OBJECTIVES_MIN) return null;
      const type = (DESIGNABLE_MISSION_TYPES as readonly string[]).includes(parsed.type) ? parsed.type : "mixed";
      return { ...words, type, objectives, target: sanitizeDesignedTarget(parsed.target) };
    };
    // The Game Master may recall its own intel before designing.
    const { writeWithKnowledge } = await import("./aiAgentTools");
    const recalled = await writeWithKnowledge({
      kind: "missions", aiService: this.aiService, prisma: db.client, logger: this.logger,
      personaId: gameMaster.id, systemPrompt, prompt, expectedFormat, validate,
    });
    const design = recalled ?? await safeAI<ReturnType<typeof validate>>({
      kind: "missions",
      aiService: this.aiService,
      prompt,
      systemPrompt,
      expectedFormat,
      validate,
      fallback: null,
      context: "AI mission design",
      logger: this.logger,
    });
    if (!design) return null;
    // Rewards and time scale like the authored pool's; the model sets neither.
    const difficulty = Math.min(10, Math.max(1, Math.floor(playerLevel / 5)));
    return {
      title: design.title,
      description: design.description,
      type: design.type,
      difficulty,
      objectives: design.objectives,
      reward: {
        xp: Math.floor(100 + 50 * playerLevel),
        credits: Math.floor(500 + 200 * playerLevel),
        reputation: difficulty * 5,
      },
      timeLimit: difficulty * 60 * 60, // R7: SECONDS
      issuedBy: gameMaster.id,
      ...(design.target ? { targetName: design.target.name, targetRole: design.target.role } : {}),
    };
  }

  /**
   * Create mission in database
   */
  private async createMission(
    mission: GeneratedMission,
    createdBy: string,
    /**
     * GEN3: a designed mission is saved only if provisioning bound every
     * objective that needs a server or file — otherwise it could not be won.
     */
    opts: { requireProvisioned?: boolean } = {},
  ): Promise<string | null> {
    return (await safeExecute({
      fn: async () => {
      // Provision mission infrastructure (target server, objective files, etc.)
      // This patches objective metadata with real server/file IDs.
      let provisioned: MissionProvisionResult | null = null;
      if (this.serverContent) {
        await safeExecute({
          fn: async () => {
            const provision =
              await this.serverContent!.provisionMissionInfrastructure(
                {
                  title: mission.title,
                  description: mission.description,
                  type: mission.type,
                  difficulty: mission.difficulty,
                  objectives: mission.objectives,
                  ...(mission.factionId ? { factionId: mission.factionId } : {}),
                  ...(mission.targetName ? { targetName: mission.targetName, targetRole: mission.targetRole ?? "workstation" } : {}),
                },
                createdBy,
              );

            if (provision) {
              provisioned = provision;
              // Set the target server on the mission
              mission.targetServerId = provision.targetServerId;

              // Patch objective metadata with real IDs
              for (const patch of provision.objectives) {
                const obj = mission.objectives[patch.index];
                if (obj) {
                  obj.metadata = { ...(obj.metadata || {}), ...patch.metadata };
                }
              }

              this.logger.info(
                {
                  missionTitle: mission.title,
                  targetServerId: provision.targetServerId,
                  patchedObjectives: provision.objectives.length,
                  plantedFiles: provision.plantedFiles.length,
                },
                "Mission infrastructure provisioned",
              );
            }
          },
          context: "Provision mission infrastructure",
          logger: this.logger,
          silent: true,
        })();
      }

      if (opts.requireProvisioned) {
        // SEED1a: what was BOUND, not what was patched — a patch could exist
        // while the file it needed was never planted. Provisioning now creates
        // whatever is missing (ensureObjectiveTargets); this rejects only a
        // mission whose things could not be created.
        const { PROVISIONED_OBJECTIVE_TYPES, objectiveIsBound } = await import("./serverContentService");
        const objectives: Array<{ type: string; metadata?: Record<string, unknown> }> = mission.objectives;
        const unbound = objectives.filter((o) => PROVISIONED_OBJECTIVE_TYPES.has(o.type)
          && (!provisioned || !objectiveIsBound(o.type, o.metadata)));
        if (unbound.length > 0) {
          this.logger.warn({ missionTitle: mission.title, unbound: unbound.map((o: { type: string }) => o.type) },
            "Designed mission not saved: provisioning could not bind its objectives");
          if (provisioned && this.serverContent) {
            await this.serverContent.discardProvision(provisioned, createdBy).catch((err: unknown) =>
              this.logger.error({ err, missionTitle: mission.title }, "Could not discard a rejected mission's infrastructure"));
          }
          return null;
        }
      }

      const missionData: any = {
        title: mission.title,
        description: mission.description,
        type: mission.type,
        difficulty: mission.difficulty,
        reward: mission.reward,
        objectives: mission.objectives,
        createdBy,
      };

      // Only add optional fields if they exist
      if (mission.targetServerId) {
        missionData.targetServerId = mission.targetServerId;
      }
      if (mission.factionId) {
        missionData.factionId = mission.factionId;
      }
      if (mission.issuedBy) {
        missionData.issuedBy = mission.issuedBy;
      }
      if (mission.timeLimit) {
        missionData.timeLimit = mission.timeLimit;
      }

      // If the mission is not saved, what was provisioned for it must go —
      // it ran first, and was stranded otherwise (discardProvision).
      let result: { id: string } | null = null;
      try {
        result = await this.missionService.createMission(missionData);
      } finally {
        if (!result?.id && provisioned && this.serverContent) {
          await this.serverContent.discardProvision(provisioned, createdBy).catch((err: unknown) =>
            this.logger.error({ err, missionTitle: mission.title }, "Could not discard an unsaved mission's infrastructure"));
        }
      }

      return result?.id ?? null;
      },
      context: "Create mission",
      logger: this.logger,
      fallback: null,
    })()) ?? null;
  }

  // ==================== SCHEDULED GENERATION ====================

  /**
   * Start midnight scheduler for daily mission generation
   */
  private startMidnightScheduler(): void {
    // Run at midnight every day (00:00:00)
    this.midnightJob = new CronJob(
      "0 0 * * *",
      async () => {
        await this.generateDailyMissions();
      },
      null,
      true,
      "UTC",
    );
  }

  /**
   * Stop the midnight scheduler
   */
  public stopMidnightScheduler(): void {
    if (this.midnightJob) {
      this.midnightJob.stop();
      this.midnightJob = null;
    }
  }

  /**
   * Generate daily missions for all active players
   */
  public async generateDailyMissions(): Promise<void> {
    // GEN2: a nightly batch for everyone; nobody is waiting on it. A player
    // who runs `missions` during it joins their batch (inFlight) at this
    // class — accepted: the batch is already under way.
    await withAiPriority("background", () => this.generateDailyMissionsNow());
  }

  private async generateDailyMissionsNow(): Promise<void> {
    await safeExecute({
      fn: async () => {
        // Get all active players (logged in within last 7 days)
        const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
        const activePlayers = await db.client.user.findMany({
          where: {
            lastLogin: { gte: sevenDaysAgo },
            isActive: true,
            role: { not: "npc" },
            progress: { isNot: null }, // Must have playerProgress
          },
          select: { id: true },
        });

        let generated = 0;
        for (const player of activePlayers) {
          const missions = await this.generateMissionsForPlayer(player.id, DAILY_MISSIONS_PER_PLAYER);
          generated += missions.length;
        }

        this.logger.info(
          { generated, playerCount: activePlayers.length },
          "Generated daily missions",
        );
      },
      context: "Generate daily missions",
      logger: this.logger,
    })();
  }

  /**
   * Clean up expired missions
   */
  public async cleanupExpiredMissions(): Promise<void> {
    await safeExecute({
      fn: async () => {
        const result = await db.client.mission.deleteMany({
          where: {
            expiresAt: {
              lt: new Date(),
            },
            status: "available",
          },
        });

        this.logger.info({ count: result.count }, "Cleaned up expired missions");
      },
      context: "Cleanup expired missions",
      logger: this.logger,
    })();
  }

  // ==================== UTILITY METHODS ====================

  /** Player level from XP. Delegates to the canonical curve — see `levelForExperience`. */
  private calculateLevel(xp: number): number {
    return levelForExperience(xp);
  }

  /**
   * Interpolate template strings
   */
  private interpolateString(
    template: string,
    values: Record<string, any>,
  ): string {
    return template.replace(/\{(\w+)\}/g, (match, key) => {
      return values[key] !== undefined ? values[key].toString() : match;
    });
  }

  /**
   * Generate random codename
   */
  private generateCodename(): string {
    const adjectives = [
      "Shadow",
      "Silent",
      "Dark",
      "Ghost",
      "Phantom",
      "Raven",
      "Viper",
      "Crimson",
      "Azure",
      "Obsidian",
    ];
    const nouns = [
      "Wolf",
      "Hawk",
      "Dragon",
      "Phoenix",
      "Cobra",
      "Tiger",
      "Eagle",
      "Panther",
      "Serpent",
      "Falcon",
    ];

    const adj = adjectives[Math.floor(Math.random() * adjectives.length)];
    const noun = nouns[Math.floor(Math.random() * nouns.length)];

    return `${adj} ${noun}`;
  }

  /**
   * Get generation statistics
   */
  public getStats() {
    return {
      ...this.generationStats,
      templatesAvailable: this.templates.length,
      aiSuccessRate:
        this.generationStats.aiGenerated /
        Math.max(1, this.generationStats.totalGenerated),
    };
  }
}

export default MissionGeneratorService;
