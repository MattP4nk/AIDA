import { EventEmitter } from "events";
import { prisma } from "../database/client";
import type { Post, ForumMember, PostReply } from "@prisma/client";
import type { GameIO } from "../sockets/types";
import { injectable, inject } from "tsyringe";
import type { Logger } from "pino";
import { safeExecute } from "../utils/safeExecute";
import { FACTION_KNOWLEDGE_SERVICE, FORUM_ACCESS_SERVICE, FORUM_CONTENT_SERVICE, FORUM_MODERATION_SERVICE, LOGGER, MISSION_INTEGRATION_SERVICE, REPUTATION_ENGINE, SOCKET_IO } from "../di/tokens";
import type MissionIntegrationService from "./missionIntegration";
import type { FactionKnowledgeService } from "./factionKnowledgeService";

import type { ReputationEngine } from "./reputationEngine";
import { moderateBeforePublish } from "../utils/moderationGate";
import { getSystemUserId } from "../utils/systemUser";
import { activeMuteMessage } from "../utils/mute";
import type { ForumAccessService } from "./forumAccessService";
import type { ForumModerationService } from "./forumModerationService";
import type { ForumContentService } from "./forumContentService";
import type { EscalationOpts } from "./aiService";
import { GameError, NotFoundError, AuthorizationError, ValidationError } from "../../../shared/types";
/**
 * ForumService - Underground forum networks and darkweb system
 *
 * Handles:
 * - Forum discovery and scanning
 * - Forum access with proxy requirements
 * - Post reading and creation
 * - Forum membership management
 * - Proxy connection system
 * - Honeypot detection and consequences
 * - Story trigger integration
 */





@injectable()
export class ForumService extends EventEmitter {
  private io: GameIO;


  private missionIntegration: MissionIntegrationService | null = null;
  private factionKnowledge: FactionKnowledgeService | null = null;

  constructor(
    @inject(SOCKET_IO) io: GameIO,
    @inject(LOGGER) private logger: Logger,
    // A8: the forum's three sub-domains, each its own singleton. Exposed so
    // callers name the domain: forumService.moderation.banMember(...).
    @inject(FORUM_ACCESS_SERVICE) public readonly access: ForumAccessService,
    @inject(FORUM_MODERATION_SERVICE) public readonly moderation: ForumModerationService,
    @inject(FORUM_CONTENT_SERVICE) public readonly content: ForumContentService,
    @inject(MISSION_INTEGRATION_SERVICE)
    missionIntegrationService?: MissionIntegrationService,
    @inject(FACTION_KNOWLEDGE_SERVICE)
    factionKnowledgeService?: FactionKnowledgeService,
  ) {
    super();
    this.io = io;
    this.missionIntegration = missionIntegrationService || null;
    this.factionKnowledge = factionKnowledgeService || null;
  }

  // ==================== FORUM DISCOVERY ====================

  /**
   * A page of a forum's posts — what `forum access <forum> [page]` lists.
   * FA: zero callers until now, so `forum access` showed the first 5 of the
   * 20 posts accessForum fetched and every older thread was unreachable.
   */
  public async getPosts(
    userId: string,
    forumId: string,
    page: number = 1,
    limit: number = 20,
  ): Promise<{ posts: Post[]; total: number; hasMore: boolean }> {
    try {
      await this.access.assertCanEnter(userId, forumId); // FA: the entry rule
      const skip = (page - 1) * limit;
      // S7 review: posts must filter `isHidden` like replies already do —
      // and so must the count, or a page of blocked posts reads as "more".
      const where = { forumId, isHidden: false };

      const [posts, total] = await Promise.all([
        prisma.post.findMany({
          where,
          skip,
          take: limit,
          orderBy: [
            { isSticky: "desc" },
            { isPinned: "desc" },
            { createdAt: "desc" },
          ],
        }),
        prisma.post.count({ where }),
      ]);

      return {
        posts,
        total,
        hasMore: skip + posts.length < total,
      };
    } catch (error) {
      if (!(error instanceof GameError)) this.logger.error({ err: error }, "Error getting posts");
      throw error;
    }
  }

  /**
   * Read a specific post - checks for story triggers
   */
  public async readPost(
    userId: string,
    forumId: string,
    postId: string,
  ): Promise<Post> {
    try {
      await this.access.assertCanEnter(userId, forumId); // FA: the entry rule
      const post = await prisma.post.findUnique({
        where: { id: postId },
      });

      if (!post) {
        throw new NotFoundError("Post not found");
      }

      if (post.forumId !== forumId) {
        throw new ValidationError("Post does not belong to this forum");
      }

      // Increment view count
      await prisma.post.update({
        where: { id: postId },
        data: {
          viewCount: {
            increment: 1,
          },
        },
      });

      // Check for story triggers
      if (post.storyRelevant) {
        await this.access.checkStoryTriggers(userId, post);
      }

      // Check for key fragments
      if (post.keyFragmentId) {
        await this.access.checkKeyFragment(userId, post);
      }

      // SEED2: reading is forum activity. `forum_interaction` ("Any forum
      // activity"; the tutorial's "Browse or post on a forum") was credited
      // only by posting and replying, so a player who browsed, as told, was
      // stuck on tutorial step 6.
      // Only the FIRST read of a post counts: every read used to, so re-running
      // `forum read` (it re-reads to page replies, too) completed a "10 forum
      // activities" objective on one post. PostRead's key is (user, post).
      const firstRead = await prisma.postRead.createMany({ data: [{ userId, postId }], skipDuplicates: true });
      if (firstRead.count === 1 && this.missionIntegration) {
        await this.missionIntegration.onForumActivity(userId, "read", forumId, postId);
      }

      return post;
    } catch (error) {
      if (!(error instanceof GameError)) this.logger.error({ err: error }, "Error reading post");
      throw error;
    }
  }

  /**
   * Create a new post on a forum
   */
  public async createPost(
    userId: string,
    forumId: string,
    title: string,
    content: string,
    tags?: string[],
  ): Promise<Post> {
    try {
      await this.access.assertCanEnter(userId, forumId); // FA: the entry rule
      // Check membership
      const member = await prisma.forumMember.findUnique({
        where: {
          userId_forumId: {
            userId,
            forumId,
          },
        },
      });

      if (!member) {
        throw new AuthorizationError("Must be a forum member to post");
      }

      if (member.isBanned) {
        throw new AuthorizationError("You are banned from this forum");
      }

      // `admin mute` — see utils/mute.ts.
      const author = await prisma.user.findUnique({ where: { id: userId }, select: { mutedUntil: true } });
      const muted = activeMuteMessage(author?.mutedUntil);
      if (muted) throw new AuthorizationError(muted);

      // Apply censorship filtering
      let filteredTitle = title;
      let filteredContent = content;
      try {
        const { filterContentOrThrow } = await import("./censorshipService");
        const forum = await prisma.forum.findUnique({ where: { id: forumId } });
        const ctx: { userId: string; factionId?: string | undefined } = {
          userId,
        };
        if (forum?.factionId) ctx.factionId = forum.factionId;
        filteredTitle = await filterContentOrThrow(title, ctx);
        filteredContent = await filterContentOrThrow(content, ctx);
      } catch (err) {
        // A9: FAIL CLOSED. This used to swallow and publish the raw text.
        this.logger.error({ err, userId, forumId }, "Censorship failed — refusing to post");
        throw new Error("Unable to verify content right now. Try again shortly.");
      }

      // Create post
      const post = await prisma.post.create({
        data: {
          forumId,
          authorId: userId,
          authorHandle: member.handle,
          title: filteredTitle,
          content: filteredContent,
          isSticky: false,
          isPinned: false,
          storyRelevant: false,
          ...(tags && tags.length > 0 ? { tags } : {}),
        },
      });

      // Update member post count
      await prisma.forumMember.update({
        where: {
          userId_forumId: {
            userId,
            forumId,
          },
        },
        data: {
          postCount: {
            increment: 1,
          },
        },
      });

      // S7(d): moderate BEFORE the broadcast — ORDERING, not just awaiting.
      // The first attempt replaced the fire-and-forget IIFE in place, which
      // left it *after* `forum:new-post`, so every subscriber had already
      // rendered the post. See messageService.sendPrivateMessage.
      const moderation = await moderateBeforePublish(
        `${filteredTitle}\n${filteredContent}`,
        this.logger,
        async (reason) => {
          await prisma.post.update({ where: { id: post.id }, data: { isHidden: true } });
          this.io?.to(`user:${userId}`).emit("moderation:flagged", {
            type: "post",
            id: post.id,
            reason,
          });
        },
        (reason, opts) => this.fileModerationEscalation({ forumId, postId: post.id }, reason, opts),
        "forum",
      );

      // A withheld post is broadcast to no one, earns nothing and feeds
      // nothing. Before this was one method, only the broadcast and the
      // persona event checked the verdict: a BLOCKED post still credited forum
      // mission objectives and faction reputation and wrote its title into
      // faction knowledge as intel (found 2026-12-23). A held post that an
      // admin releases runs publishPost then.
      if (!moderation.withheld) await this.publishPost(post, member.handle);

      return post;
    } catch (error) {
      if (!(error instanceof GameError)) this.logger.error({ err: error }, "Error creating post");
      throw error;
    }
  }

  /**
   * Everything that makes a post PUBLIC beyond its row: the forum broadcast,
   * the persona knowledge event, faction intel, mission credit, reputation.
   * Run once, when the post clears moderation — at creation, or when an admin
   * releases a held one (releaseHeldContent).
   */
  private async publishPost(post: Post, handle: string): Promise<void> {
    const { forumId, authorId: userId } = post;
    if (this.io) {
      this.io.to(`forum:${forumId}`).emit("forum:new-post", {
        postId: post.id,
        title: post.title,
        author: handle,
      });
    }

    // Notify AI personas of forum activity (knowledge pipeline)
    const forumRecord = await prisma.forum.findUnique({
      where: { id: forumId },
      select: { factionId: true },
    });
    // `forum:post_created` is consumed by personaService, which ingests the
    // post and can spawn NPC reactions: blocked content reaching it was
    // laundered into generated world content (S7 review). Being in here, it
    // runs only for content that cleared moderation.
    this.emit("forum:post_created", {
      forumId,
      postId: post.id,
      userId,
      title: post.title,
      content: post.content,
      factionId: forumRecord?.factionId || null,
    });

    // Feed forum activity into faction knowledge (poster's faction learns about the forum)
    if (this.factionKnowledge) {
      this.factionKnowledge
        .getPlayerFactionId(userId)
        .then((playerFactionId) => {
          if (playerFactionId) {
            this.factionKnowledge!.addEntry(playerFactionId, {
              assetType: "player",
              assetId: userId,
              assetMeta: {
                username: handle,
                lastForumActivity: forumId,
                postTitle: post.title,
              },
              source: "forum_intel",
              confidence: 0.7,
              discoveredBy: userId,
            });
          }
        })
        .catch((err) =>
          this.logger.error({ err }, "Faction knowledge forum intel error"),
        );
    }

    // Track for mission objectives
    if (this.missionIntegration) {
      await this.missionIntegration.onForumActivity(userId, "post", forumId);
    }

    // Apply faction reputation via ReputationEngine
    await safeExecute({
      fn: async () => {
        const { getService } = await import("../di/container");
        const reputationEngine = getService<ReputationEngine>(REPUTATION_ENGINE);
        await reputationEngine.onForumPost(userId, forumId);
      },
      context: "Apply forum post reputation",
      logger: this.logger,
      silent: true,
    })();
  }

  /** The reply counterpart of publishPost: broadcast, NPC answer, mission credit. */
  private async publishReply(reply: PostReply, forumId: string, handle: string): Promise<void> {
    if (this.io) {
      this.io.to(`forum:${forumId}`).emit("forum:new-reply", {
        postId: reply.postId,
        replyId: reply.id,
        author: handle,
      });
    }
    // SEED3: index.ts has an NPC answer it. Emitted here, so only for a reply
    // that cleared moderation — a held one is answered when it is released.
    this.emit("forum:reply_created", {
      forumId,
      postId: reply.postId,
      replyId: reply.id,
      userId: reply.authorId,
      content: reply.content,
    });
    if (this.missionIntegration) {
      await this.missionIntegration.onForumActivity(reply.authorId, "reply", forumId, reply.postId);
    }
  }

  /**
   * Resolve a forum report. Dismissing a pending HOLD releases the content it
   * held (ForumModerationService decides that); the release is published here,
   * because publishing is this service's job.
   */
  public async resolveReport(
    userId: string,
    forumId: string,
    reportId: string,
    action: "dismiss" | "action",
  ): Promise<{ released: boolean }> {
    const { released, heldAfterPublish } = await this.moderation.resolveReport(userId, forumId, reportId, action);
    if (!released) return { released: false };
    // Held after it was published: it already paid out and was announced, so
    // un-hiding (done) is the whole release. Publishing again paid twice.
    if (heldAfterPublish) return { released: true };
    if ("postId" in released) {
      const post = await prisma.post.findUnique({ where: { id: released.postId } });
      if (post) await this.publishPost(post, post.authorHandle);
    } else {
      const reply = await prisma.postReply.findUnique({ where: { id: released.replyId } });
      if (reply) await this.publishReply(reply, forumId, reply.authorHandle);
    }
    return { released: true };
  }

  /**
   * Search posts in a forum
   */
  public async searchPosts(
    userId: string,
    forumId: string,
    query: string,
  ): Promise<Post[]> {
    try {
      await this.access.assertCanEnter(userId, forumId); // FA: the entry rule
      const posts = await prisma.post.findMany({
        where: {
          forumId,
          isHidden: false, // S7 review: search must not surface blocked posts
          OR: [
            {
              title: {
                contains: query,
                mode: "insensitive",
              },
            },
            {
              content: {
                contains: query,
                mode: "insensitive",
              },
            },
          ],
        },
        orderBy: {
          createdAt: "desc",
        },
        take: 50,
      });

      return posts;
    } catch (error) {
      if (!(error instanceof GameError)) this.logger.error({ err: error }, "Error searching posts");
      throw error;
    }
  }

  // ==================== PROXY SYSTEM ====================

  /**
   * Create a reply on a post
   */
  public async createReply(
    userId: string,
    forumId: string,
    postId: string,
    content: string,
  ): Promise<PostReply> {
    try {
      await this.access.assertCanEnter(userId, forumId); // FA: the entry rule
      // Check membership
      const member = await prisma.forumMember.findUnique({
        where: {
          userId_forumId: {
            userId,
            forumId,
          },
        },
      });

      if (!member) {
        throw new AuthorizationError("Must be a forum member to reply");
      }

      if (member.isBanned) {
        throw new AuthorizationError("You are banned from this forum");
      }

      // `admin mute` — see utils/mute.ts.
      const author = await prisma.user.findUnique({ where: { id: userId }, select: { mutedUntil: true } });
      const muted = activeMuteMessage(author?.mutedUntil);
      if (muted) throw new AuthorizationError(muted);

      // Check post exists and is not locked
      const post = await prisma.post.findUnique({
        where: { id: postId },
      });

      if (!post) {
        throw new NotFoundError("Post not found");
      }

      if (post.forumId !== forumId) {
        throw new ValidationError("Post does not belong to this forum");
      }

      if (post.isLocked) {
        throw new ValidationError("This post is locked and cannot receive new replies");
      }

      // Apply censorship filtering
      let filteredContent = content;
      try {
        const { filterContentOrThrow } = await import("./censorshipService");
        const forum = await prisma.forum.findUnique({ where: { id: forumId } });
        const ctx: { userId: string; factionId?: string | undefined } = {
          userId,
        };
        if (forum?.factionId) ctx.factionId = forum.factionId;
        filteredContent = await filterContentOrThrow(content, ctx);
      } catch (err) {
        // A9: FAIL CLOSED — see the post path.
        this.logger.error({ err, userId, postId }, "Censorship failed — refusing to reply");
        throw new Error("Unable to verify content right now. Try again shortly.");
      }

      // Create reply
      const reply = await prisma.postReply.create({
        data: {
          postId,
          authorId: userId,
          authorHandle: member.handle,
          content: filteredContent,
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

      // S7(d): moderate BEFORE the broadcast — see createPost.
      const moderation = await moderateBeforePublish(
        filteredContent,
        this.logger,
        async (reason) => {
          await prisma.postReply.update({ where: { id: reply.id }, data: { isHidden: true } });
          this.io?.to(`user:${userId}`).emit("moderation:flagged", {
            type: "reply",
            id: reply.id,
            reason,
          });
        },
        (reason, opts) => this.fileModerationEscalation({ forumId, replyId: reply.id }, reason, opts),
        "forum",
      );

      // A withheld reply is broadcast to no one and earns nothing: a player
      // must not farm objectives with material that never became visible. A
      // held reply that an admin releases runs publishReply then.
      if (!moderation.withheld) await this.publishReply(reply, forumId, member.handle);

      return reply;
    } catch (error) {
      if (!(error instanceof GameError)) this.logger.error({ err: error }, "Error creating reply");
      throw error;
    }
  }

  /**
   * A page of a post's replies — `forum read <forum> <postId> [page]`.
   * FA: zero callers until now; readPost returns the first 10 only.
   */
  public async getReplies(
    userId: string,
    forumId: string,
    postId: string,
    page: number = 1,
    limit: number = 10,
  ): Promise<{ replies: PostReply[]; total: number; hasMore: boolean }> {
    try {
      await this.access.assertCanEnter(userId, forumId); // FA: the entry rule
      const post = await prisma.post.findUnique({ where: { id: postId }, select: { forumId: true } });
      if (!post || post.forumId !== forumId) throw new NotFoundError("Post not found");
      const skip = (page - 1) * limit;
      const where = { postId, isHidden: false };

      const [replies, total] = await Promise.all([
        prisma.postReply.findMany({
          where,
          skip,
          take: limit,
          orderBy: { createdAt: "asc" },
        }),
        prisma.postReply.count({ where }),
      ]);

      return {
        replies,
        total,
        hasMore: skip + replies.length < total,
      };
    } catch (error) {
      if (!(error instanceof GameError)) this.logger.error({ err: error }, "Error getting replies");
      throw error;
    }
  }

  /**
   * Vote on a post (upvote or downvote, toggle if same value)
   */
  public async voteOnPost(
    userId: string,
    forumId: string,
    postId: string,
    value: 1 | -1,
  ): Promise<{
    postId: string;
    newVoteCount: number;
    userVote: number | null;
  }> {
    try {
      await this.access.assertCanEnter(userId, forumId); // FA: the entry rule
      // Check membership
      const member = await prisma.forumMember.findUnique({
        where: {
          userId_forumId: {
            userId,
            forumId,
          },
        },
      });

      if (!member) {
        throw new AuthorizationError("Must be a forum member to vote");
      }

      // Get the post
      const post = await prisma.post.findUnique({
        where: { id: postId },
      });

      if (!post) {
        throw new NotFoundError("Post not found");
      }

      if (post.forumId !== forumId) {
        throw new ValidationError("Post does not belong to this forum");
      }

      // Check for existing vote
      const existingVote = await prisma.postVote.findUnique({
        where: {
          userId_postId: {
            userId,
            postId,
          },
        },
      });

      let voteDelta = 0;
      let userVote: number | null = null;

      if (existingVote) {
        if (existingVote.value === value) {
          // Same vote — toggle off (remove)
          await prisma.postVote.delete({
            where: { id: existingVote.id },
          });
          voteDelta = -value;
          userVote = null;
        } else {
          // Different vote — update (swing is 2x)
          await prisma.postVote.update({
            where: { id: existingVote.id },
            data: { value },
          });
          voteDelta = value * 2; // e.g. -1 -> +1 = delta of +2
          userVote = value;
        }
      } else {
        // No existing vote — create
        await prisma.postVote.create({
          data: {
            userId,
            postId,
            value,
          },
        });
        voteDelta = value;
        userVote = value;
      }

      // Update post vote count
      const updatedPost = await prisma.post.update({
        where: { id: postId },
        data: {
          votes: {
            increment: voteDelta,
          },
        },
      });

      // Update post author's reputation
      if (post.authorId !== userId) {
        await prisma.forumMember.updateMany({
          where: {
            userId: post.authorId,
            forumId,
          },
          data: {
            reputation: {
              increment: voteDelta,
            },
          },
        });
      }

      return {
        postId,
        newVoteCount: updatedPost.votes,
        userVote,
      };
    } catch (error) {
      if (!(error instanceof GameError)) this.logger.error({ err: error }, "Error voting on post");
      throw error;
    }
  }

  /**
   * Vote on a reply (upvote or downvote, toggle if same value)
   */
  public async voteOnReply(
    userId: string,
    forumId: string,
    replyId: string,
    value: 1 | -1,
  ): Promise<{
    replyId: string;
    newVoteCount: number;
    userVote: number | null;
  }> {
    try {
      await this.access.assertCanEnter(userId, forumId); // FA: the entry rule
      // Check membership
      const member = await prisma.forumMember.findUnique({
        where: {
          userId_forumId: {
            userId,
            forumId,
          },
        },
      });

      if (!member) {
        throw new AuthorizationError("Must be a forum member to vote");
      }

      // Get the reply
      const reply = await prisma.postReply.findUnique({
        where: { id: replyId },
        include: { post: true },
      });

      if (!reply) {
        throw new NotFoundError("Reply not found");
      }

      if (reply.post.forumId !== forumId) {
        throw new ValidationError("Reply does not belong to this forum");
      }

      // Check for existing vote
      const existingVote = await prisma.postVote.findUnique({
        where: {
          userId_replyId: {
            userId,
            replyId,
          },
        },
      });

      let voteDelta = 0;
      let userVote: number | null = null;

      if (existingVote) {
        if (existingVote.value === value) {
          // Same vote — toggle off (remove)
          await prisma.postVote.delete({
            where: { id: existingVote.id },
          });
          voteDelta = -value;
          userVote = null;
        } else {
          // Different vote — update
          await prisma.postVote.update({
            where: { id: existingVote.id },
            data: { value },
          });
          voteDelta = value * 2;
          userVote = value;
        }
      } else {
        // No existing vote — create
        await prisma.postVote.create({
          data: {
            userId,
            replyId,
            value,
          },
        });
        voteDelta = value;
        userVote = value;
      }

      // Update reply vote count
      const updatedReply = await prisma.postReply.update({
        where: { id: replyId },
        data: {
          votes: {
            increment: voteDelta,
          },
        },
      });

      // Update reply author's reputation
      if (reply.authorId !== userId) {
        await prisma.forumMember.updateMany({
          where: {
            userId: reply.authorId,
            forumId,
          },
          data: {
            reputation: {
              increment: voteDelta,
            },
          },
        });
      }

      return {
        replyId,
        newVoteCount: updatedReply.votes,
        userVote,
      };
    } catch (error) {
      if (!(error instanceof GameError)) this.logger.error({ err: error }, "Error voting on reply");
      throw error;
    }
  }

  // ==================== TAGS ====================

  /**
   * Get posts filtered by tag with pagination
   */
  public async getPostsByTag(
    userId: string,
    forumId: string,
    tag: string,
    page: number = 1,
    limit: number = 20,
  ): Promise<{ posts: Post[]; total: number; hasMore: boolean }> {
    try {
      await this.access.assertCanEnter(userId, forumId); // FA: the entry rule
      const skip = (page - 1) * limit;

      const where = {
        forumId,
        isHidden: false, // S7 review: blocked posts stay out of tag listings too
        tags: {
          has: tag,
        },
      };

      const [posts, total] = await Promise.all([
        prisma.post.findMany({
          where,
          skip,
          take: limit,
          orderBy: [
            { isPinned: "desc" as const },
            { createdAt: "desc" as const },
          ],
        }),
        prisma.post.count({ where }),
      ]);

      return {
        posts,
        total,
        hasMore: skip + posts.length < total,
      };
    } catch (error) {
      if (!(error instanceof GameError)) this.logger.error({ err: error }, "Error getting posts by tag");
      throw error;
    }
  }

  // ==================== CONTENT REPORTING ====================

  /**
   * S7: put a post or reply in the admin review queue on behalf of moderation.
   *
   * Used when automated moderation could not finish for content already
   * published — the re-check was abandoned, or it judged the content unsafe
   * and hiding it failed. Filed as SYSTEM, so it appears in `forum reports`
   * (system-wide) and the forum's own queue beside player reports. Bypasses
   * reportContent's membership check, which SYSTEM would fail.
   */
  public async fileModerationEscalation(
    target: { forumId: string; postId?: string; replyId?: string },
    reason: string,
    opts?: EscalationOpts,
  ): Promise<void> {
    const reporterId = await getSystemUserId();
    const report = await prisma.postReport.create({
      data: {
        reporterId,
        forumId: target.forumId,
        ...(target.postId ? { postId: target.postId } : {}),
        ...(target.replyId ? { replyId: target.replyId } : {}),
        reason: `[auto-moderation] ${reason}`,
        holdsContent: opts?.holdsContent === true,
        heldAfterPublish: opts?.heldAfterPublish === true,
      },
    });
    this.logger.warn({ ...target, reportId: report.id, reason }, "S7: forum content escalated to admin review");
  }

  /**
   * Get paginated forum members
   */
  public async getForumMembers(
    userId: string,
    forumId: string,
    page: number = 1,
    limit: number = 20,
  ): Promise<{ members: ForumMember[]; total: number; hasMore: boolean }> {
    try {
      await this.access.assertCanEnter(userId, forumId); // FA: the entry rule
      const skip = (page - 1) * limit;

      const [members, total] = await Promise.all([
        prisma.forumMember.findMany({
          where: { forumId },
          skip,
          take: limit,
          orderBy: { reputation: "desc" },
        }),
        prisma.forumMember.count({ where: { forumId } }),
      ]);

      return {
        members,
        total,
        hasMore: skip + members.length < total,
      };
    } catch (error) {
      if (!(error instanceof GameError)) this.logger.error({ err: error }, "Error getting forum members");
      throw error;
    }
  }

  /**
   * Get a specific member's profile
   */
  public async getMemberProfile(
    userId: string,
    forumId: string,
    handle: string,
  ): Promise<ForumMember> {
    try {
      await this.access.assertCanEnter(userId, forumId); // FA: the entry rule
      const member = await prisma.forumMember.findFirst({
        where: {
          forumId,
          handle,
        },
      });

      if (!member) {
        throw new NotFoundError("Member not found");
      }

      return member;
    } catch (error) {
      if (!(error instanceof GameError)) this.logger.error({ err: error }, "Error getting member profile");
      throw error;
    }
  }
}

export default ForumService;
