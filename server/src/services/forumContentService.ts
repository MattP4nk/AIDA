/**
 * AI and NPC forum content: generated posts and replies, first-boot population.
 *
 * A8: split out of forumService.ts (3,102 lines). Methods moved verbatim; only
 * calls into another forum domain were re-pointed (`this.x(` -> `this.access.x(`).
 */
import { prisma } from "../database/client";
import { resolveAiPersonaUserId, resolveNpcHandleUserId } from "../utils/aiUserIdentity";
import type { Post, PostReply } from "@prisma/client";
import { injectable, inject } from "tsyringe";
import type { GameIO } from "../sockets/types";
import type { Logger } from "pino";
import { safeExecute, safeAI } from "../utils/safeExecute";
import { AI_SERVICE, LOGGER, SOCKET_IO } from "../di/tokens";
import { validateForumPosts, validateForumReply } from "../utils/aiOutputValidator";
import { FORUM_THREAD_POOL, forumPoolKey } from "../content/forumThreads";
import { pickUnusedSome } from "../content/pick";
import { FORUM_MIN_THREADS } from "../config/gameBalance";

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
  // NPC REPLY SYSTEM — AI-driven replies with persistent memory
  // ═══════════════════════════════════════════════════════════════════════

  /**
   * Check if a post's author is an NPC with personality and optionally generate a reply.
   * Called after a real player creates a reply to a forum post.
   */
  public async handleNPCReply(
    postId: string,
    replyUserId: string,
    replyContent: string,
  ): Promise<void> {
    await safeExecute({
      fn: async () => {
      // Fetch the original post
      const post = await prisma.post.findUnique({
        where: { id: postId },
        include: { forum: true },
      });
      if (!post) return;

      // Check if the post author is an NPC (has personality on their ForumMember)
      const npcMember = await prisma.forumMember.findUnique({
        where: {
          userId_forumId: { userId: post.authorId, forumId: post.forumId },
        },
      });
      if (!npcMember || !npcMember.personality) return;

      // Don't reply to self or other NPCs
      if (replyUserId.startsWith("npc_forum_") || replyUserId.startsWith("ai_"))
        return;

      // Get replying player's username
      const replyUser = await prisma.user.findUnique({
        where: { id: replyUserId },
        select: { username: true },
      });
      if (!replyUser) return;

      // Lazy-load AIService
      let aiService: any;
      try {
        const { getService } = await import("../di/container");
        aiService = getService(AI_SERVICE);
      } catch {
        return; // AI not available, skip silently
      }

      const personality = npcMember.personality as any;
      const memory = (npcMember.memory as any[]) || [];

      // Build NPC reply prompt
      const systemPrompt = `You are "${npcMember.handle}", a forum user in an underground hacking game world.
Personality: ${personality.description || personality.tone || "Regular forum user"}

RULES:
- Stay in character at all times
- If the reply is off-topic, boring, or not worth engaging, respond with just the word PASS
- Otherwise write a short in-character reply (100-400 chars). Be natural — argue, agree, joke, warn, whatever fits your personality
- Also extract any key facts from the player's message worth remembering
- Return ONLY valid JSON: {"reply": "your reply text or PASS", "memoryEntry": {"summary": "what the player shared/asked", "topic": "category"} | null}`;

      // S6c: every player-derived fragment below is sanitized.
      //
      // Five of them were interpolated raw: the post title, the reply body,
      // the replying player's username, and each memory entry's username and
      // summary. The memory is the dangerous one — it is an AI-extracted
      // summary of EARLIER player text, persisted and replayed on every
      // subsequent reply, so an injection landed there outlives the
      // conversation that carried it. Per-turn wrapping cannot help with a
      // channel that stores its payload.
      const { sanitizeForPrompt, sanitizeTranscript, stripPromptBoundaries } =
        await import("../utils/aiPromptSanitizer");

      let userPrompt = `FORUM: "${post.forum.name}"
YOUR POST TITLE: "${stripPromptBoundaries(post.title, 200)}"`;

      if (memory.length > 0) {
        const recentMemory = memory.slice(-10);
        const memoryBlock = sanitizeTranscript(
          recentMemory.map((entry: any) => ({
            role: entry.username || "someone",
            content: `${entry.summary} (${entry.topic || "general"})`,
          })),
          { maxEntryLength: 400 },
        );
        if (memoryBlock) {
          userPrompt += `\n\nYOUR MEMORY OF PAST INTERACTIONS:\n${memoryBlock}`;
        }
      }

      userPrompt +=
        `\n\nPLAYER "${stripPromptBoundaries(replyUser.username, 64)}" REPLIED:\n` +
        sanitizeForPrompt(replyContent);

      const { enrichWithTopology } = await import("./worldTopologyContext");
      const enrichedReplySystemPrompt = await enrichWithTopology(systemPrompt, prisma, this.logger);

      const parsed = await safeAI({
        kind: "forum",
        aiService,
        prompt: userPrompt,
        systemPrompt: enrichedReplySystemPrompt,
        expectedFormat: '{ "reply": "string (5+ chars)", "memoryEntry": {"summary": "string", "topic": "string"} | null }',
        validate: validateForumReply,
        fallback: { reply: "PASS", memoryEntry: null },
        context: "Generate NPC forum reply",
        logger: this.logger,
      });

      // Update memory regardless of reply
      if (parsed.memoryEntry && parsed.memoryEntry.summary) {
        const newEntry = {
          timestamp: new Date().toISOString(),
          userId: replyUserId,
          username: replyUser.username,
          summary: parsed.memoryEntry.summary.slice(0, 200),
          topic: parsed.memoryEntry.topic || "general",
        };

        const updatedMemory = [...memory, newEntry].slice(-20); // Cap at 20 entries

        await prisma.forumMember.update({
          where: {
            userId_forumId: { userId: post.authorId, forumId: post.forumId },
          },
          data: { memory: updatedMemory },
        });
      }

      // Create reply if not PASS
      if (parsed.reply && parsed.reply.trim().toUpperCase() !== "PASS") {
        await prisma.postReply.create({
          data: {
            postId,
            authorId: post.authorId,
            authorHandle: npcMember.handle,
            content: parsed.reply.trim(),
          },
        });

        await prisma.post.update({
          where: { id: postId },
          data: { replyCount: { increment: 1 } },
        });

        // Notify via Socket.IO
        if (this.io) {
          this.io.to(`forum:${post.forumId}`).emit("forum:new-reply", {
            postId,
            author: npcMember.handle,
            isNPC: true,
          });
        }

        this.logger.info(
          {
            npcHandle: npcMember.handle,
            postId,
            replyUser: replyUser.username,
          },
          "NPC forum reply generated",
        );
      }
      },
      context: "Handle NPC reply",
      logger: this.logger,
    })();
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
