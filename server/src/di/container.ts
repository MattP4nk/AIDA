/**
 * Dependency Injection Container Configuration
 *
 * This file sets up the tsyringe DI container and registers all services.
 * Services are registered as singletons by default to maintain state.
 */

import "reflect-metadata";
import { container } from "tsyringe";
import { PrismaClient } from "@prisma/client";
import type { GameIO } from "../sockets/types";
import { Logger } from "pino";

// Repositories
import PlayerProgressRepository from "../repositories/playerProgressRepository";
import PlayerMissionRepository from "../repositories/playerMissionRepository";

// Import all services
import GameStateManager from "../services/gameStateManager";
import ProgressService from "../services/progressService";
import EventService from "../services/eventService";
import IPService from "../services/ipService";
import { CacheService } from "../services/cacheService";
import ShopService from "../services/shopService";
import { InventoryService } from "../services/inventoryService";
import MissionService from "../services/missionService";
import ServerService from "../services/serverService";
import HackService from "../services/hackService";
import { HackCountermeasureService } from "../services/hackCountermeasureService";
import FileService from "../services/fileService";
import MessageService from "../services/messageService";
import { MessageEncryptionService } from "../services/messageEncryptionService";
import { ChatService } from "../services/chatService";
import ForumService from "../services/forumService";
import { AuthService } from "../services/authService";
import { AccountAdminService } from "../services/accountAdminService";
import { BountyService } from "../services/bountyService";
import { UserRepository } from "../repositories/userRepository";
import { ForumAccessService } from "../services/forumAccessService";
import { ForumModerationService } from "../services/forumModerationService";
import { ForumContentService } from "../services/forumContentService";
import PlayerPresenceService from "../services/playerPresenceService";
import MemoryService from "../services/memoryService";
import CommandProcessor from "../services/commandProcessor";
import { FactionService } from "../services/factionService";
import { ReputationEngine } from "../services/reputationEngine";
import { AIService } from "../services/aiService";
import { PersonaService } from "../services/personaService";
import { NpcReactionService } from "../services/npcReactionService";
import { PersonaMailQueueService } from "../services/personaMailQueueService";
import { PersonaMissionGenService } from "../services/personaMissionGenService";
import { PersonaActionService } from "../services/personaActionService";
import AISchedulerService from "../services/aiSchedulerService";
import MissionIntegrationService from "../services/missionIntegration";
import MissionGeneratorService from "../services/missionGenerator";
import { ServerContentService } from "../services/serverContentService";
import { ContentQueueService } from "../services/contentQueueService";
import ResourceService from "../services/resourceService";
import ContestService from "../services/contestService";
import WarfareService from "../services/warfareService";
import AliasService from "../services/aliasService";
import DarkNetDiscoveryService from "../services/darknetDiscoveryService";
import CensorshipService from "../services/censorshipService";
import { FactionKnowledgeService } from "../services/factionKnowledgeService";
import { NetworkTopologyService } from "../services/networkTopologyService";
import BackdoorService from "../services/backdoorService";
import TraceService from "../services/traceService";
import { DynamicContentService } from "../services/dynamicContentService";
import { StoryMissionService } from "../services/storyMissionService";
import { LeaderboardService } from "../services/leaderboardService";
import { AchievementService } from "../services/achievementService";
import { TutorialService } from "../services/tutorialService";
import { StoryProgressionService } from "../services/storyProgressionService";
import { ArchitectInterventionExecutor } from "../services/architectInterventionExecutor";
import { DarkNetDungeonService } from "../services/darknetDungeonService";
import { KeyFragmentService } from "../services/keyFragmentService";
import { ConnectionChallengeService } from "../services/connectionChallengeService";
import { ContentDraftService } from "../services/contentDraftService";
import { ReferenceValidationService } from "../services/referenceValidationService";
import { WorldGrowthService } from "../services/worldGrowthService";
import { EpochSchedulerService } from "../services/epochSchedulerService";

import * as TOKENS from "./tokens";

/**
 * Initialize and configure the DI container
 */
export function setupContainer(
  io: GameIO,
  prismaClient: PrismaClient,
  logger: Logger,
): void {
  // Register external dependencies
  container.registerInstance(TOKENS.LOGGER, logger);
  container.registerInstance(TOKENS.SOCKET_IO, io);
  container.registerInstance(TOKENS.PRISMA_CLIENT, prismaClient);

  // Repositories
  container.registerSingleton(
    TOKENS.PLAYER_PROGRESS_REPOSITORY,
    PlayerProgressRepository,
  );
  container.registerSingleton(TOKENS.USER_REPOSITORY, UserRepository);
  container.registerSingleton(
    TOKENS.PLAYER_MISSION_REPOSITORY,
    PlayerMissionRepository,
  );

  // Core Services
  container.registerSingleton(TOKENS.GAME_STATE_MANAGER, GameStateManager);
  container.registerSingleton(TOKENS.PROGRESS_SERVICE, ProgressService);
  container.registerSingleton(TOKENS.EVENT_SERVICE, EventService);
  container.registerSingleton(TOKENS.IP_SERVICE, IPService);
  container.registerSingleton(TOKENS.CACHE_SERVICE, CacheService);

  // Feature Services
  container.registerSingleton(TOKENS.SHOP_SERVICE, ShopService);
  container.registerSingleton(TOKENS.INVENTORY_SERVICE, InventoryService);
  container.registerSingleton(TOKENS.MISSION_SERVICE, MissionService);
  container.registerSingleton(
    TOKENS.MISSION_INTEGRATION_SERVICE,
    MissionIntegrationService,
  );
  container.registerSingleton(
    TOKENS.MISSION_GENERATOR_SERVICE,
    MissionGeneratorService,
  );
  container.registerSingleton(
    TOKENS.SERVER_CONTENT_SERVICE,
    ServerContentService,
  );
  container.registerSingleton(TOKENS.CONTENT_QUEUE_SERVICE, ContentQueueService);
  container.registerSingleton(TOKENS.SERVER_SERVICE, ServerService);
  container.registerSingleton(TOKENS.HACK_COUNTERMEASURE_SERVICE, HackCountermeasureService);
  container.registerSingleton(TOKENS.HACK_SERVICE, HackService);
  container.registerSingleton(TOKENS.FILE_SERVICE, FileService);
  container.registerSingleton(TOKENS.MESSAGE_ENCRYPTION_SERVICE, MessageEncryptionService);
  container.registerSingleton(TOKENS.CHAT_SERVICE, ChatService);
  container.registerSingleton(TOKENS.MESSAGE_SERVICE, MessageService);
  container.registerSingleton(TOKENS.AUTH_SERVICE, AuthService);
  container.registerSingleton(TOKENS.ACCOUNT_ADMIN_SERVICE, AccountAdminService);
  container.registerSingleton(TOKENS.BOUNTY_SERVICE, BountyService);
  container.registerSingleton(TOKENS.FORUM_ACCESS_SERVICE, ForumAccessService);
  container.registerSingleton(TOKENS.FORUM_MODERATION_SERVICE, ForumModerationService);
  container.registerSingleton(TOKENS.FORUM_CONTENT_SERVICE, ForumContentService);
  container.registerSingleton(TOKENS.FORUM_SERVICE, ForumService);
  container.registerSingleton(
    TOKENS.PLAYER_PRESENCE_SERVICE,
    PlayerPresenceService,
  );
  container.registerSingleton(TOKENS.MEMORY_SERVICE, MemoryService);
  container.registerSingleton(TOKENS.COMMAND_PROCESSOR, CommandProcessor);
  container.registerSingleton(TOKENS.FACTION_SERVICE, FactionService);
  container.registerSingleton(TOKENS.REPUTATION_ENGINE, ReputationEngine);
  container.registerSingleton(TOKENS.AI_SERVICE, AIService);
  container.registerSingleton(TOKENS.PERSONA_MISSION_GEN_SERVICE, PersonaMissionGenService);
  container.registerSingleton(TOKENS.PERSONA_ACTION_SERVICE, PersonaActionService);
  container.registerSingleton(TOKENS.PERSONA_SERVICE, PersonaService);
  container.registerSingleton(TOKENS.NPC_REACTION_SERVICE, NpcReactionService);
  container.registerSingleton(TOKENS.PERSONA_MAIL_QUEUE_SERVICE, PersonaMailQueueService);
  container.registerSingleton(TOKENS.AI_SCHEDULER_SERVICE, AISchedulerService);

  // Territory & Resources (Phase 3)
  container.registerSingleton(TOKENS.RESOURCE_SERVICE, ResourceService);
  container.registerSingleton(TOKENS.CONTEST_SERVICE, ContestService);

  // Phase 5: Warfare, Alias, DarkNet, Censorship
  container.registerSingleton(TOKENS.WARFARE_SERVICE, WarfareService);
  container.registerSingleton(TOKENS.ALIAS_SERVICE, AliasService);
  container.registerSingleton(
    TOKENS.DARKNET_DISCOVERY_SERVICE,
    DarkNetDiscoveryService,
  );
  container.registerSingleton(TOKENS.CENSORSHIP_SERVICE, CensorshipService);

  // Faction Knowledge
  container.registerSingleton(
    TOKENS.FACTION_KNOWLEDGE_SERVICE,
    FactionKnowledgeService,
  );

  // Network Topology
  container.registerSingleton(
    TOKENS.NETWORK_TOPOLOGY_SERVICE,
    NetworkTopologyService,
  );

  // PvP Hacking Improvements
  container.registerSingleton(TOKENS.BACKDOOR_SERVICE, BackdoorService);
  container.registerSingleton(TOKENS.TRACE_SERVICE, TraceService);

  // Dynamic Content
  container.registerSingleton(
    TOKENS.DYNAMIC_CONTENT_SERVICE,
    DynamicContentService,
  );

  // Story Missions
  container.registerSingleton(
    TOKENS.STORY_MISSION_SERVICE,
    StoryMissionService,
  );

  // Leaderboard & Achievements
  container.registerSingleton(TOKENS.LEADERBOARD_SERVICE, LeaderboardService);
  container.registerSingleton(TOKENS.ACHIEVEMENT_SERVICE, AchievementService);

  // Tutorial
  container.registerSingleton(TOKENS.TUTORIAL_SERVICE, TutorialService);

  // Story Progression
  container.registerSingleton(
    TOKENS.STORY_PROGRESSION_SERVICE,
    StoryProgressionService,
  );

  // Architect Intervention Executor
  container.registerSingleton(
    TOKENS.ARCHITECT_INTERVENTION_EXECUTOR,
    ArchitectInterventionExecutor,
  );

  // DarkNet Dungeon Service
  container.registerSingleton(
    TOKENS.DARKNET_DUNGEON_SERVICE,
    DarkNetDungeonService,
  );

  // Key Fragment / Endgame
  container.registerSingleton(TOKENS.KEY_FRAGMENT_SERVICE, KeyFragmentService);

  // Connection Challenge
  container.registerSingleton(TOKENS.CONNECTION_CHALLENGE_SERVICE, ConnectionChallengeService);

  // Content Draft (AI review pipeline)
  container.registerSingleton(TOKENS.CONTENT_DRAFT_SERVICE, ContentDraftService);

  // Reference Validation (AI content coherence)
  container.registerSingleton(TOKENS.REFERENCE_VALIDATION_SERVICE, ReferenceValidationService);
  container.registerSingleton(TOKENS.WORLD_GROWTH_SERVICE, WorldGrowthService);

  // Epoch Scheduler (timed story events)
  container.registerSingleton(TOKENS.EPOCH_SCHEDULER_SERVICE, EpochSchedulerService);

  logger.info("DI Container initialized with all services");
}

// Alias for backward compatibility
export const initializeContainer = setupContainer;

/** Get a service from the container. Lives in the leaf module ./resolve — see there. */
export { getService } from "./resolve";

/**
 * Clear all registrations (useful for testing)
 */
export function clearContainer(): void {
  container.clearInstances();
}

export { container };
