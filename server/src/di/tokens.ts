/**
 * Dependency Injection Tokens
 *
 * Define injection tokens as const strings for type-safe DI.
 * These are used with the @inject() decorator to specify dependencies.
 */

// External Dependencies
export const LOGGER = "Logger";
export const SOCKET_IO = "SocketIO";
export const PRISMA_CLIENT = "PrismaClient";

// Repositories — the single writer for a table (Phase 3 D4/D5/D8)
export const PLAYER_PROGRESS_REPOSITORY = "PlayerProgressRepository";
export const USER_REPOSITORY = "UserRepository";
export const PLAYER_MISSION_REPOSITORY = "PlayerMissionRepository";

// Core Services
export const GAME_STATE_MANAGER = "GameStateManager";
export const PROGRESS_SERVICE = "ProgressService";
export const EVENT_SERVICE = "EventService";
export const SHOP_SERVICE = "ShopService";
export const INVENTORY_SERVICE = "InventoryService";
export const MISSION_SERVICE = "MissionService";
export const SERVER_SERVICE = "ServerService";
export const HACK_SERVICE = "HackService";
export const HACK_COUNTERMEASURE_SERVICE = "HackCountermeasureService";
export const FILE_SERVICE = "FileService";
export const MESSAGE_SERVICE = "MessageService";
export const MESSAGE_ENCRYPTION_SERVICE = "MessageEncryptionService";
export const CHAT_SERVICE = "ChatService";
export const FORUM_SERVICE = "ForumService";
export const AUTH_SERVICE = "AuthService";
export const ACCOUNT_ADMIN_SERVICE = "AccountAdminService";
export const BOUNTY_SERVICE = "BountyService";
export const FORUM_ACCESS_SERVICE = "ForumAccessService";
export const FORUM_MODERATION_SERVICE = "ForumModerationService";
export const FORUM_CONTENT_SERVICE = "ForumContentService";
export const PLAYER_PRESENCE_SERVICE = "PlayerPresenceService";
export const MEMORY_SERVICE = "MemoryService";
export const COMMAND_PROCESSOR = "CommandProcessor";
export const IP_SERVICE = "IPService";
export const CACHE_SERVICE = "CacheService";

// Mission Services
export const MISSION_INTEGRATION_SERVICE = "MissionIntegrationService";
export const MISSION_GENERATOR_SERVICE = "MissionGeneratorService";

// Server Content
export const SERVER_CONTENT_SERVICE = "ServerContentService";
export const CONTENT_QUEUE_SERVICE = "ContentQueueService";

// Reputation
export const REPUTATION_ENGINE = "ReputationEngine";

// Territory & Resources (Phase 3)
export const RESOURCE_SERVICE = "ResourceService";
export const CONTEST_SERVICE = "ContestService";

// Phase 5: AI Services
export const FACTION_SERVICE = "FactionService";
export const AI_SERVICE = "AIService";
export const PERSONA_SERVICE = "PersonaService";
export const PERSONA_MISSION_GEN_SERVICE = "PersonaMissionGenService";
export const PERSONA_ACTION_SERVICE = "PersonaActionService";
export const AI_SCHEDULER_SERVICE = "AISchedulerService";

// Phase 5: Warfare, Alias, DarkNet, Censorship
export const WARFARE_SERVICE = "WarfareService";
export const ALIAS_SERVICE = "AliasService";
export const DARKNET_DISCOVERY_SERVICE = "DarkNetDiscoveryService";
export const CENSORSHIP_SERVICE = "CensorshipService";

// Faction Knowledge
export const FACTION_KNOWLEDGE_SERVICE = "FactionKnowledgeService";

// Network Topology
export const NETWORK_TOPOLOGY_SERVICE = "NetworkTopologyService";

// PvP Hacking Improvements
export const BACKDOOR_SERVICE = "BackdoorService";
export const TRACE_SERVICE = "TraceService";

// Dynamic Content
export const DYNAMIC_CONTENT_SERVICE = "DynamicContentService";

// Story Missions
export const STORY_MISSION_SERVICE = "StoryMissionService";

// Leaderboard & Achievements
export const LEADERBOARD_SERVICE = "LeaderboardService";
export const ACHIEVEMENT_SERVICE = "AchievementService";

// Tutorial
export const TUTORIAL_SERVICE = "TutorialService";

// Story Progression
export const STORY_PROGRESSION_SERVICE = "StoryProgressionService";

// Architect Intervention Executor
export const ARCHITECT_INTERVENTION_EXECUTOR = "ArchitectInterventionExecutor";

// DarkNet Dungeon
export const DARKNET_DUNGEON_SERVICE = "DarkNetDungeonService";

// Key Fragment / Endgame
export const KEY_FRAGMENT_SERVICE = "KeyFragmentService";

// Connection Challenge
export const CONNECTION_CHALLENGE_SERVICE = "ConnectionChallengeService";

// Content Draft (AI-created content review pipeline)
export const CONTENT_DRAFT_SERVICE = "ContentDraftService";

// Reference Validation (AI content coherence — backfill missing servers/forums)
export const REFERENCE_VALIDATION_SERVICE = "ReferenceValidationService";
export const WORLD_GROWTH_SERVICE = "WorldGrowthService";

// Epoch Scheduling (timed story events)
export const EPOCH_SCHEDULER_SERVICE = "EpochSchedulerService";

// NPC reactions (server owners respond to intrusions in character)
export const NPC_REACTION_SERVICE = "NpcReactionService";

// Deferred persona mail (in-character reply delay + AI load smoothing)
export const PERSONA_MAIL_QUEUE_SERVICE = "PersonaMailQueueService";
