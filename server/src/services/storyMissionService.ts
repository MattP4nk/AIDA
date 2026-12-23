/**
 * StoryMissionService — AI-driven multi-step narrative mission arcs.
 *
 * A faction leader AI (or Game Master) plans a coherent story arc:
 *   - 3-7 steps, each backed by a mission template
 *   - Branching on failure (adapted follow-ups, not dead ends)
 *   - Narrative context accumulates so AI writes consistent descriptions
 *   - Completing a step auto-generates the next step's mission
 *
 * Flow:
 *   1. createStoryArc() — AI generates premise + step plan
 *   2. advanceStory()   — called when a step mission completes/fails
 *   3. generateStepMission() — creates the next mission with narrative context
 */

import { injectable, inject } from "tsyringe";
import type { Logger } from "pino";
import { safeExecute, safeAI } from "../utils/safeExecute";
import {
  LOGGER,
  AI_SERVICE,
  SERVER_CONTENT_SERVICE,
  PLAYER_MISSION_REPOSITORY,
} from "../di/tokens";
import type PlayerMissionRepository from "../repositories/playerMissionRepository";
import { db } from "../database/client";
import type { AIService } from "./aiService";
import type { MissionProvisionResult, ServerContentService } from "./serverContentService";
import { validateStoryArcPlan, validateMissionOutput } from "../utils/aiOutputValidator";
import { fallbackStoryStep } from "../utils/aiFallbacks";
import type { Prisma } from "@prisma/client";
import { resolveIdOrPrefix, type IdResolution } from "../utils/idPrefix";

// ═══════════════════════════════════════════════════════════════════
// Types
// ═══════════════════════════════════════════════════════════════════

export interface StoryStep {
  stepNumber: number;
  templateId: string; // Mission template to use for this step
  title: string; // AI-generated step title
  narrativeBrief: string; // Context for this step ("After infiltrating the gateway...")
  status: "pending" | "active" | "completed" | "failed" | "skipped";
  successBranch: number | "complete"; // Next step on success (or "complete" to end arc)
  failureBranch: number | "fail" | "adapt"; // Next step on fail, or "fail" to end, or "adapt" for AI to create alternate
  missionId?: string; // Populated when step mission is created
  completedAt?: string;
  failedAt?: string;
  playerActions?: string[]; // Summary of what player did (for AI context)
}

export interface StoryNarrativeContext {
  premise: string; // The overall story premise
  completedSteps: Array<{
    step: number;
    outcome: "success" | "failure";
    summary: string;
  }>;
  playerLevel: number;
  factionName: string;
  leaderName: string;
}

// ═══════════════════════════════════════════════════════════════════
// Service
// ═══════════════════════════════════════════════════════════════════

@injectable()
export class StoryMissionService {
  private serverContent: ServerContentService | null = null;

  constructor(
    @inject(LOGGER) private logger: Logger,
    @inject(AI_SERVICE) private aiService: AIService,
    @inject(PLAYER_MISSION_REPOSITORY)
    private playerMissions: PlayerMissionRepository,
    @inject(SERVER_CONTENT_SERVICE) serverContentService?: ServerContentService,
  ) {
    this.serverContent = serverContentService || null;
  }

  // ── Create a new story arc ──

  async createStoryArc(
    userId: string,
    factionId: string,
    personaId: string,
    difficulty: number = 3,
  ): Promise<{
    success: boolean;
    arcId?: string;
    title?: string;
    error?: string;
  }> {
    return await safeExecute({
      fn: async () => {
        // Get context
        const [user, faction, persona] = await Promise.all([
          db.client.user.findUnique({
            where: { id: userId },
            include: { progress: true },
          }),
          db.client.faction.findUnique({ where: { id: factionId } }),
          db.client.aIPersona.findUnique({ where: { id: personaId } }),
        ]);

        if (!user || !faction || !persona) {
          return { success: false, error: "Invalid user, faction, or persona." };
        }

        // Check if player already has an active story arc for this faction
        const existing = await db.client.storyArc.findFirst({
          where: { assignedTo: userId, factionId, status: "active" },
        });
        if (existing) {
          return {
            success: false,
            error: `You already have an active story arc: "${existing.title}". Complete or abandon it first.`,
          };
        }

        const playerLevel = user.progress?.level ?? 1;

        // Ask AI to plan the story arc
        const arcPlan = await this.generateArcPlan(
          persona,
          faction,
          playerLevel,
          difficulty,
        );

        // Create the story arc
        const arc = await db.client.storyArc.create({
          data: {
            title: arcPlan.title,
            description: arcPlan.description,
            factionId,
            issuedBy: personaId,
            assignedTo: userId,
            status: "active",
            currentStep: 0,
            totalSteps: arcPlan.steps.length,
            steps: arcPlan.steps as any,
            narrativeContext: {
              premise: arcPlan.description,
              completedSteps: [],
              playerLevel,
              factionName: faction.name,
              leaderName: persona.name,
            } as any,
            difficulty,
          },
        });

        // Generate the first step's mission
        await this.generateStepMission(arc.id, 0);

        this.logger.info(
          { arcId: arc.id, userId, factionId, steps: arcPlan.steps.length },
          "Story arc created",
        );

        return { success: true, arcId: arc.id, title: arcPlan.title };
      },
      context: "Create story arc",
      logger: this.logger,
      fallback: { success: false, error: "Failed to create story arc." } as { success: boolean; arcId?: string; title?: string; error?: string },
    })() as unknown as Promise<{ success: boolean; arcId?: string; title?: string; error?: string }>;
  }

  // ── Advance story when a mission completes or fails ──

  async advanceStory(
    missionId: string,
    outcome: "completed" | "failed",
  ): Promise<void> {
    await safeExecute({
      fn: async () => {
      // Find the mission's story arc
      const mission = await db.client.mission.findUnique({
        where: { id: missionId },
        select: {
          storyArcId: true,
          storyStep: true,
          assignedTo: true,
          title: true,
        },
      });

      if (!mission?.storyArcId || mission.storyStep === null) return;

      const arc = await db.client.storyArc.findUnique({
        where: { id: mission.storyArcId },
      });
      if (!arc || arc.status !== "active") return;

      const steps = arc.steps as unknown as StoryStep[];
      const currentStep = steps[mission.storyStep];
      if (!currentStep) return;

      // Update step status
      const now = new Date().toISOString();
      if (outcome === "completed") {
        currentStep.status = "completed";
        currentStep.completedAt = now;
      } else {
        currentStep.status = "failed";
        currentStep.failedAt = now;
      }

      // Update narrative context
      const context = arc.narrativeContext as unknown as StoryNarrativeContext;
      context.completedSteps.push({
        step: mission.storyStep,
        outcome: outcome === "completed" ? "success" : "failure",
        summary: `Step ${mission.storyStep + 1}: "${mission.title}" — ${outcome}`,
      });

      // Determine next step
      let nextStep: number | "complete" | "fail" | "adapt";
      if (outcome === "completed") {
        nextStep = currentStep.successBranch;
      } else {
        nextStep = currentStep.failureBranch;
      }

      if (nextStep === "complete") {
        // Story arc completed successfully
        await db.client.storyArc.update({
          where: { id: arc.id },
          data: {
            status: "completed",
            completedAt: new Date(),
            steps: steps as any,
            narrativeContext: context as any,
          },
        });
        this.logger.info({ arcId: arc.id }, "Story arc completed");
        return;
      }

      if (nextStep === "fail") {
        // Story arc failed
        await db.client.storyArc.update({
          where: { id: arc.id },
          data: {
            status: "failed",
            steps: steps as any,
            narrativeContext: context as any,
          },
        });
        this.logger.info({ arcId: arc.id }, "Story arc failed");
        return;
      }

      if (nextStep === "adapt") {
        // The leader orders a contingency step: AI-written, or (GEN3) a
        // template one when the AI cannot. An AI failure no longer fails the arc.
        const adaptedStep = await this.generateAdaptedStep(
          arc,
          mission.storyStep,
          context,
        );
        steps.push(adaptedStep);
        nextStep = steps.length - 1;
      }

      // Advance to next step
      const nextStepNum = typeof nextStep === "number" ? nextStep : 0;
      await db.client.storyArc.update({
        where: { id: arc.id },
        data: {
          currentStep: nextStepNum,
          totalSteps: steps.length, // May have grown if adapted
          steps: steps as any,
          narrativeContext: context as any,
        },
      });

      // Generate the next step's mission
      await this.generateStepMission(arc.id, nextStepNum);
      },
      context: "Advance story",
      logger: this.logger,
    })();
  }

  // ── Generate a mission for a specific story step ──

  private async generateStepMission(
    arcId: string,
    stepNumber: number,
  ): Promise<void> {
    const arc = await db.client.storyArc.findUnique({ where: { id: arcId } });
    if (!arc) return;

    const steps = arc.steps as unknown as StoryStep[];
    const step = steps[stepNumber];
    if (!step) return;

    const context = arc.narrativeContext as unknown as StoryNarrativeContext;

    // Use PersonaService to generate a mission with narrative context
    let title = step.title;
    let description = step.narrativeBrief;

    // Try AI for richer description
    try {
      const persona = await db.client.aIPersona.findUnique({
        where: { id: arc.issuedBy },
      });
      if (persona) {
        const aiResult = await this.generateStepNarrative(
          persona,
          context,
          step,
          stepNumber,
        );
        if (aiResult) {
          title = aiResult.title || title;
          description = aiResult.description || description;
        }
      }
    } catch {
      // Use template defaults
    }

    // Look up template for objectives and rewards
    const { MISSION_TEMPLATES } = await import("./missionTemplatePool");
    const template = MISSION_TEMPLATES.get(step.templateId);

    // Build objectives from template (with generated IDs)
    const objectives = (template?.objectives || []).map(
      (obj: any, i: number) => ({
        id: `obj_${stepNumber}_${i}`,
        type: obj.type,
        description:
          obj.descriptionTemplate || obj.description || `Objective ${i + 1}`,
        target: obj.target,
        current: typeof obj.target === "boolean" ? false : 0,
        required: typeof obj.target === "number" ? obj.target : 1,
        completed: false,
        isBonus: obj.isBonus || false,
        metadata: obj.metadata || {},
      }),
    );

    // Calculate rewards from template scaling
    const playerLevel = context.playerLevel || 1;
    const rewards = template?.rewards
      ? {
          xp:
            (template.rewards.xp?.base || 100) +
            (template.rewards.xp?.perLevel || 10) * playerLevel,
          credits:
            (template.rewards.credits?.base || 50) +
            (template.rewards.credits?.perLevel || 5) * playerLevel,
          reputation: template.rewards.reputation || 0,
          skillPoints: template.rewards.skillPoints || 0,
        }
      : { xp: 100, credits: 50 };

    const timeLimit = template
      ? template.timeLimit.min +
        Math.floor(
          Math.random() * (template.timeLimit.max - template.timeLimit.min),
        )
      : 3600;

    // Provision mission infrastructure (target server, objective files, etc.)
    let targetServerId: string | undefined;
    let provisioned: MissionProvisionResult | null = null;
    if (this.serverContent) {
      await safeExecute({
        fn: async () => {
          const provision =
            await this.serverContent!.provisionMissionInfrastructure(
              {
                title,
                description,
                type: "story",
                difficulty: arc.difficulty,
                objectives,
                ...(arc.factionId ? { factionId: arc.factionId } : {}),
              },
              arc.assignedTo,
            );

          if (provision) {
            provisioned = provision;
            targetServerId = provision.targetServerId;
            for (const patch of provision.objectives) {
              const obj = objectives[patch.index];
              if (obj) {
                obj.metadata = { ...(obj.metadata || {}), ...patch.metadata };
              }
            }
            this.logger.info(
              {
                arcId,
                stepNumber,
                targetServerId: provision.targetServerId,
                patchedObjectives: provision.objectives.length,
                plantedFiles: provision.plantedFiles.length,
              },
              "Story mission infrastructure provisioned",
            );
          }
        },
        context: "Provision story mission infrastructure",
        logger: this.logger,
        silent: true,
      })();
    }

    // Create the mission. If that fails, what was provisioned for it goes —
    // provisioning ran first and was stranded otherwise (discardProvision).
    const discardIfUnsaved = async () => {
      if (provisioned && this.serverContent) {
        await this.serverContent.discardProvision(provisioned, arc.assignedTo).catch((err: unknown) =>
          this.logger.error({ err, arcId, stepNumber }, "Could not discard an unsaved story mission's infrastructure"));
      }
    };
    const mission = await db.client.mission.create({
      data: {
        title,
        description,
        type: "story",
        difficulty: arc.difficulty,
        status: "available",
        assignedTo: arc.assignedTo,
        issuedBy: arc.issuedBy,
        factionId: arc.factionId,
        storyArcId: arcId,
        storyStep: stepNumber,
        objectives: objectives as any,
        reward: rewards as any,
        timeLimit,
        expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000),
        ...(targetServerId ? { targetServerId } : {}),
      },
    }).catch(async (err: unknown) => { await discardIfUnsaved(); throw err; });

    // Register the mission in the player's missionProgress blob.
    //
    // Creating the Mission row is not enough: getPlayerMissions()
    // (missionService.ts:436) reads ONLY playerProgress.missionProgress, and
    // every missionIntegration progress hook filters that same blob. Both the
    // tutorial (tutorialService.ts:957) and the generator write it; story was
    // the sole outlier, which is why story missions never appeared in `missions`
    // and `accept <id>` reported "Mission not assigned to player" — the whole
    // story-arc feature was unreachable even when generation succeeded.
    //
    // Written as "active" to match the tutorial path: a story step is pushed at
    // the player by the narrative, not browsed and accepted from a board.
    if (arc.assignedTo) {
      // Existence check only — the blob itself now comes from the repository,
      // so there is no reason to pull it over the wire here.
      const progress = await db.client.playerProgress.findUnique({
        where: { userId: arc.assignedTo },
        select: { userId: true },
      });

      if (progress) {
        // D3: a story step is pushed at the player by the narrative, so it can
        // land at any moment — including mid-command. Going through the
        // repository means registering it cannot clobber whatever the player
        // was doing.
        await this.playerMissions.put(arc.assignedTo, mission.id, {
          missionId: mission.id,
          userId: arc.assignedTo,
          status: "active",
          objectives: (objectives as Array<Record<string, unknown>>).map(
            (obj) => ({
              ...obj,
              current: typeof obj.target === "number" ? 0 : false,
              completed: false,
            }),
          ),
          startedAt: new Date().toISOString(),
          completedAt: null,
          expiresAt: mission.expiresAt?.toISOString() ?? null,
          storyArcId: arcId,
          storyStep: stepNumber,
        } as never);
      } else {
        this.logger.warn(
          { arcId, missionId: mission.id, userId: arc.assignedTo },
          "No playerProgress row — story mission created but not registered",
        );
      }
    }

    // Mark step as active and record mission ID
    step.status = "active";
    step.missionId = mission.id;
    await db.client.storyArc.update({
      where: { id: arcId },
      data: { steps: steps as any },
    });

    this.logger.info(
      { arcId, stepNumber, missionId: mission.id },
      "Story step mission created",
    );
  }

  // ── AI: Generate story arc plan ──

  private async generateArcPlan(
    persona: { name: string; personality: string; systemPrompt: string },
    faction: { name: string; description: string },
    playerLevel: number,
    difficulty: number,
  ): Promise<{
    title: string;
    description: string;
    steps: StoryStep[];
  }> {
    const numSteps = Math.min(7, Math.max(3, difficulty));

    const prompt = `You are ${persona.name}, leader of ${faction.name}.

Plan a ${numSteps}-step covert operation for a level ${playerLevel} operative.
Difficulty: ${difficulty}/10.

Respond with ONLY valid JSON:
{
  "title": "Operation name (2-4 words)",
  "description": "1-2 sentence premise",
  "steps": [
    {
      "stepNumber": 0,
      "templateId": "data_heist",
      "title": "Step title",
      "narrativeBrief": "What happens in this step",
      "successBranch": 1,
      "failureBranch": "adapt"
    }
  ]
}

Available templateIds: first_blood, silent_entry, data_heist, network_sweep, clean_sweep, chain_reaction, dead_drop, persistent_access, ghost_protocol, intel_gathering, network_probe, deep_extraction, follow_the_trail, network_siege.

The last step's successBranch must be "complete".
For failureBranch: use a step number to skip ahead, "adapt" to create an alternate path, or "fail" to end the arc.`;

    const { enrichWithTopology } = await import("./worldTopologyContext");
    const enrichedSystemPrompt = await enrichWithTopology(persona.systemPrompt, db.client, this.logger);

    // Extended type that preserves raw fields the validator strips
    type ArcPlanWithRaw = {
      premise: string;
      rawTitle?: string;
      steps: Array<{
        title: string;
        description: string;
        templateId?: string;
        successBranch?: string;
        failureBranch?: string;
      }>;
    };

    // Wrapper validator that maps AI's "description" -> "premise" and preserves raw fields
    const arcPlanValidator = (parsed: any): ArcPlanWithRaw | null => {
      if (!parsed) return null;
      if (!parsed.premise && parsed.description) {
        parsed.premise = parsed.description;
      }
      const validated = validateStoryArcPlan(parsed);
      if (!validated) return null;
      return {
        ...validated,
        rawTitle: typeof parsed.title === "string" ? parsed.title : undefined,
        steps: validated.steps.map((s, i: number) => ({
          ...s,
          templateId: (parsed.steps?.[i] as any)?.templateId,
        })),
      };
    };

    const validated = await safeAI<ArcPlanWithRaw | null>({
      kind: "story",
      aiService: this.aiService,
      prompt,
      systemPrompt: enrichedSystemPrompt,
      // Must mirror the prompt above. This previously advertised
      // `"description"` for steps while the prompt asked for `narrativeBrief`,
      // so every retry hint pushed the model toward the *wrong* shape.
      expectedFormat:
        '{ "title": "string", "description": "string", "steps": [{"stepNumber": 0, "templateId": "string", "title": "string", "narrativeBrief": "string", "successBranch": "step number or \\"complete\\"", "failureBranch": "step number, \\"adapt\\" or \\"fail\\""}] }',
      validate: arcPlanValidator,
      fallback: null,
      context: "AI arc plan generation",
      logger: this.logger,
    });

    // GEN3: the AI is never the only source. A story used to be unavailable
    // ("AI failed to generate story arc. Try again.") whenever the model was
    // down or the story budget spent; the leader now plans it from templates.
    const { MISSION_TEMPLATES } = await import("./missionTemplatePool");
    if (!validated) return staticArcPlan(persona, faction, playerLevel, difficulty, MISSION_TEMPLATES);

    // Map validated steps to StoryStep format
    const steps: StoryStep[] = validated.steps.map((s, i: number) => {
      // Parse failureBranch: could be a number, "fail", or "adapt"
      let failureBranch: number | "fail" | "adapt" = "adapt";
      if (s.failureBranch === "fail" || s.failureBranch === "adapt") {
        failureBranch = s.failureBranch;
      } else if (s.failureBranch) {
        const num = parseInt(s.failureBranch, 10);
        if (!isNaN(num)) failureBranch = num;
      }

      return {
        stepNumber: i,
        // An id the pool does not have built a step with NO objectives — a
        // mission that can never complete (requiredObjectivesComplete([]) is
        // false), stalling the arc. Only known templates.
        // Unknown, or above the player's level: the nearest one they have reached.
        templateId: templateForLevel(s.templateId ? [s.templateId] : [], playerLevel, MISSION_TEMPLATES),
        title: s.title,
        narrativeBrief: s.description.substring(0, 300),
        status: "pending" as const,
        successBranch:
          i === validated.steps.length - 1
            ? ("complete" as const)
            : (s.successBranch ? parseInt(s.successBranch, 10) || (i + 1) : i + 1),
        failureBranch,
      };
    });

    // Auto-upgrade failure branches: only the FINAL step can have "fail".
    // Earlier steps get "adapt" so the arc isn't unrecoverable on first mistake.
    for (let i = 0; i < steps.length - 1; i++) {
      if (steps[i]!.failureBranch === "fail") {
        steps[i]!.failureBranch = "adapt";
      }
    }

    return {
      title: (validated.rawTitle || validated.premise).substring(0, 80),
      description: validated.premise,
      steps,
    };
  }

  // ── AI: Generate narrative for a specific step ──

  private async generateStepNarrative(
    persona: { name: string; systemPrompt: string },
    context: StoryNarrativeContext,
    step: StoryStep,
    stepNumber: number,
  ): Promise<{ title: string; description: string } | null> {
    const previousSummary =
      context.completedSteps.map((s) => `  ${s.summary}`).join("\n") ||
      "  (This is the first step)";

    const prompt = `You are ${context.leaderName} of ${context.factionName}.

Story premise: ${context.premise}

Previous steps:
${previousSummary}

Current step ${stepNumber + 1}: "${step.title}"
Brief: ${step.narrativeBrief}

Write a mission briefing for this step. Respond with JSON:
{
  "title": "Mission title (under 60 chars)",
  "description": "2-3 sentence briefing referencing previous events"
}`;

    const { enrichWithTopology } = await import("./worldTopologyContext");
    const enrichedSystemPrompt = await enrichWithTopology(persona.systemPrompt, db.client, this.logger);

    const validated = await safeAI<{ title: string; description: string } | null>({
      kind: "story",
      aiService: this.aiService,
      prompt,
      systemPrompt: enrichedSystemPrompt,
      expectedFormat: '{ "title": "string (3-80 chars)", "description": "string (10-500 chars)" }',
      validate: validateMissionOutput,
      fallback: () => fallbackStoryStep(step.title),
      context: "Generate step narrative",
      logger: this.logger,
      retry: true,
      onRetrySuccess: async (retryResult) => {
        // Update the mission if it was already created
        if (step.missionId && retryResult) {
          await db.client.mission.update({
            where: { id: step.missionId },
            data: { title: retryResult.title, description: retryResult.description },
          });
        }
      },
    });

    if (!validated) return null;

    return {
      title: validated.title || step.title,
      description: validated.description || step.narrativeBrief,
    };
  }

  // ── AI: Generate an adapted step after failure ──

  private async generateAdaptedStep(
    arc: { issuedBy: string; difficulty: number },
    failedStepNumber: number,
    context: StoryNarrativeContext,
  ): Promise<StoryStep> {
    const persona = await db.client.aIPersona.findUnique({
      where: { id: arc.issuedBy },
    });
    const nextNum = context.completedSteps.length + 1;
    const { MISSION_TEMPLATES } = await import("./missionTemplatePool");
    // GEN3: a failed step used to FAIL THE WHOLE ARC whenever the AI could not
    // write the contingency (down, invalid output, budget spent). The leader
    // now falls back to a template contingency instead.
    if (!persona) return staticAdaptedStep(nextNum, arc.difficulty, context, MISSION_TEMPLATES);

    const prompt = `You are ${context.leaderName} of ${context.factionName}.

Story: ${context.premise}
The operative FAILED step ${failedStepNumber + 1}. The mission was compromised.

Create an adapted follow-up step that accounts for the failure. Respond with JSON:
{
  "templateId": "one of: silent_entry, data_heist, clean_sweep, ghost_protocol, dead_drop",
  "title": "Adapted step title",
  "narrativeBrief": "What changed because of the failure and what must be done now"
}`;

    const { enrichWithTopology } = await import("./worldTopologyContext");
    const enrichedSystemPrompt = await enrichWithTopology(persona.systemPrompt, db.client, this.logger);

    const validateAdaptedStep = (parsed: any): { templateId: string; title: string; narrativeBrief: string } | null => {
      if (!parsed || typeof parsed !== "object") return null;
      return {
        templateId: templateForLevel(typeof parsed.templateId === "string" ? [parsed.templateId] : [], context.playerLevel, MISSION_TEMPLATES),
        title: (typeof parsed.title === "string" ? parsed.title.trim() : "Contingency Plan").substring(0, 80),
        narrativeBrief: (typeof parsed.narrativeBrief === "string" ? parsed.narrativeBrief.trim() : "Plans have changed. Adapt.").substring(0, 300),
      };
    };

    const validated = await safeAI<{ templateId: string; title: string; narrativeBrief: string } | null>({
      kind: "story",
      aiService: this.aiService,
      prompt,
      systemPrompt: enrichedSystemPrompt,
      expectedFormat: '{ "templateId": "string", "title": "string", "narrativeBrief": "string" }',
      validate: validateAdaptedStep,
      fallback: null,
      context: "Generate adapted step",
      logger: this.logger,
    });

    if (!validated) return staticAdaptedStep(nextNum, arc.difficulty, context, MISSION_TEMPLATES);

    return {
      stepNumber: nextNum,
      templateId: validated.templateId,
      title: validated.title,
      narrativeBrief: validated.narrativeBrief,
      status: "pending" as const,
      successBranch: "complete" as const, // Adapted steps lead to completion
      failureBranch: "fail" as const, // Second failure ends the arc
    };
  }

  // ── Query helpers ──

  async getPlayerStoryArcs(userId: string): Promise<any[]> {
    return db.client.storyArc.findMany({
      where: { assignedTo: userId },
      orderBy: { createdAt: "desc" },
      include: {
        faction: { select: { name: true } },
        persona: { select: { name: true } },
      },
    });
  }

  /**
   * One of the PLAYER'S arcs, by full id or the 16-char prefix `story` lists.
   *
   * A4: this was `getStoryArc(arcId)` — any arc, anyone's, by full id only.
   * The listing prints a prefix, so no arc could be opened from what the
   * player was shown; and with a full id, `story <id>` showed another
   * player's arc (only abandon checked `assignedTo`). Scoping the lookup to
   * the caller's own arcs fixes both.
   */
  async findPlayerArc(userId: string, idOrPrefix: string): Promise<IdResolution<any>> {
    return resolveIdOrPrefix(
      idOrPrefix,
      (id) => this.getPlayerArcWhere({ id, assignedTo: userId }).then((r) => r[0] ?? null),
      (prefix) => this.getPlayerArcWhere({ id: { startsWith: prefix }, assignedTo: userId }, 2),
    );
  }

  private async getPlayerArcWhere(where: Prisma.StoryArcWhereInput, take = 1): Promise<any[]> {
    return db.client.storyArc.findMany({
      where,
      take,
      include: {
        faction: { select: { name: true } },
        persona: { select: { name: true } },
        missions: {
          select: { id: true, title: true, status: true, storyStep: true },
        },
      },
    });
  }

  async abandonStoryArc(
    userId: string,
    arcId: string,
  ): Promise<{ success: boolean; error?: string }> {
    const arc = await db.client.storyArc.findUnique({ where: { id: arcId } });
    if (!arc) return { success: false, error: "Story arc not found." };
    if (arc.assignedTo !== userId)
      return { success: false, error: "Not your story arc." };
    if (arc.status !== "active")
      return { success: false, error: `Story arc is ${arc.status}.` };

    await db.client.storyArc.update({
      where: { id: arcId },
      data: { status: "abandoned" },
    });

    // Also abandon any active missions in this arc
    await db.client.mission.updateMany({
      where: {
        storyArcId: arcId,
        status: { in: ["available", "assigned", "active"] },
      },
      data: { status: "failed" },
    });

    return { success: true };
  }
}

export default StoryMissionService;

// ═══════════════════════════════════════════════════════════════════
// GEN3: static story content — the AI enriches, it is never the only source
// ═══════════════════════════════════════════════════════════════════

type TemplatePool = ReadonlyMap<string, { minLevel?: number }>;

/**
 * The best-fitting template among `ids` for this level: the most advanced one
 * the player has reached. If they have reached none of them, the most advanced
 * one they have reached in the whole pool — a story step is never above the
 * player's level (arcs have no level gate of their own, and offers do). Only a
 * pool with nothing at their level gives its easiest template.
 */
export function templateForLevel(ids: readonly string[], playerLevel: number, pool: TemplatePool): string {
  const level = (id: string) => pool.get(id)?.minLevel ?? 1;
  const best = (cands: readonly string[]) => {
    const known = cands.filter((id) => pool.has(id));
    const reached = known.filter((id) => level(id) <= playerLevel);
    return reached.sort((a, b) => level(a) - level(b)).at(-1);
  };
  return best(ids) ?? best([...pool.keys()]) ?? [...pool.keys()].sort((a, b) => level(a) - level(b))[0] ?? "first_blood";
}

const STATIC_OPERATION_NAMES = ["Glass Harbor", "Low Tide", "Paper Lantern", "Cold Relay", "Silent Ledger", "Grey Meridian"];

/** A story arc planned without the AI: recon, entry, the take, and an endgame at difficulty 5+. */
export function staticArcPlan(
  persona: { name: string },
  faction: { name: string },
  playerLevel: number,
  difficulty: number,
  pool: TemplatePool,
): { title: string; description: string; steps: StoryStep[] } {
  const stages: Array<{ ids: string[]; title: string; brief: string }> = [
    { ids: ["network_probe", "intel_gathering", "follow_the_trail"], title: "Eyes Inside",
      brief: `${persona.name} needs to know what ${faction.name} is up against before anyone moves. Map the target.` },
    { ids: ["first_blood", "silent_entry", "clean_sweep", "persistent_access"], title: "Quiet Entry",
      brief: "The map is drawn. Get inside without lighting up their monitors." },
    { ids: ["data_heist", "dead_drop", "deep_extraction"], title: "The Take",
      brief: `You are in. Take what ${persona.name} sent you for and get out clean.` },
  ];
  if (difficulty >= 5) {
    stages.push({ ids: ["chain_reaction", "ghost_protocol", "network_siege"], title: "Endgame",
      brief: "One last push. Finish it before they understand what happened." });
  }
  const steps: StoryStep[] = stages.map((stage, i) => ({
    stepNumber: i,
    templateId: templateForLevel(stage.ids, playerLevel, pool),
    title: stage.title,
    narrativeBrief: stage.brief,
    status: "pending" as const,
    successBranch: i === stages.length - 1 ? ("complete" as const) : i + 1,
    // As for AI arcs: only the final step can end the arc on a failure.
    failureBranch: i === stages.length - 1 ? ("fail" as const) : ("adapt" as const),
  }));
  const name = STATIC_OPERATION_NAMES[Math.floor(Math.random() * STATIC_OPERATION_NAMES.length)]!;
  return {
    title: `Operation ${name}`,
    description: `${persona.name} has a job for a trusted operative: a quiet operation against a target that matters to ${faction.name}.`,
    steps,
  };
}

/** The contingency step a leader orders after a failure, without the AI. */
export function staticAdaptedStep(
  stepNumber: number,
  difficulty: number,
  context: { leaderName: string; playerLevel: number },
  pool: TemplatePool,
): StoryStep {
  const wanted = difficulty <= 3 ? "silent_entry" : difficulty <= 6 ? "dead_drop" : "ghost_protocol";
  return {
    stepNumber,
    templateId: templateForLevel([wanted], context.playerLevel, pool),
    title: "Contingency Plan",
    narrativeBrief: `${context.leaderName}: "That op was blown. We go in another way — quieter, and from a different side."`,
    status: "pending" as const,
    successBranch: "complete" as const,
    failureBranch: "fail" as const,
  };
}
