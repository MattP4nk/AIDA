/**
 * AI and NPC forum content: generated posts and replies, first-boot population.
 *
 * A8: split out of forumService.ts (3,102 lines). Methods moved verbatim; only
 * calls into another forum domain were re-pointed (`this.x(` -> `this.access.x(`).
 */
import { shownAs } from "../utils/publicIdentity";
import { prisma } from "../database/client";
import { resolveAiPersonaUserId, resolveNpcHandleUserId } from "../utils/aiUserIdentity";
import type { Post, PostReply } from "@prisma/client";
import { injectable, inject } from "tsyringe";
import type { GameIO } from "../sockets/types";
import type { Logger } from "pino";
import { safeAI } from "../utils/safeExecute";
import { AI_SERVICE, LOGGER, MESSAGE_SERVICE, SOCKET_IO } from "../di/tokens";
import { validateForumPosts, validateForumReply, type ValidatedForumReply } from "../utils/aiOutputValidator";
import { FORUM_THREAD_POOL, forumPoolKey } from "../content/forumThreads";
import { pickUnusedSome } from "../content/pick";
import { FORUM_MIN_THREADS, NPC_DM_ANSWERS_PER_PLAYER_PER_HOUR, NPC_FORUM_ANSWERS_PER_PLAYER_PER_HOUR } from "../config/gameBalance";
import { NPC_ANSWER_POOL, NPC_DM_POOL } from "../content/npcAnswers";
import { forumHandle } from "../utils/forumHandle";
import { LEADER_PITCHES, LEADER_RECRUIT_ANSWERS, factionsNamedIn } from "../content/recruiting";
import { Prisma } from "@prisma/client";

/** What answerPlayer did. */
export type NpcAnswer = { replyId: string; by: string; source: "ai" | "pool" } | { skipped: string };

/** A forum handle as stored: lowercase, safe characters, at most 30. */
function npcHandle(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9_.-]/g, "_").slice(0, 30);
}

/** Each faction forum's pinned post from its leader. */
const LEADER_STICKIES: Record<string, { title: string; content: string }> = {
  garrison: {
    title: "OFFICIAL: Standing Orders & Briefing Protocol",
    content: "All operatives must review current briefings before field deployment. Maintain OPSEC at all times. Report suspicious activity through proper channels. Unauthorized disclosures will be prosecuted under Section 7.",
  },
  dothackers: {
    title: "READ FIRST: Assembly Rules & Opsec",
    content: "Welcome to the Assembly. Rules: 1) No snitches. 2) Encrypt everything. 3) Share knowledge freely. 4) If Garrison or CyberCorp come knocking, you were never here. Stay sharp. Stay free.",
  },
  cybercorp: {
    title: "MEMO: Employee Forum Guidelines & Updates",
    content: "Welcome to the CyberCorp Employee Portal. Please keep discussions professional and aligned with company values. All communications are monitored per your employment agreement. Contact HR for policy questions.",
  },
};

/**
 * Reserve one of a player's hourly NPC answers BEFORE the slow AI call, so a
 * burst of posts or DMs cannot all pass the cap while the first is still
 * waiting on the model. (Checking first and writing `[...recent, now]` after
 * the call let 15 quick replies through a cap of 6, and each write dropped
 * the others' timestamps.) Returns the release for a path that ends up
 * sending nothing, or null when the cap is reached. A path that throws keeps
 * its unit: the cap errs toward fewer answers, never more.
 */
function reserveHourly(log: Map<string, number[]>, playerId: string, cap: number): (() => void) | null {
  const now = Date.now();
  const recent = (log.get(playerId) ?? []).filter((t) => now - t < 3_600_000);
  log.set(playerId, recent);
  if (recent.length >= cap) return null;
  recent.push(now);
  return () => {
    const live = log.get(playerId);
    const i = live ? live.indexOf(now) : -1;
    if (i >= 0) live!.splice(i, 1);
  };
}

@injectable()
export class ForumContentService {
  private io: GameIO;

  constructor(
    @inject(SOCKET_IO) io: GameIO,
    @inject(LOGGER) private logger: Logger,
  ) {
    this.io = io;
  }

  /**
   * Create a forum post from an AI persona
   *
   * PHASE 5: AI forum posting (bypasses membership requirements)
   */
  public async createAIPost(
    personaId: string,
    forumId: string,
    title: string,
    content: string,
  ): Promise<Post> {
    try {
      // Get AI persona info
      const persona = await prisma.aIPersona.findUnique({
        where: { id: personaId },
        include: { faction: true },
      });

      if (!persona) {
        throw new Error("AI Persona not found");
      }

      // Get or create AI user ID
      // Shared resolver — this used to allocate an IP from the PLAYER range via
      // ipService, which worked but put AI accounts in player address space.
      const aiUserId = await resolveAiPersonaUserId(personaId, persona.name);

      // Auto-register as forum member if not already
      const memberKey = {
        userId: aiUserId,
        forumId,
      };

      let member = await prisma.forumMember.findUnique({
        where: { userId_forumId: memberKey },
      });

      if (!member) {
        member = await prisma.forumMember.create({
          data: {
            ...memberKey,
            handle: persona.name,
            reputation: 100, // AI starts with high rep
            postCount: 0,
          },
        });
      }

      // Create post
      const post = await prisma.post.create({
        data: {
          forumId,
          authorId: aiUserId,
          authorHandle: persona.name,
          title,
          content,
          isSticky: false,
          isPinned: false,
          storyRelevant: false, // Can be set later if GM posts clues
        },
      });

      // Update member post count
      await prisma.forumMember.update({
        where: { userId_forumId: memberKey },
        data: {
          postCount: {
            increment: 1,
          },
        },
      });

      // Emit event
      if (this.io) {
        this.io.to(`forum:${forumId}`).emit("forum:new-post", {
          postId: post.id,
          title: post.title,
          author: persona.name,
          isAI: true,
        });
      }

      return post;
    } catch (error) {
      this.logger.error({ err: error }, "Error creating AI post");
      throw error;
    }
  }

  // ═══════════════════════════════════════════════════════════════════════
  // FORUM CONTENT POPULATION — AI-generated NPC posts on startup
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * SEED1b: stock every forum that holds fewer than FORUM_MIN_THREADS posts —
   * from its kind's pool first (content/forumThreads.ts), the AI only once
   * the pool is spent — and give each faction forum its leader's sticky.
   * Per forum and re-entrant: called at boot (index.ts).
   *
   * This used to skip if ANY forum had a post — the seed writes 11, so it
   * never ran — and nothing called it anyway (its doc said index.ts did).
   * Returns the number of posts added.
   */
  public async populateForumContent(): Promise<number> {
    const forums = await prisma.forum.findMany({ include: { faction: true } });
    let added = 0;
    for (const forum of forums) {
      try {
        added += await this.stockForum(forum);
      } catch (err) {
        this.logger.error({ err, forumId: forum.id, forumName: forum.name }, "Failed to stock forum");
      }
    }
    if (added > 0) this.logger.info({ added, forums: forums.length }, "Forums stocked");
    return added;
  }

  /** SEED1b: one forum — see populateForumContent. Returns posts added. */
  public async stockForum(forum: any): Promise<number> {
    let added = 0;
    // A faction's OWN forum. Not any forum with a factionId: the honeypot
    // belongs to CyberCorp, and its Employee Guidelines memo pinned there
    // (as the code before SEED1b did) gives the trap away.
    if (forum.factionId && forum.category === "faction" && !forum.isHoneypot) added += await this.ensureLeaderSticky(forum);
    if (forum.category === "recruitment") added += await this.ensureLeaderPitches(forum.id);

    const existing = await prisma.post.findMany({ where: { forumId: forum.id }, select: { title: true } });
    const missing = FORUM_MIN_THREADS - existing.length;
    if (missing <= 0) return added;

    const key = forumPoolKey({ isHoneypot: forum.isHoneypot, category: forum.category, factionShortName: forum.faction?.shortName ?? null });
    const used = new Set(existing.map((p) => p.title));
    // A pinned thread (the hub's house rules) is never left to the draw.
    const pool = FORUM_THREAD_POOL[key];
    const pinned = pool.filter((t) => t.pinned && !used.has(t.title)).slice(0, missing);
    const threads = [...pinned, ...pickUnusedSome(pool.filter((t) => !t.pinned), used, (t) => t.title, missing - pinned.length)];
    for (const thread of threads) {
      const post = await this.createNPCPost(forum.id, thread);
      if (thread.pinned) await prisma.post.update({ where: { id: post.id }, data: { isSticky: true, isPinned: true } });
      for (const reply of thread.replies ?? []) await this.createNPCReply(post.id, forum.id, reply);
      added++;
    }

    // The pool is spent for this forum: the AI writes the rest.
    if (threads.length < missing) {
      try {
        added += await this.generateForumPosts(forum);
      } catch (err) {
        this.logger.warn({ err, forumId: forum.id }, "AI forum posts failed — the forum keeps its pool threads");
      }
    }
    return added;
  }

  /** A pool reply, by an NPC handle, on a post. */
  private async createNPCReply(postId: string, forumId: string, reply: { authorHandle: string; authorPersonality: string; content: string }): Promise<void> {
    const handle = npcHandle(reply.authorHandle);
    const authorId = await resolveNpcHandleUserId(handle);
    await prisma.forumMember.upsert({
      where: { userId_forumId: { userId: authorId, forumId } },
      create: { userId: authorId, forumId, handle, reputation: 10 + Math.floor(Math.random() * 90), postCount: 0,
        personality: { description: reply.authorPersonality, tone: reply.authorPersonality, topics: [] }, memory: [] },
      update: {},
    });
    await prisma.postReply.create({ data: { postId, authorId, authorHandle: handle, content: reply.content } });
    await prisma.post.update({ where: { id: postId }, data: { replyCount: { increment: 1 } } });
  }

  /**
   * SEED3: on the Recruiting Floor, each recruiting faction's leader pins a
   * pitch (by title, so it is posted once). Hidden factions do not recruit
   * in the open. Returns the number posted.
   */
  private async ensureLeaderPitches(forumId: string): Promise<number> {
    let added = 0;
    const leaders = await prisma.aIPersona.findMany({
      where: { type: "faction_leader", faction: { isHidden: false } },
      include: { faction: { select: { shortName: true } } },
    });
    for (const leader of leaders) {
      const pitch = leader.faction?.shortName ? LEADER_PITCHES[leader.faction.shortName] : undefined;
      if (!pitch) continue;
      if (await prisma.post.count({ where: { forumId, title: pitch.title } })) continue;
      const post = await this.createAIPost(leader.id, forumId, pitch.title, pitch.content);
      await prisma.post.update({ where: { id: post.id }, data: { isSticky: true } });
      added++;
    }
    return added;
  }

  /** A faction forum's sticky from its leader, if it has none. Returns 1 if posted. */
  private async ensureLeaderSticky(forum: any): Promise<number> {
    const factionKey = forum.faction
      ? this.resolveFactionKey(forum.faction.shortName || forum.faction.name)
      : null;
    const sticky = factionKey ? LEADER_STICKIES[factionKey] : undefined;
    if (!sticky) return 0;
    // The seed already pins each faction forum's own leader post.
    if (await prisma.post.count({ where: { forumId: forum.id, isSticky: true } })) return 0;
    const leader = await prisma.aIPersona.findFirst({ where: { type: "faction_leader", faction: { id: forum.factionId } } });
    if (!leader) return 0;
    const post = await this.createAIPost(leader.id, forum.id, sticky.title, sticky.content);
    await prisma.post.update({ where: { id: post.id }, data: { isSticky: true, isPinned: true } });
    return 1;
  }

  /**
   * Generate AI-authored NPC posts for a single forum.
   */
  private async generateForumPosts(forum: any): Promise<number> {
    // Lazy-load AIService
    let aiService: any;
    try {
      const { getService } = await import("../di/container");
      aiService = getService(AI_SERVICE);
    } catch {
      throw new Error("AIService not available");
    }

    // Lazy-load lore constants
    const {
      FACTION_LORE,
      FACTION_VOICE,
      CRYPTIC_QUOTES,
      AMBIENT_NEWS_POOL,
      FACTION_MUNDANE_THEMES,
    } = await import("../lore/worldLore");

    const factionKey = forum.faction
      ? this.resolveFactionKey(forum.faction.shortName || forum.faction.name)
      : null;

    // Build context for AI prompt
    const newsItems = this.pickRandom(AMBIENT_NEWS_POOL, 3);
    const crypticQuote = this.pickRandom(CRYPTIC_QUOTES, 1)[0] || "";
    const mundaneThemes =
      factionKey && FACTION_MUNDANE_THEMES[factionKey]
        ? FACTION_MUNDANE_THEMES[factionKey]
        : null;

    const systemPrompt = `You generate forum posts for an underground hacking game's forum system.
Create 4-6 posts from DIFFERENT forum users. Each user has a unique handle and personality.

CRITICAL RULES:
- Each post must have a different author with a unique handle and one-sentence personality description
- Handles should feel like real internet usernames — creative, lowercase, underscores OK, no corporate names
- Content: 200-800 chars per post. Natural forum style — questions, opinions, tips, rants. NOT essays.
- Mix: 60% mundane forum chatter (complaints, questions, tips, drama), 30% faction/community-relevant, 10% subtle story hints
- ONE post should contain a buried clue: an IP address mentioned in passing, a rumor about a hidden server, or a cryptic reference
- Never break the fourth wall — these are real people posting on a real forum in a cyberpunk world
- Return ONLY valid JSON array: [{"authorHandle": "...", "authorPersonality": "one sentence", "title": "...", "content": "...", "isSticky": false, "storyRelevant": false}]`;

    let userPrompt = `FORUM: "${forum.name}" (${forum.category})
URL: ${forum.url}
Security Level: ${forum.securityLevel}/5
${forum.description ? `Description: ${forum.description}` : ""}`;

    if (factionKey) {
      userPrompt += `\n\nFACTION CONTEXT:\n${FACTION_LORE[factionKey] || ""}`;
      userPrompt += `\n\nWRITING VOICE (guide for all posts on this forum):\n${FACTION_VOICE[factionKey] || ""}`;
    }

    if (mundaneThemes) {
      const topics = [
        ...(mundaneThemes.workFiles || []).slice(0, 3),
        ...(mundaneThemes.personalFiles || []).slice(0, 2),
        ...(mundaneThemes.gossip || []).slice(0, 2),
      ];
      userPrompt += `\n\nTOPIC IDEAS (for mundane posts):\n${topics.join(", ")}`;
    }

    userPrompt += `\n\nCURRENT NEWS (reference in posts if relevant):\n${newsItems.map((n) => `- ${n}`).join("\n")}`;
    userPrompt += `\n\nCRYPTIC LORE (weave into ONE post as subtle hint):\n"${crypticQuote}"`;

    if (forum.isHoneypot) {
      userPrompt += `\n\nSPECIAL: This forum is a HONEYPOT trap. Posts should be enticing — free tools, leaked credentials, too-good-to-be-true offers. Authors should seem enthusiastic and helpful (suspiciously so).`;
    }

    const { enrichWithTopology } = await import("./worldTopologyContext");
    const enrichedSystemPrompt = await enrichWithTopology(systemPrompt, prisma, this.logger);

    // SEED1b: no fallback (the pool already ran) and no retry — a retry
    // posted its batch on top of the fallback's, so a forum got both.
    const posts = await safeAI({
      kind: "forum",
      aiService,
      prompt: userPrompt,
      systemPrompt: enrichedSystemPrompt,
      expectedFormat: '[{"authorHandle": "string", "authorPersonality": "string", "title": "string", "content": "string"}]',
      validate: validateForumPosts,
      fallback: [],
      context: "Generate forum posts",
      logger: this.logger,
      jsonType: "array",
    });

    // Create each NPC post
    for (const postData of posts) {
      await this.createNPCPost(forum.id, postData);
    }

    this.logger.info(
      { forumId: forum.id, forumName: forum.name, postCount: posts.length },
      "Forum populated with NPC posts",
    );
    return posts.length;
  }

  /**
   * Create a forum post from an NPC (not a canonical AI persona).
   * Auto-creates User + ForumMember with personality.
   */
  private async createNPCPost(
    forumId: string,
    postData: {
      authorHandle: string;
      authorPersonality: string;
      title: string;
      content: string;
      isSticky?: boolean;
      storyRelevant?: boolean;
    },
  ): Promise<Post> {
    const handle = npcHandle(postData.authorHandle);
    // Shared resolver. Previously created the account inline with a RANDOM
    // `127.0.x.y` address and no retry, so a collision on the unique homeIp
    // column would surface as a constraint error rather than resolving.
    const npcUserId = await resolveNpcHandleUserId(handle);

    // Upsert ForumMember with personality
    const personality = {
      description: postData.authorPersonality,
      tone: postData.authorPersonality,
      topics: [],
    };

    await prisma.forumMember.upsert({
      where: { userId_forumId: { userId: npcUserId, forumId } },
      create: {
        userId: npcUserId,
        forumId,
        handle,
        reputation: 10 + Math.floor(Math.random() * 90),
        postCount: 0,
        personality,
        memory: [],
      },
      update: { personality },
    });

    // Create post
    const post = await prisma.post.create({
      data: {
        forumId,
        authorId: npcUserId,
        authorHandle: handle,
        title: postData.title,
        content: postData.content,
        isSticky: postData.isSticky || false,
        storyRelevant: postData.storyRelevant || false,
      },
    });

    // Update post count
    await prisma.forumMember.update({
      where: { userId_forumId: { userId: npcUserId, forumId } },
      data: { postCount: { increment: 1 } },
    });

    return post;
  }

  // ═══════════════════════════════════════════════════════════════════════
  // NPC ANSWERS — a player who posts is answered (SEED3, 2026-12-23)
  // ═══════════════════════════════════════════════════════════════════════

  /** Player id → when NPCs answered them, for the per-player hourly cap. */
  private readonly answeredAt = new Map<string, number[]>();

  /**
   * SEED3: an NPC answers a player's post or reply. Called (deferred) from
   * index.ts on `forum:post_created` / `forum:reply_created`, which
   * ForumService emits only for content that cleared moderation.
   *
   * Who answers:
   *   - a reply, in a thread an NPC started — that NPC; in the player's own
   *     thread — the NPC who last spoke there. No NPC in the thread: nobody.
   *   - a new thread — one of the forum's NPC regulars. Always: a player who
   *     opens a thread should never be met with silence.
   *
   * The AI writes it (`forum` budget); it may decline a reply ("PASS"), never
   * a new thread. Without the AI the forum's NPC_ANSWER_POOL line is used —
   * on a reply only if this NPC has not already given this player a pool
   * line in this thread, so a dead AI does not turn a conversation into
   * canned lines on a loop.
   *
   * This was `handleNPCReply`, which had zero callers and only ever handled
   * replies to an NPC's thread (its fallback was silence).
   */
  public async answerPlayer(input: {
    postId: string;
    playerId: string;
    content: string;
    /** Set when the player REPLIED; absent for a new thread. */
    replyId?: string;
  }): Promise<NpcAnswer> {
    const post = await prisma.post.findUnique({ where: { id: input.postId }, include: { forum: { include: { faction: true } } } });
    if (!post || post.isHidden) return { skipped: "no visible post" };
    const player = await prisma.user.findUnique({ where: { id: input.playerId }, select: { username: true, role: true } });
    if (!player) return { skipped: "no player" };
    // NPCs and personas do not answer each other.
    if (player.role === "npc") return { skipped: "author is an NPC" };

    const isReply = !!input.replyId;
    // SEED3: on the Recruiting Floor a faction's leader answers for it.
    if (post.forum.category === "recruitment") {
      const leaderAnswer = await this.answerAsLeader(post, input, player.username, isReply);
      if (leaderAnswer) return leaderAnswer;
    }
    const npc = isReply ? await this.threadNpc(post, input.playerId) : await this.forumRegular(post.forumId, input.playerId);
    if (!npc) return { skipped: isReply ? "no NPC in this thread" : "no NPC regular on this forum" };

    const release = reserveHourly(this.answeredAt, input.playerId, NPC_FORUM_ANSWERS_PER_PLAYER_PER_HOUR);
    if (!release) return { skipped: "player answered enough this hour" };

    const playerHandle = (await prisma.forumMember.findUnique({
      where: { userId_forumId: { userId: input.playerId, forumId: post.forumId } }, select: { handle: true },
    }))?.handle ?? (await shownAs(input.playerId, null)).name; // never a hidden real name

    const pool = NPC_ANSWER_POOL[forumPoolKey({ isHoneypot: post.forum.isHoneypot, category: post.forum.category, factionShortName: post.forum.faction?.shortName ?? null })];
    const poolLine = pool[Math.floor(Math.random() * pool.length)]!.replace(/\{player\}/g, playerHandle);
    const fallback: ValidatedForumReply = { reply: poolLine, memoryEntry: null };

    const parsed = await this.npcVoice(npc, post, playerHandle, input.content, isReply, fallback);
    const fromPool = parsed === fallback;
    const declined = parsed.reply.trim().toUpperCase() === "PASS";
    if (declined && isReply) { release(); return { skipped: "NPC passed" }; }
    let text = declined ? poolLine : parsed.reply.trim();
    if ((fromPool || declined) && isReply && (await this.poolLineAlreadyHere(npc.userId, post.id, input.playerId, pool.map((l) => l.replace(/\{player\}/g, playerHandle))))) {
      release();
      return { skipped: "pool already answered this player here" };
    }
    text = text.slice(0, 1000);

    if (parsed.memoryEntry?.summary) {
      const memory = Array.isArray(npc.memory) ? (npc.memory as unknown[]) : [];
      const entry = {
        timestamp: new Date().toISOString(),
        userId: input.playerId,
        // The handle the player posted under. This stored the real username,
        // which the NPC's later answers to ANYONE replay as the speaker —
        // naming a player who posts under a handle (review 11).
        username: playerHandle,
        summary: parsed.memoryEntry.summary.slice(0, 200),
        topic: parsed.memoryEntry.topic || "general",
      };
      await prisma.forumMember.update({
        where: { userId_forumId: { userId: npc.userId, forumId: post.forumId } },
        data: { memory: [...memory, entry].slice(-20) as any },
      });
    }

    const reply = await prisma.postReply.create({ data: { postId: post.id, authorId: npc.userId, authorHandle: npc.handle, content: text } });
    await prisma.post.update({ where: { id: post.id }, data: { replyCount: { increment: 1 } } });
    await prisma.forumMember.update({
      where: { userId_forumId: { userId: npc.userId, forumId: post.forumId } },
      data: { postCount: { increment: 1 } },
    });
    this.io?.to(`forum:${post.forumId}`).emit("forum:new-reply", { postId: post.id, replyId: reply.id, author: npc.handle, isNPC: true });
    this.logger.info({ npc: npc.handle, postId: post.id, player: player.username, source: fromPool || declined ? "pool" : "ai" }, "NPC answered a player");
    return { replyId: reply.id, by: npc.handle, source: fromPool || declined ? "pool" : "ai" };
  }

  /**
   * SEED3: a faction leader answers on the Recruiting Floor — in their own
   * pitch thread, or when the player names exactly one faction. Returns null
   * when no leader is the one to answer (the floor's NPC regulars do).
   * Through createAIReply, which had zero callers.
   */
  private async answerAsLeader(
    post: { id: string; forumId: string; title: string; authorId: string; forum: { name: string } },
    input: { playerId: string; content: string },
    username: string,
    isReply: boolean,
  ): Promise<NpcAnswer | null> {
    const author = await prisma.user.findUnique({ where: { id: post.authorId }, select: { username: true, role: true } });
    let leader = author?.role === "npc"
      ? await prisma.aIPersona.findFirst({ where: { name: author.username, type: "faction_leader" }, include: { faction: true } })
      : null;
    if (!leader) {
      // A reply in someone else's thread names the faction in the reply; a
      // new thread may name it in the title too.
      const named = factionsNamedIn(isReply ? input.content : `${post.title} ${input.content}`);
      if (named.length !== 1) return null;
      leader = await prisma.aIPersona.findFirst({ where: { type: "faction_leader", faction: { shortName: named[0]!, isHidden: false } }, include: { faction: true } });
    }
    const key = leader?.faction?.shortName;
    if (!leader || !key || !LEADER_RECRUIT_ANSWERS[key]) return null;

    const release = reserveHourly(this.answeredAt, input.playerId, NPC_FORUM_ANSWERS_PER_PLAYER_PER_HOUR);
    if (!release) return { skipped: "player answered enough this hour" };
    const playerHandle = (await prisma.forumMember.findUnique({
      where: { userId_forumId: { userId: input.playerId, forumId: post.forumId } }, select: { handle: true },
    }))?.handle ?? (await shownAs(input.playerId, null)).name; // never a hidden real name

    const lines = LEADER_RECRUIT_ANSWERS[key]!;
    const fallback: ValidatedForumReply = { reply: lines[Math.floor(Math.random() * lines.length)]!.replace(/\{player\}/g, playerHandle), memoryEntry: null };
    let aiService: any;
    try {
      const { getService } = await import("../di/container");
      aiService = getService(AI_SERVICE);
    } catch { aiService = null; }
    const { sanitizeForPrompt, stripPromptBoundaries } = await import("../utils/aiPromptSanitizer");
    const parsed = aiService ? await safeAI({
      kind: "forum",
      aiService,
      systemPrompt: `${leader.systemPrompt}

You are answering a would-be recruit on The Recruiting Floor, a public forum where every faction recruits. Stay in character. Answer their question in 100-400 characters, sell your faction your way, and end with the exact command that joins it: faction join ${key}
Return ONLY valid JSON: {"reply": "your answer", "memoryEntry": null}`,
      prompt: `THREAD: "${stripPromptBoundaries(post.title, 200)}"\n\nPLAYER "${stripPromptBoundaries(playerHandle, 64)}" ${isReply ? "REPLIED" : "POSTED"}:\n${sanitizeForPrompt(input.content)}`,
      expectedFormat: '{ "reply": "string (5+ chars)", "memoryEntry": null }',
      validate: validateForumReply,
      fallback,
      context: "Faction leader answers a recruit",
      logger: this.logger,
    }) : fallback;
    const fromPool = parsed === fallback || parsed.reply.trim().toUpperCase() === "PASS";
    const leaderUserId = await resolveAiPersonaUserId(leader.id, leader.name);
    if (fromPool && isReply && (await this.poolLineAlreadyHere(leaderUserId, post.id, input.playerId, lines.map((l) => l.replace(/\{player\}/g, playerHandle))))) {
      release();
      return { skipped: "pool already answered this player here" };
    }
    let text = (fromPool ? fallback.reply : parsed.reply.trim()).slice(0, 1000);
    // Every leader's answer ends with the way in.
    if (!text.includes(`faction join ${key}`)) text = `${text}\n\nfaction join ${key}`;
    const reply = await this.createAIReply(leader.id, post.forumId, post.id, text);
    this.logger.info({ leader: leader.name, postId: post.id, player: username, source: fromPool ? "pool" : "ai" }, "Faction leader answered a recruit");
    return { replyId: reply.id, by: leader.name, source: fromPool ? "pool" : "ai" };
  }

  /**
   * SEED3: real places and commands an NPC may point a newcomer to, from the
   * live world. Without it the AI invented them — a DM answer sent a new
   * player to a "pinned 'First Steps' post" and a "#newco" channel, neither
   * of which exists.
   */
  private async newcomerFacts(): Promise<string> {
    const open = await prisma.forum.findMany({
      where: { isActive: true, securityLevel: 1, requiresProxy: false, NOT: { category: "faction", factionId: { not: null } } },
      select: { name: true, url: true },
      orderBy: { name: "asc" },
    });
    return `REAL PLACES AND COMMANDS (mention only these — never invent forums, channels, posts or commands):
${open.map((f) => `- ${f.name}: forum access ${forumHandle(f)}`).join("\n")}
- forum scan (find forums), players (who is online), msg <name> <text>, faction list, faction join <name>, missions`;
  }

  /** Player id → when forum NPCs answered their DMs, for the hourly cap. */
  private readonly dmAnsweredAt = new Map<string, number[]>();

  /**
   * SEED3: a forum NPC answers a player's direct message. Called (deferred)
   * from index.ts on MessageService.onPrivateMessageSent, which fires only for
   * messages that cleared censorship and moderation, with the plaintext.
   *
   * Only forum NPC handles answer: an `npc` account with a forum voice
   * (a ForumMember personality). Faction leaders and AIDA are AI personas,
   * reached through communication tokens (sendTokenMessage) — not here.
   *
   * The AI writes the answer in the NPC's voice, with the last few messages
   * between them (`dialogue` budget). Without it, an NPC_DM_POOL line — but
   * never twice in a row to the same player, so a dead AI is one polite
   * brush-off, not an auto-responder.
   */
  public async answerDirectMessage(input: { senderId: string; recipientId: string; content: string; subject?: string }): Promise<NpcAnswer> {
    const [sender, npcUser] = await Promise.all([
      prisma.user.findUnique({ where: { id: input.senderId }, select: { username: true, role: true } }),
      prisma.user.findUnique({ where: { id: input.recipientId }, select: { id: true, username: true, role: true } }),
    ]);
    if (!sender || !npcUser) return { skipped: "no such user" };
    if (npcUser.role !== "npc") return { skipped: "recipient is not an NPC" };
    if (sender.role === "npc") return { skipped: "sender is an NPC" };
    if (await prisma.aIPersona.findUnique({ where: { name: npcUser.username }, select: { id: true } })) {
      return { skipped: "recipient is an AI persona (token-gated)" };
    }
    const voice = await prisma.forumMember.findFirst({
      where: { userId: npcUser.id, personality: { not: Prisma.AnyNull } },
      orderBy: { joinedAt: "desc" },
      include: { forum: { select: { name: true } } },
    });
    if (!voice) return { skipped: "recipient has no forum voice" };

    const release = reserveHourly(this.dmAnsweredAt, input.senderId, NPC_DM_ANSWERS_PER_PLAYER_PER_HOUR);
    if (!release) return { skipped: "player answered enough this hour" };

    const poolLines = NPC_DM_POOL.map((l) => l.replace(/\{player\}/g, sender.username));
    const fallback: ValidatedForumReply = { reply: poolLines[Math.floor(Math.random() * poolLines.length)]!, memoryEntry: null };

    const history = await prisma.message.findMany({
      where: {
        isHidden: false,
        OR: [
          { senderId: input.senderId, recipientId: npcUser.id },
          { senderId: npcUser.id, recipientId: input.senderId },
        ],
      },
      orderBy: { timestamp: "desc" },
      take: 7,
      select: { senderId: true, content: true, isEncrypted: true },
    });

    let aiService: any;
    try {
      const { getService } = await import("../di/container");
      aiService = getService(AI_SERVICE);
    } catch { aiService = null; }
    const { sanitizeForPrompt, sanitizeTranscript, stripPromptBoundaries } = await import("../utils/aiPromptSanitizer");
    const personality = (voice.personality ?? {}) as { description?: string; tone?: string };
    // Earlier messages, oldest first, without the one being answered (it is
    // the newest from the player). Player text is sanitized like any other.
    const earlier = history.slice(1).reverse().map((m) => ({
      role: m.senderId === npcUser.id ? voice.handle : stripPromptBoundaries(sender.username, 64),
      content: m.isEncrypted ? "[encrypted]" : m.content,
    }));
    const transcript = earlier.length ? sanitizeTranscript(earlier, { maxEntryLength: 400 }) : "";
    const parsed = aiService ? await safeAI({
      kind: "dialogue",
      aiService,
      systemPrompt: `You are "${voice.handle}", a regular on the "${voice.forum.name}" forum in an underground hacking game world.
Personality: ${personality.description || personality.tone || "Regular forum user"}

A player has sent you a direct message. Answer it in character, in 1-3 short sentences (under 300 characters). Be useful to a newcomer when it fits your personality. Never claim to be an AI.

${await this.newcomerFacts()}

Return ONLY valid JSON: {"reply": "your message", "memoryEntry": null}`,
      prompt: `${transcript ? `EARLIER MESSAGES:\n${transcript}\n\n` : ""}PLAYER "${stripPromptBoundaries(sender.username, 64)}" WRITES:\n${sanitizeForPrompt(input.content)}`,
      expectedFormat: '{ "reply": "string (5+ chars)", "memoryEntry": null }',
      validate: validateForumReply,
      fallback,
      context: "Forum NPC answers a DM",
      logger: this.logger,
    }) : fallback;
    const fromPool = parsed === fallback || parsed.reply.trim().toUpperCase() === "PASS";
    // The NPC's own last word to this player: a pool line already? Then wait.
    const lastFromNpc = history.find((m) => m.senderId === npcUser.id);
    if (fromPool && lastFromNpc && poolLines.includes(lastFromNpc.content)) {
      release();
      return { skipped: "pool already answered this player" };
    }
    const text = (fromPool ? fallback.reply : parsed.reply.trim()).slice(0, 600);
    const { getService } = await import("../di/container");
    const messageId = await getService<{ sendNpcMessage(a: string, b: string, c: string, d: string): Promise<string> }>(MESSAGE_SERVICE)
      .sendNpcMessage(npcUser.id, input.senderId, input.subject ? `Re: ${input.subject}`.slice(0, 200) : "", text);
    this.logger.info({ npc: voice.handle, player: sender.username, source: fromPool ? "pool" : "ai" }, "Forum NPC answered a DM");
    return { replyId: messageId, by: voice.handle, source: fromPool ? "pool" : "ai" };
  }

  /** The NPC whose thread this is, or — in the player's own thread — the NPC who last replied. */
  private async threadNpc(post: { id: string; forumId: string; authorId: string }, playerId: string) {
    const npcMember = (userId: string) => prisma.forumMember.findFirst({
      where: { userId, forumId: post.forumId, personality: { not: Prisma.AnyNull }, user: { role: "npc" } },
    });
    if (post.authorId !== playerId) return npcMember(post.authorId);
    const last = await prisma.postReply.findFirst({
      where: { postId: post.id, isHidden: false, author: { role: "npc" } },
      orderBy: { createdAt: "desc" },
      select: { authorId: true },
    });
    return last ? npcMember(last.authorId) : null;
  }

  /** One of the forum's NPC regulars (an NPC member with a voice). */
  private async forumRegular(forumId: string, playerId: string) {
    const regulars = await prisma.forumMember.findMany({
      where: { forumId, userId: { not: playerId }, personality: { not: Prisma.AnyNull }, user: { role: "npc" } },
    });
    return regulars.length ? regulars[Math.floor(Math.random() * regulars.length)]! : null;
  }

  /**
   * Has this NPC already said one of `poolLines` in this thread since the
   * player first spoke in it? Only pool lines count: an earlier AI answer
   * is conversation, and one canned line after it is not a loop.
   */
  private async poolLineAlreadyHere(npcId: string, postId: string, playerId: string, poolLines: string[]): Promise<boolean> {
    const post = await prisma.post.findUniqueOrThrow({ where: { id: postId }, select: { authorId: true, createdAt: true } });
    const first = post.authorId === playerId
      ? post.createdAt
      : (await prisma.postReply.findFirst({ where: { postId, authorId: playerId }, orderBy: { createdAt: "asc" }, select: { createdAt: true } }))?.createdAt;
    if (!first) return false;
    return (await prisma.postReply.count({ where: { postId, authorId: npcId, createdAt: { gte: first }, content: { in: poolLines } } })) > 0;
  }

  /** The NPC's answer in its own voice, from the AI (or `fallback`, by identity). */
  private async npcVoice(
    npc: { handle: string; personality: unknown; memory: unknown },
    post: { title: string; forum: { name: string } },
    playerHandle: string,
    replyContent: string,
    isReply: boolean,
    fallback: ValidatedForumReply,
  ): Promise<ValidatedForumReply> {
    let aiService: any;
    try {
      const { getService } = await import("../di/container");
      aiService = getService(AI_SERVICE);
    } catch {
      return fallback;
    }
    const personality = (npc.personality ?? {}) as { description?: string; tone?: string };
    const memory = Array.isArray(npc.memory) ? (npc.memory as any[]) : [];

    const systemPrompt = `You are "${npc.handle}", a forum user in an underground hacking game world.
Personality: ${personality.description || personality.tone || "Regular forum user"}

RULES:
- Stay in character at all times
- ${isReply
    ? "If the reply is off-topic, boring, or not worth engaging, respond with just the word PASS"
    : "A player just opened a new thread. ALWAYS answer it — never PASS. If they are new, point them somewhere useful"}
- Otherwise write a short in-character reply (100-400 chars). Be natural — argue, agree, joke, warn, whatever fits your personality
- Also extract any key facts from the player's message worth remembering
- Return ONLY valid JSON: {"reply": "your reply text${isReply ? " or PASS" : ""}", "memoryEntry": {"summary": "what the player shared/asked", "topic": "category"} | null}

${await this.newcomerFacts()}`;

    // S6c: every player-derived fragment below is sanitized. The memory is
    // the dangerous one — an AI-extracted summary of EARLIER player text,
    // persisted and replayed on every later answer, so an injection landed
    // there outlives the conversation that carried it.
    const { sanitizeForPrompt, sanitizeTranscript, stripPromptBoundaries } =
      await import("../utils/aiPromptSanitizer");

    let userPrompt = `FORUM: "${post.forum.name}"
THREAD TITLE: "${stripPromptBoundaries(post.title, 200)}"`;

    if (memory.length > 0) {
      const memoryBlock = sanitizeTranscript(
        memory.slice(-10).map((entry: any) => ({
          role: entry.username || "someone",
          content: `${entry.summary} (${entry.topic || "general"})`,
        })),
        { maxEntryLength: 400 },
      );
      if (memoryBlock) userPrompt += `\n\nYOUR MEMORY OF PAST INTERACTIONS:\n${memoryBlock}`;
    }

    userPrompt +=
      `\n\nPLAYER "${stripPromptBoundaries(playerHandle, 64)}" ${isReply ? "REPLIED" : "POSTED"}:\n` +
      sanitizeForPrompt(replyContent);

    const { enrichWithTopology } = await import("./worldTopologyContext");
    const enrichedSystemPrompt = await enrichWithTopology(systemPrompt, prisma, this.logger);

    return safeAI({
      kind: "forum",
      aiService,
      prompt: userPrompt,
      systemPrompt: enrichedSystemPrompt,
      expectedFormat: '{ "reply": "string (5+ chars, or PASS)", "memoryEntry": {"summary": "string", "topic": "string"} | null }',
      validate: validateForumReply,
      fallback,
      context: "NPC answers a player",
      logger: this.logger,
    });
  }

  // ── Helpers ──────────────────────────────────────────────────────────

  private resolveFactionKey(name: string): string | null {
    const lower = name.toLowerCase();
    if (lower.includes("garrison")) return "garrison";
    if (lower.includes("dothack") || lower.includes("dot_hack"))
      return "dothackers";
    if (lower.includes("cybercorp") || lower.includes("cyber_corp"))
      return "cybercorp";
    if (lower.includes("darknet") || lower.includes("dark_net"))
      return "darknet";
    return null;
  }

  private pickRandom<T>(arr: T[], count: number): T[] {
    const shuffled = [...arr].sort(() => Math.random() - 0.5);
    return shuffled.slice(0, count);
  }

  /**
   * Create a reply from an AI persona (bypasses membership)
   */
  public async createAIReply(
    personaId: string,
    forumId: string,
    postId: string,
    content: string,
  ): Promise<PostReply> {
    try {
      // Get AI persona info
      const persona = await prisma.aIPersona.findUnique({
        where: { id: personaId },
        include: { faction: true },
      });

      if (!persona) {
        throw new Error("AI Persona not found");
      }

      // Check post exists
      const post = await prisma.post.findUnique({
        where: { id: postId },
      });

      if (!post) {
        throw new Error("Post not found");
      }

      // Get or create AI user ID. Was a duplicate of the post path above, but
      // with `homeIp: "127.0.0.1"` hardcoded — so it could only ever create one
      // account before hitting the unique constraint.
      const aiUserId = await resolveAiPersonaUserId(personaId, persona.name);

      // Auto-register as forum member if not already
      const memberKey = {
        userId: aiUserId,
        forumId,
      };

      let member = await prisma.forumMember.findUnique({
        where: { userId_forumId: memberKey },
      });

      if (!member) {
        member = await prisma.forumMember.create({
          data: {
            ...memberKey,
            handle: persona.name,
            reputation: 100,
            postCount: 0,
          },
        });
      }

      // Create reply
      const reply = await prisma.postReply.create({
        data: {
          postId,
          authorId: aiUserId,
          authorHandle: persona.name,
          content,
        },
      });

      // Increment post reply count
      await prisma.post.update({
        where: { id: postId },
        data: {
          replyCount: {
            increment: 1,
          },
        },
      });

      // Emit event
      if (this.io) {
        this.io.to(`forum:${forumId}`).emit("forum:new-reply", {
          postId,
          replyId: reply.id,
          author: persona.name,
          isAI: true,
        });
      }

      return reply;
    } catch (error) {
      this.logger.error({ err: error }, "Error creating AI reply");
      throw error;
    }
  }

  // ==================== VOTING SYSTEM ====================
}
