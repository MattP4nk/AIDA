import type { MessageData } from "../../../../shared/types/commandData";
import { Command, CommandResult } from "../../../../shared/types";
import { CommandModule, CommandContext } from "./interface";
import { successResult, errorResult } from "./helpers";
import {
  sanitizeMessageContent,
  validateMessageContent,
} from "../../utils/validators";
import {
  render,
  list,
  multiPanel,
  infoBox,
  helpPanel,
  statusCard,
  HelpEntry,
  textRows,
} from "./asciiBox";
import { getInlineGlyph } from "../../utils/asciiAvatars";
import {
  isAIPersonaUsername,
  resolvePersonaName,
  shouldRequireToken,
} from "../../utils/tokenConsumption";
import { chat, forums as forumsSvc, messages as messagesSvc, users } from "./deps";
import { forumHandle } from "../../utils/forumHandle";



const POSTS_PER_PAGE = 8;
const REPLIES_PER_PAGE = 10;

/** An optional page argument: absent → 1, a positive integer → it, else null. */
function pageArg(arg: string | undefined): number | null {
  if (arg === undefined) return 1;
  return /^[1-9]\d{0,3}$/.test(arg) ? Number(arg) : null;
}

export class SocialCommandsModule implements CommandModule {
  public category = "social";
  public commands: Set<string> = new Set([
    "msg",
    // Synonyms of msg. The client always opened the chat dialog for these
    // and dropped any text typed after them; with arguments they now come
    // here (client commandResult.ts SEND_WITH_ARGS, 2026-12-22).
    "dm",
    "message",
    "mail",
    "inbox",
    "forum",
    "proxy",
    "chat",
    "contact",
  ]);

  public async execute(
    command: Command,
    context: CommandContext,
  ): Promise<CommandResult> {
    switch (command.command) {
      case "msg":
      case "dm":
      case "message":
        return await this.handleMsg(command, context);
      case "mail":
        return await this.handleMail(command, context);
      case "inbox":
        return await this.handleInbox(command, context);
      case "contact":
        return await this.handleContact(command, context);
      case "chat":
        return await this.handleChatCommand(command, context);
      case "forum":
        return await this.handleForum(command, context);
      case "proxy":
        return await this.handleProxy(command, context);
      default:
        return errorResult(`Unknown social command: ${command.command}`);
    }
  }

  public getCommandInfo(): import("./interface").CommandInfo[] {
    return [
      {
        command: "msg",
        category: "social",
        description: "Send a quick private message to another player",
        usage: "msg <username> <message>",
        examples: [
          "msg alice Hey, how are you?",
          "msg bob Check out this hack!",
        ],
      },
      {
        command: "mail",
        category: "social",
        description: "Send a formal email with subject",
        usage: "mail <username> <subject> <message> [--encrypt|-e]",
        examples: [
          "mail admin Report Found a bug in the system",
          "mail colleague Meeting Tomorrow's briefing at 10AM",
        ],
      },
      {
        command: "inbox",
        category: "social",
        description: "Check your inbox for new messages",
        usage: "inbox",
        examples: ["inbox"],
      },
      {
        command: "contact",
        category: "social",
        description: "Manage your contact list",
        usage: "contact [list|add|accept|decline|remove] [username]",
        examples: ["contact list", "contact add alice", "contact accept bob", "contact decline carol", "contact remove bob"],
      },
      {
        command: "chat",
        category: "social",
        description: "Real-time chat with other players",
        usage: "chat [history <contactId>]",
        examples: ["chat", "chat history user-123"],
      },
      {
        command: "forum",
        category: "social",
        description:
          "[Social 5] Access darknet forums and underground networks",
        usage:
          "forum [scan|access|register|post|read|search|reply|vote|tag|report|reports|resolve|pin|lock|ban|unban|delete|edit|members|profile]",
        examples: [
          "forum scan",
          "forum access hackthenet",
          "forum post <id> <title> <content> [--tags tag1,tag2]",
          "forum reply <id> <postId> Great post!",
          "forum vote <id> <postId> up",
          "forum members <id>",
          "forum pin <id> <postId>",
          "forum report <id> <postId> Spam content",
        ],
      },
      {
        command: "proxy",
        category: "social",
        description:
          "[Network 10] Manage proxy connections for secure darkweb access",
        usage: "proxy [list|connect|disconnect|status]",
        examples: ["proxy list", "proxy connect proxy1", "proxy status"],
      },
    ];
  }

  private async handleMsg(
    command: Command,
    context: CommandContext,
  ): Promise<CommandResult> {
    const { userId } = context;
    const args = command.args || [];
    const encrypt = args.includes("--encrypt") || args.includes("-e");
    const filteredArgs = args.filter(
      (a: string) => a !== "--encrypt" && a !== "-e",
    );
    const recipientUsername = filteredArgs[0];
    const content = filteredArgs.slice(1).join(" ");

    if (!recipientUsername || !content) {
      return errorResult("Usage: msg <username> <message> [--encrypt]");
    }

    // Validate and sanitize content
    const contentValidation = validateMessageContent(content);
    if (!contentValidation.isValid) {
      return errorResult(contentValidation.error || "Invalid message content");
    }

    const sanitizedContent = sanitizeMessageContent(content);

    // Case-insensitive, as persona detection below already was: an exact
    // match refused `msg aida …` before persona routing could run.
    const recipient = await users().findByUsername(recipientUsername);

    if (!recipient) {
      return errorResult(`User '${recipientUsername}' not found`);
    }

    const messageService = messagesSvc();

    // ── AI Persona token-gated routing ──────────────────────────
    // If the recipient is a known AI persona and the player is NOT
    // in an active tutorial with The Architect, require a token.
    if (isAIPersonaUsername(recipientUsername)) {
      const requiresToken = await shouldRequireToken(
        userId,
        recipientUsername,
      );

      if (requiresToken) {
        const personaName = resolvePersonaName(recipientUsername)!;
        const tokenResult = await messageService.sendTokenMessage(
          userId,
          personaName,
          "", // msg command has no subject
          sanitizedContent,
        );

        const personaGlyph = getInlineGlyph("ai");
        if (!tokenResult.success) {
          return errorResult(tokenResult.error || "Failed to send token message");
        }

        return {
          success: true,
          output: `${personaGlyph} Message sent to ${personaName} (1 token consumed). They will reply shortly.`,
          timestamp: new Date(),
        };
      }
    }

    const result = await messageService.sendPrivateMessage(
      userId,
      recipient.id,
      {
        content: sanitizedContent,
        subject: "",
        messageType: "private",
        encrypt: encrypt || false,
      },
    );

    const recipientGlyph = getInlineGlyph("player");
    return {
      success: result.success,
      output: result.success
        ? `${recipientGlyph} ${result.message}`
        : result.message,
      ...(result.success && result.data?.message ? { data: { message: result.data.message as MessageData } } : {}),
      timestamp: new Date(),
    };
  }

  private async handleMail(
    command: Command,
    context: CommandContext,
  ): Promise<CommandResult> {
    const { userId } = context;
    const subCommand = command.args[0]?.toLowerCase();

    // Handle subcommands
    if (subCommand === "sent") {
      const messageService = messagesSvc();
      const result = await messageService.getSentMessages(userId, {
        limit: 20,
      });

      if (!result.success || !result.data) {
        return errorResult("Failed to retrieve sent messages");
      }

      const messages = result.data.messages;
      if (messages.length === 0) {
        return {
          success: true,
          output: "Sent box is empty",
          data: { messages: [] },
          timestamp: new Date(),
        };
      }

      const items = messages.map(
        (msg: any) =>
          `To ${msg.recipientUsername}: ${msg.subject || "(No Subject)"} - ${msg.content.substring(0, 30)}...`,
      );

      return {
        success: true,
        output: render(list("SENT MESSAGES", items, 50)).split("\n"),
        data: { messages: result.data.messages as MessageData[] },
        timestamp: new Date(),
      };
    }

    if (subCommand === "read") {
      const messageId = command.args[1];
      if (!messageId) {
        return errorResult("Usage: mail read <messageId>");
      }

      const messageService = messagesSvc();
      const result = await messageService.markAsRead(messageId, userId);

      return result.success ? successResult(result.message) : errorResult(result.message);
    }

    // The recipient's (or sender's) own decryption, with the stored key.
    // MailDialog's decrypt button ran `crack <id>` — the THIRD-PARTY attack,
    // which only starts a background process and never returns the body — so
    // it always reported failure. `requestDecryption` existed for this and
    // had zero callers (2026-12-22).
    if (subCommand === "decrypt") {
      const messageId = command.args[1];
      if (!messageId) {
        return errorResult("Usage: mail decrypt <messageId>");
      }
      const result = await messagesSvc().requestDecryption(messageId, userId);
      const content: unknown = result.data?.content;
      if (!result.success || typeof content !== "string") {
        return errorResult(result.message || "Failed to decrypt message");
      }
      return { success: true, output: content, data: { content }, timestamp: new Date() };
    }

    if (subCommand === "delete") {
      const messageId = command.args[1];
      if (!messageId) {
        return errorResult("Usage: mail delete <messageId>");
      }

      const messageService = messagesSvc();
      const result = await messageService.deleteMessage(messageId, userId);

      return result.success ? successResult(result.message) : errorResult(result.message);
    }

    if (subCommand === "report") {
      const messageId = command.args[1];
      const reason = command.args.slice(2).join(" ");
      if (!messageId || !reason) {
        return errorResult("Usage: mail report <messageId> <reason>");
      }
      const messageService = messagesSvc();
      const result = await messageService.reportMessage(userId, messageId, reason);
      if (!result.success) {
        return errorResult(result.message);
      }
      return successResult("Report submitted. Thank you for helping keep the network safe.");
    }

    // Default: Send mail
    // Usage: mail <username> <subject> <message> [--encrypt|-e]
    // Supports quoted usernames: mail "The Architect" <subject> <message>
    const args = command.args || [];
    const encrypt = args.includes("--encrypt") || args.includes("-e");
    const filteredArgs = args.filter(
      (a: string) => a !== "--encrypt" && a !== "-e",
    );

    // Parse recipient — handle quoted multi-word usernames
    let recipientUsername: string | undefined;
    let restArgs: string[];

    const rawInput = filteredArgs.join(" ");
    if (rawInput.startsWith('"')) {
      const closeQuote = rawInput.indexOf('"', 1);
      if (closeQuote > 1) {
        recipientUsername = rawInput.substring(1, closeQuote);
        restArgs = rawInput.substring(closeQuote + 1).trim().split(/\s+/);
      } else {
        // Unclosed quote — strip leading " and use first word
        recipientUsername = filteredArgs[0]?.replace(/^"|"$/g, "");
        restArgs = filteredArgs.slice(1);
      }
    } else {
      recipientUsername = filteredArgs[0];
      restArgs = filteredArgs.slice(1);
    }

    const subject = restArgs[0];
    const content = restArgs.slice(1).join(" ");

    if (!recipientUsername || !subject || !content) {
      return errorResult([
        "Usage: mail <username> <subject> <message> [--encrypt|-e]",
        "       mail sent",
        "       mail read <id>",
        "       mail delete <id>",
        "       mail report <id> <reason>",
      ].join("\n"));
    }

    // Validate and sanitize content
    const contentValidation = validateMessageContent(content);
    if (!contentValidation.isValid) {
      return errorResult(contentValidation.error || "Invalid message content");
    }

    const sanitizedContent = sanitizeMessageContent(content);
    const sanitizedSubject = sanitizeMessageContent(subject);

    const recipient = await users().findByUsername(recipientUsername);

    if (!recipient) {
      return errorResult(`User '${recipientUsername}' not found`);
    }

    const messageService = messagesSvc();

    // ── AI Persona token-gated routing ──────────────────────────
    if (isAIPersonaUsername(recipientUsername)) {
      const requiresToken = await shouldRequireToken(
        userId,
        recipientUsername,
      );

      if (requiresToken) {
        const personaName = resolvePersonaName(recipientUsername)!;
        const tokenResult = await messageService.sendTokenMessage(
          userId,
          personaName,
          sanitizedSubject,
          sanitizedContent,
        );

        const personaGlyph = getInlineGlyph("ai");
        if (!tokenResult.success) {
          return errorResult(tokenResult.error || "Failed to send token message");
        }

        return {
          success: true,
          output: `${personaGlyph} Mail sent to ${personaName} (1 token consumed). They will reply shortly.`,
          timestamp: new Date(),
        };
      }
    }

    const result = await messageService.sendPrivateMessage(
      userId,
      recipient.id,
      {
        content: sanitizedContent,
        subject: sanitizedSubject,
        messageType: "private",
        encrypt: encrypt || false,
      },
    );

    const mailGlyph = getInlineGlyph("player");
    return {
      success: result.success,
      output: result.success
        ? `${mailGlyph} ${result.message}`
        : result.message,
      timestamp: new Date(),
    };
  }

  private async handleInbox(
    _command: Command,
    context: CommandContext,
  ): Promise<CommandResult> {
    const { userId } = context;
    const messageService = messagesSvc();
    const result = await messageService.getInbox(userId, { limit: 10 });

    if (!result.success || !result.data) {
      return errorResult("Failed to retrieve inbox");
    }

    const messages = result.data.messages;
    if (messages.length === 0) {
      return successResult("Inbox is empty");
    }

    const items = messages.map(
      (msg: any) =>
        `[${msg.isRead ? " " : "*"}] ${msg.senderUsername}: ${msg.subject || "(No Subject)"} - ${msg.content.substring(0, 30)}...`,
    );

    return {
      success: true,
      output: render(list("INBOX", items, 50)).split("\n"),
      data: { messages: result.data.messages as MessageData[] },
      timestamp: new Date(),
    };
  }

  private async handleContact(
    command: Command,
    context: CommandContext,
  ): Promise<CommandResult> {
    const { userId } = context;
    const action = command.args[0]?.toLowerCase() || "list";
    const targetUsername = command.args[1];

    if (action === "list") {
      const { accepted, outgoing, incoming } = await chat().listContacts(userId);

      if (accepted.length + outgoing.length + incoming.length === 0) {
        return successResult("No contacts found.");
      }

      const items = [
        ...accepted,
        ...outgoing.map((u) => `${u} (pending)`),
        ...incoming.map((u) => `${u} (wants to add you — 'contact accept ${u}')`),
      ];
      return {
        success: true,
        output: render(list("CONTACTS", items, 44)).split("\n"),
        timestamp: new Date(),
      };
    }

    if (action === "add") {
      if (!targetUsername) {
        return errorResult("Usage: contact add <username>");
      }

      const r = await chat().addContact(userId, targetUsername);
      return r.ok ? successResult(r.message) : errorResult(r.message);
    }

    if (action === "remove") {
      if (!targetUsername) {
        return errorResult("Usage: contact remove <username>");
      }

      const r = await chat().removeContact(userId, targetUsername);
      return r.ok ? successResult(r.message) : errorResult(r.message);
    }

    if (action === "accept" || action === "decline") {
      if (!targetUsername) {
        return errorResult(`Usage: contact ${action} <username>`);
      }
      const r = action === "accept"
        ? await chat().acceptContact(userId, targetUsername)
        : await chat().declineContact(userId, targetUsername);
      return r.ok ? successResult(r.message) : errorResult(r.message);
    }

    return errorResult("Usage: contact [list|add|accept|decline|remove] [username]");
  }

  private async handleForum(
    command: Command,
    context: CommandContext,
  ): Promise<CommandResult> {
    const { userId } = context;
    const subCommand = command.args[0]?.toLowerCase();

    const forumService = forumsSvc();

    try {
      // SEED2: the forum argument may be a short name ("junction"), url or
      // name, among the forums this player has found — resolved once here
      // for every subcommand that takes one (all but scan and the listing).
      // The forum as the player typed it, for hints that repeat it.
      const forumRef = command.args[1] ?? "";
      if (subCommand && subCommand !== "scan" && subCommand !== "list" && command.args[1]) {
        const forumId = await forumService.access.resolveForumRef(userId, command.args[1]);
        command = { ...command, args: [command.args[0]!, forumId, ...command.args.slice(2)] };
      }

      // forum / forum list - list discovered forums ("forum list" is what
      // the tutorial tells a new player to type)
      if (!subCommand || subCommand === "list") {
        const forums = await forumService.access.getDiscoveredForums(userId);

        if (forums.length === 0) {
          return successResult([
            "No forums discovered yet.",
            "Use 'forum scan' to search for forums.",
          ]);
        }

        const sections = forums.map((forum: any) => {
          const rows: Array<{ label: string; value: string }> = [
            { label: "Description:  ", value: forum.description },
            { label: "Security:     ", value: `${forum.securityLevel}` },
            { label: "Members:      ", value: `${forum._count?.members || 0}` },
            { label: "Posts:        ", value: `${forum._count?.posts || 0}` },
          ];
          if (forum.requiresProxy)
            rows.push({ label: "", value: "[!] Requires proxy connection" });
          if (forum.isHoneypot)
            rows.push({ label: "", value: "[!] WARNING: Potential honeypot" });
          rows.unshift({ label: "Open with:    ", value: `forum access ${forumHandle(forum)}` });
          return { heading: `${forum.name}  [${forum.id}]`, rows };
        });

        const output = multiPanel("DISCOVERED FORUMS", sections, 46);

        return {
          success: true,
          output: render(output).split("\n"),
          timestamp: new Date(),
        };
      }

      // forum scan - discover new forums
      if (subCommand === "scan") {
        const useProxy = command.args.includes("--proxy");
        const result = await forumService.access.scanForForums(userId, useProxy);

        const rows: Array<{ label: string; value: string }> = [
          {
            label: "Found:           ",
            value: `${result.forums.length} forums`,
          },
          { label: "New discoveries:  ", value: `${result.newDiscoveries}` },
        ];
        // SEED2: name what was found — this used to give only the count, and
        // every next step needs the forum.
        for (const f of result.forums) {
          rows.push({ label: `  ${forumHandle(f).padEnd(14)}`, value: f.name });
        }
        if (result.forums.length > 0) {
          // The public hub when it is in reach — that is where people are.
          const first = result.forums.find((f: { category: string }) => f.category === "public") ?? result.forums[0]!;
          rows.push({ label: "", value: "" });
          rows.push({ label: "Open one:  ", value: `forum access ${forumHandle(first)}` });
        }

        if (result.requiresHigherSkills.length > 0) {
          rows.push({ label: "", value: "" });
          rows.push({ label: "Requires higher skills:", value: "" });
          result.requiresHigherSkills.forEach((f: string) =>
            rows.push({ label: "  - ", value: f }),
          );
        }

        // FA: other factions' boards — named so a player knows they exist,
        // never entered by anyone outside the faction.
        if (result.membersOnly && result.membersOnly.length > 0) {
          rows.push({ label: "", value: "" });
          rows.push({ label: "Members only:", value: "" });
          result.membersOnly.forEach((f: string) => rows.push({ label: "  - ", value: f }));
        }

        const output = infoBox("FORUM SCAN RESULTS", rows, 44);

        return {
          success: true,
          output: render(output).split("\n"),
          timestamp: new Date(),
        };
      }

      // forum access <forum> [page] - open a forum (by name or id) at a page of posts
      if (subCommand === "access") {
        const forumId = command.args[1];
        if (!forumId) {
          return errorResult("Usage: forum access <forum> [page] [--proxy]");
        }
        const page = pageArg(command.args.slice(2).filter((a) => a !== "--proxy")[0]);
        if (page === null) return errorResult("Usage: forum access <forum> [page] [--proxy]");

        const useProxy = command.args.includes("--proxy");
        const access = await forumService.access.accessForum(
          userId,
          forumId,
          useProxy,
        );

        const infoRows: Array<{ label: string; value: string }> = [
          ...textRows(access.forum.description, 48),
          {
            label: "Members:       ",
            value: `${access.forum._count?.members || 0}`,
          },
          {
            label: "Posts:         ",
            value: `${access.forum._count?.posts || 0}`,
          },
          {
            label: "Member Status: ",
            value: access.isMember ? "✓ Registered" : "✗ Not registered",
          },
        ];

        if (access.requiresProxy) {
          infoRows.push({ label: "", value: "[!] Requires proxy connection" });
        }

        if (access.isHoneypot) {
          infoRows.push({
            label: "",
            value: "[!] WARNING: This may be a honeypot!",
          });
        }

        // FA: a page of posts. This showed the first 5 of accessForum's 20
        // with no way to see the rest, so a board's sixth thread was
        // unreachable.
        const ref = forumHandle(access.forum);
        const listing = await forumService.getPosts(userId, access.forum.id, page, POSTS_PER_PAGE);
        const pages = Math.max(1, Math.ceil(listing.total / POSTS_PER_PAGE));
        const postRows: Array<{ label: string; value: string }> = [];
        // The title wraps on its own rows and the id gets one of its own: a
        // row is 46 characters, and `[<25-char id>] title` cut every title to
        // its first 17 — players read by id but choose by title.
        listing.posts.forEach((post: any, i: number) => {
          if (i > 0) postRows.push({ label: "", value: "" });
          postRows.push(...textRows(`${post.title} — ${post.authorHandle}`, 48));
          postRows.push({ label: "  ", value: post.id });
        });
        if (listing.posts.length === 0) postRows.push({ label: "", value: page > 1 ? `No page ${page} — there ${pages === 1 ? "is 1 page" : `are ${pages} pages`}.` : "No posts yet." });
        if (listing.hasMore) postRows.push({ label: "", value: `More: forum access ${ref} ${page + 1}` });

        // SEED2: the real usage, with the forum's short name. These read
        // `forum read <postId>` and `forum post <title> <content>` — both
        // fail, as each needs the forum too — so a player following the
        // board's own hints could neither read nor post.
        const cmdRows: Array<{ label: string; value: string }> = [
          { label: `forum read ${ref} <postId>`, value: "  Read a post" },
        ];
        if (access.isMember) {
          cmdRows.push({
            label: `forum post ${ref} "title" "text"`,
            value: "  Create a post",
          });
        } else {
          cmdRows.push({
            label: `forum register ${ref} <handle>`,
            value: "  Register",
          });
        }

        const sections = [
          { rows: infoRows },
          { heading: pages > 1 ? `POSTS (page ${Math.min(page, pages)} of ${pages})` : "POSTS", rows: postRows },
          { heading: "COMMANDS", rows: cmdRows },
        ];

        const output = multiPanel(access.forum.name, sections, 48);

        return {
          success: true,
          output: render(output).split("\n"),
          timestamp: new Date(),
        };
      }

      // forum register <forumId> <handle> - register on a forum
      if (subCommand === "register") {
        const forumId = command.args[1];
        const handle = command.args[2];

        if (!forumId || !handle) {
          return errorResult("Usage: forum register <forum> <handle>");
        }

        await forumService.access.registerForumAccount(userId, forumId, handle);

        return {
          success: true,
          output: `✓ Successfully registered on forum as '${handle}'`,
          timestamp: new Date(),
        };
      }

      // forum post <forumId> <title> <content> [--tags tag1,tag2] - create a post
      if (subCommand === "post") {
        const forumId = command.args[1];
        const title = command.args[2];

        const tagsIndex = command.args.indexOf("--tags");
        let tags: string[] | undefined;
        const tagsValue =
          tagsIndex !== -1 ? command.args[tagsIndex + 1] : undefined;
        if (tagsValue) {
          tags = tagsValue.split(",");
        }
        const contentParts = command.args
          .slice(3)
          .filter((_: string, i: number) => {
            const absIdx = i + 3;
            return absIdx !== tagsIndex && absIdx !== tagsIndex + 1;
          });
        const content = contentParts.join(" ");

        if (!forumId || !title || !content) {
          return errorResult("Usage: forum post <forum> <title> <content> [--tags tag1,tag2]");
        }

        const post = await forumService.createPost(
          userId,
          forumId,
          title,
          content,
          tags,
        );

        return {
          success: true,
          output: [
            `✓ Post created successfully`,
            `Title: ${post.title}`,
            `Post ID: ${post.id}`,
          ],
          timestamp: new Date(),
        };
      }

      // forum read <forumId> <postId> - read a specific post
      if (subCommand === "read") {
        const forumId = command.args[1];
        const postId = command.args[2];

        const page = pageArg(command.args[3]);
        if (!forumId || !postId || page === null) {
          return errorResult("Usage: forum read <forum> <postId> [reply page]");
        }

        const post = await forumService.readPost(userId, forumId, postId);
        // FA: replies a page at a time — readPost carries the first 10 only.
        const replyPage = await forumService.getReplies(userId, forumId, postId, page, REPLIES_PER_PAGE);

        const authorGlyph = getInlineGlyph("player");
        const metaRows: Array<{ label: string; value: string }> = [
          { label: "Author:  ", value: `${authorGlyph} ${post.authorHandle}` },
          {
            label: "Date:    ",
            value: new Date(post.createdAt).toLocaleString(),
          },
          { label: "Views:   ", value: `${post.viewCount}` },
        ];

        const contentRows: Array<{ label: string; value: string }> = textRows(post.content, 48);

        if (post.storyRelevant) {
          contentRows.push({ label: "", value: "" });
          contentRows.push({
            label: "",
            value: "[*] This post contains story-relevant information",
          });
        }

        if (post.keyFragmentId) {
          contentRows.push({ label: "", value: "" });
          contentRows.push({
            label: "",
            value: "[KEY] This post contains a key fragment!",
          });
        }

        const sections = [
          { rows: metaRows },
          { heading: "CONTENT", rows: contentRows },
        ];
        // SEED2: the replies — readPost fetched them and nothing showed them,
        // so a conversation could be joined but never read.
        const replies = replyPage.replies;
        const replyPages = Math.max(1, Math.ceil(replyPage.total / REPLIES_PER_PAGE));
        if (replies.length > 0 || page > 1) {
          const from = (page - 1) * REPLIES_PER_PAGE;
          sections.push({
            heading: replyPage.total > replies.length
              ? `REPLIES (${replies.length ? `${from + 1}-${from + replies.length}` : "none"} of ${replyPage.total})`
              : `REPLIES (${replies.length})`,
            rows: [
              ...replies.flatMap((r: any, i: number) => [
                ...(i > 0 ? [{ label: "", value: "" }] : []),
                { label: "", value: `${r.authorHandle}:` },
                ...textRows(r.content, 48, "  "),
              ]),
              ...(replies.length === 0 ? [{ label: "", value: `No reply page ${page} — there ${replyPages === 1 ? "is 1" : `are ${replyPages}`}.` }] : []),
              // Spelled with <postId>: with a real id the command is a
              // character wider than the row.
              ...(replyPage.hasMore ? [{ label: "", value: "" }, ...textRows(`More: add the page — forum read ${forumRef} <postId> ${page + 1}`, 48)] : []),
            ],
          });
        }

        // A title too long for the header row is cut there — so say it in full.
        if (post.title.length > 46) sections.unshift({ rows: textRows(post.title, 48) });
        const output = multiPanel(post.title, sections, 48);

        return {
          success: true,
          output: render(output).split("\n"),
          timestamp: new Date(),
        };
      }

      // forum search <forumId> <query> - search posts
      if (subCommand === "search") {
        const forumId = command.args[1];
        const query = command.args.slice(2).join(" ");

        if (!forumId || !query) {
          return errorResult("Usage: forum search <forum> <query>");
        }

        const posts = await forumService.searchPosts(userId, forumId, query);

        if (posts.length === 0) {
          return successResult("No posts found matching your search.");
        }

        const items = posts.map(
          (post: any) =>
            `[${post.id}] ${post.title} (by ${post.authorHandle}) - ${post.content.substring(0, 40)}...`,
        );

        const output = list(
          `SEARCH RESULTS (${posts.length} found)`,
          items,
          50,
        );

        return {
          success: true,
          output: render(output).split("\n"),
          timestamp: new Date(),
        };
      }

      // forum reply <forumId> <postId> <content...> - reply to a post
      if (subCommand === "reply") {
        const forumId = command.args[1];
        const postId = command.args[2];
        const content = command.args.slice(3).join(" ");

        if (!forumId || !postId || !content) {
          return errorResult("Usage: forum reply <forum> <postId> <content>");
        }

        await forumService.createReply(
          userId,
          forumId,
          postId,
          content,
        );

        return {
          success: true,
          output: `✓ Reply posted successfully`,
          timestamp: new Date(),
        };
      }

      // forum vote <forumId> <postId> up|down - vote on a post or reply
      if (subCommand === "vote") {
        const forumId = command.args[1];

        if (command.args.length >= 5) {
          // Reply vote: forum vote <forumId> <postId> <replyId> up|down
          const replyId = command.args[3];
          const direction = command.args[4]?.toLowerCase();

          if (
            !forumId ||
            !replyId ||
            (direction !== "up" && direction !== "down")
          ) {
            return errorResult("Usage: forum vote <forum> <postId> <replyId> up|down");
          }

          const value = direction === "up" ? 1 : -1;
          const result = await forumService.voteOnReply(
            userId,
            forumId,
            replyId,
            value as 1 | -1,
          );

          return {
            success: true,
            output: `✓ Vote recorded. Reply now has ${result.newVoteCount} votes`,
            timestamp: new Date(),
          };
        } else {
          // Post vote: forum vote <forumId> <postId> up|down
          const postId = command.args[2];
          const direction = command.args[3]?.toLowerCase();

          if (
            !forumId ||
            !postId ||
            (direction !== "up" && direction !== "down")
          ) {
            return errorResult("Usage: forum vote <forum> <postId> up|down");
          }

          const value = direction === "up" ? 1 : -1;
          const result = await forumService.voteOnPost(
            userId,
            forumId,
            postId,
            value as 1 | -1,
          );

          return {
            success: true,
            output: `✓ Vote recorded. Post now has ${result.newVoteCount} votes`,
            timestamp: new Date(),
          };
        }
      }

      // forum tag <forumId> <tag> - browse posts by tag
      if (subCommand === "tag") {
        const forumId = command.args[1];
        const tag = command.args[2];

        if (!forumId || !tag) {
          return errorResult("Usage: forum tag <forum> <tag>");
        }

        const result = await forumService.getPostsByTag(userId, forumId, tag);

        if (result.posts.length === 0) {
          return successResult(`No posts found with tag '${tag}'.`);
        }

        const items = result.posts.map(
          (post: any) => `[${post.id}] ${post.title} (by ${post.authorHandle})`,
        );

        const output = list(
          `POSTS TAGGED [${tag}] (${result.total} total)`,
          items,
          50,
        );

        return {
          success: true,
          output: render(output).split("\n"),
          timestamp: new Date(),
        };
      }

      // forum report <forumId> <postId> <reason...> - report a post
      if (subCommand === "report") {
        const forumId = command.args[1];
        const postId = command.args[2];
        const reason = command.args.slice(3).join(" ");

        if (!forumId || !postId || !reason) {
          return errorResult("Usage: forum report <forum> <postId> <reason>");
        }

        await forumService.moderation.reportContent(
          userId,
          forumId,
          postId,
          undefined,
          reason,
        );

        return {
          success: true,
          output: `✓ Report submitted`,
          timestamp: new Date(),
        };
      }

      // forum reports [forumId] - view pending reports (forum admin or system admin)
      // Without forumId: shows reports across ALL forums (system admin/moderator only)
      // With forumId: shows reports for that forum (forum admin or system admin)
      if (subCommand === "reports") {
        const forumId = command.args[1];
        const reportId = command.args[2];

        // forum reports <forumId> <reportId> - one report in full, content included
        if (forumId && reportId) {
          const r = await forumService.moderation.getReportDetail(userId, forumId, reportId);
          const target = r.post ?? r.reply;
          const lines = [
            `FORUM REPORT ${r.id}`,
            `  Status:   ${r.status}${r.holdsContent ? "  (HOLD — dismiss releases it, action removes it)" : ""}`,
            `  Filed:    ${r.createdAt.toISOString()} by ${r.reporter.username}`,
            `  Reason:   ${r.reason}`,
            `  Author:   ${target?.authorHandle ?? "?"}   ${target ? (target.isHidden ? "hidden" : "visible") : "deleted"}`,
            ...(r.post ? [`  Title:    ${r.post.title}`] : [`  (a reply)`]),
            "  Content:",
            ...(target?.content ?? "(deleted)").split("\n").map((l) => `    ${l}`),
            `  Resolve:  forum resolve ${forumId} ${r.id} dismiss|action`,
          ];
          return { success: true, output: lines, timestamp: new Date() };
        }

        if (!forumId) {
          // System-wide reports (system admin/moderator only)
          const result = await forumService.moderation.getSystemReports(userId);

          if (result.reports.length === 0) {
            return successResult("No pending reports across any forum.");
          }

          const items = result.reports.map(
            (report: any) =>
              `[${report.id}] [${report.forum?.name || "unknown"}] ${report.holdsContent ? "HOLD " : ""}${report.reason} (by ${report.reporter?.username || "?"}) — ${report.post ? `post: ${report.post.title}` : `reply by ${report.reply?.authorHandle || "?"}`}`,
          );

          const output = list(
            `SYSTEM REPORTS (${result.total} pending)`,
            items,
            70,
          );

          return {
            success: true,
            output: render(output).split("\n"),
            timestamp: new Date(),
          };
        }

        const reports = await forumService.moderation.getReports(userId, forumId);

        if (reports.length === 0) {
          return successResult("No pending reports.");
        }

        const items = reports.map(
          (report: any) =>
            `[${report.id}] ${report.holdsContent ? "HOLD " : ""}${report.reason} (by ${report.reporter?.username || "?"}) — ${report.post ? `post: ${report.post.title}` : `reply by ${report.reply?.authorHandle || "?"}`}`,
        );

        const output = [...list(`REPORTS (${reports.length} total)`, items, 60), `Read one in full: forum reports ${forumId} <reportId>`];

        return {
          success: true,
          output: render(output).split("\n"),
          timestamp: new Date(),
        };
      }

      // forum resolve <forumId> <reportId> dismiss|action - resolve a report
      if (subCommand === "resolve") {
        const forumId = command.args[1];
        const reportId = command.args[2];
        const action = command.args[3]?.toLowerCase();

        if (
          !forumId ||
          !reportId ||
          (action !== "dismiss" && action !== "action")
        ) {
          return errorResult("Usage: forum resolve <forum> <reportId> dismiss|action");
        }

        const { released } = await forumService.resolveReport(
          userId,
          forumId,
          reportId,
          action as "dismiss" | "action",
        );

        return {
          success: true,
          output: released ? `✓ Report dismissed — held content released` : `✓ Report resolved`,
          timestamp: new Date(),
        };
      }

      // forum pin <forumId> <postId> - toggle pin on a post
      if (subCommand === "pin") {
        const forumId = command.args[1];
        const postId = command.args[2];

        if (!forumId || !postId) {
          return errorResult("Usage: forum pin <forum> <postId>");
        }

        const post = await forumService.moderation.pinPost(userId, forumId, postId);

        return {
          success: true,
          output: `✓ Post ${post.isPinned ? "pinned" : "unpinned"}`,
          timestamp: new Date(),
        };
      }

      // forum lock <forumId> <postId> - toggle lock on a thread
      if (subCommand === "lock") {
        const forumId = command.args[1];
        const postId = command.args[2];

        if (!forumId || !postId) {
          return errorResult("Usage: forum lock <forum> <postId>");
        }

        const post = await forumService.moderation.lockPost(userId, forumId, postId);

        return {
          success: true,
          output: `✓ Thread ${(post as any).isLocked ? "locked" : "unlocked"}`,
          timestamp: new Date(),
        };
      }

      // forum ban <forumId> <handle> - ban a member
      if (subCommand === "ban") {
        const forumId = command.args[1];
        const handle = command.args[2];

        if (!forumId || !handle) {
          return errorResult("Usage: forum ban <forum> <handle>");
        }

        await forumService.moderation.banMember(userId, forumId, handle);

        return {
          success: true,
          output: `✓ Member '${handle}' banned`,
          timestamp: new Date(),
        };
      }

      // forum unban <forumId> <handle> - unban a member
      if (subCommand === "unban") {
        const forumId = command.args[1];
        const handle = command.args[2];

        if (!forumId || !handle) {
          return errorResult("Usage: forum unban <forum> <handle>");
        }

        await forumService.moderation.unbanMember(userId, forumId, handle);

        return {
          success: true,
          output: `✓ Member '${handle}' unbanned`,
          timestamp: new Date(),
        };
      }

      // forum delete <forumId> <postId> - delete a post
      if (subCommand === "delete") {
        const forumId = command.args[1];
        const postId = command.args[2];

        if (!forumId || !postId) {
          return errorResult("Usage: forum delete <forum> <postId>");
        }

        await forumService.moderation.deletePost(userId, forumId, postId);

        return {
          success: true,
          output: `✓ Post deleted`,
          timestamp: new Date(),
        };
      }

      // forum edit <forumId> <postId> <content...> - edit a post
      if (subCommand === "edit") {
        const forumId = command.args[1];
        const postId = command.args[2];
        const newContent = command.args.slice(3).join(" ");

        if (!forumId || !postId || !newContent) {
          return errorResult("Usage: forum edit <forum> <postId> <content>");
        }

        await forumService.moderation.editPost(
          userId,
          forumId,
          postId,
          newContent,
        );

        return {
          success: true,
          output: `✓ Post updated`,
          timestamp: new Date(),
        };
      }

      // forum members <forumId> - list forum members
      if (subCommand === "members") {
        const forumId = command.args[1];

        if (!forumId) {
          return errorResult("Usage: forum members <forum>");
        }

        const result = await forumService.getForumMembers(userId, forumId);

        if (result.members.length === 0) {
          return successResult("No members found.");
        }

        const rows: Array<{ label: string; value: string }> =
          result.members.map((member: any) => ({
            label: `  ${member.handle} `,
            value: `Role: ${member.role || "member"} | Joined: ${new Date(member.joinedAt).toLocaleDateString()}`,
          }));

        const output = infoBox(
          `FORUM MEMBERS (${result.total} total)`,
          rows,
          54,
        );

        return {
          success: true,
          output: render(output).split("\n"),
          timestamp: new Date(),
        };
      }

      // forum profile <forumId> [handle] - view member profile
      if (subCommand === "profile") {
        const forumId = command.args[1];
        const handle = command.args[2];

        if (!forumId) {
          return errorResult("Usage: forum profile <forum> [handle]");
        }

        const member = await forumService.getMemberProfile(userId, 
          forumId,
          handle ?? forumId,
        );

        const rows: Array<{ label: string; value: string }> = [
          { label: "Handle:      ", value: member.handle },
          {
            label: "Role:        ",
            value: member.isAdmin ? "admin" : "member",
          },
          {
            label: "Joined:      ",
            value: new Date(member.joinedAt).toLocaleDateString(),
          },
          { label: "Posts:       ", value: `${member.postCount || 0}` },
          { label: "Reputation:  ", value: `${member.reputation || 0}` },
        ];

        const output = infoBox(`MEMBER PROFILE`, rows, 44);

        return {
          success: true,
          output: render(output).split("\n"),
          timestamp: new Date(),
        };
      }

      // Unknown subcommand
      const entries: HelpEntry[] = [
        { command: "forum", description: "List discovered forums" },
        { command: "forum scan [--proxy]", description: "Scan for forums" },
        { command: "forum access <forum> [page]", description: "Open a forum by name or id" },
        {
          command: "forum register <forum> <handle>",
          description: "Register on a forum",
        },
        {
          command: "forum post <forum> <title> <content>",
          description: "Create a post (--tags tag1,tag2)",
        },
        { command: "forum read <forum> <postId> [page]", description: "Read a post and its replies" },
        { command: "forum search <forum> <query>", description: "Search posts" },
        {
          command: "forum reply <forum> <postId> <content>",
          description: "Reply to a post",
        },
        {
          command: "forum vote <forum> <postId> up|down",
          description: "Vote on a post",
        },
        {
          command: "forum vote <forum> <postId> <replyId> up|down",
          description: "Vote on a reply",
        },
        { command: "forum tag <forum> <tag>", description: "Browse posts by tag" },
        {
          command: "forum report <forum> <postId> <reason>",
          description: "Report a post",
        },
        {
          command: "forum reports [id]",
          description: "View reports (no id = all forums, system admin only)",
        },
        {
          command: "forum reports <forum> <reportId>",
          description: "Read one report in full, content included",
        },
        {
          command: "forum resolve <forum> <reportId> dismiss|action",
          description: "Resolve a report",
        },
        {
          command: "forum pin <forum> <postId>",
          description: "Toggle pin on a post",
        },
        {
          command: "forum lock <forum> <postId>",
          description: "Toggle lock on a thread",
        },
        { command: "forum ban <forum> <handle>", description: "Ban a member" },
        { command: "forum unban <id> <handle>", description: "Unban a member" },
        { command: "forum delete <id> <postId>", description: "Delete a post" },
        {
          command: "forum edit <id> <postId> <content>",
          description: "Edit a post",
        },
        { command: "forum members <id>", description: "List forum members" },
        {
          command: "forum profile <id> [handle]",
          description: "View member profile",
        },
      ];

      return errorResult(render(helpPanel("FORUM COMMANDS", entries)));
    } catch (error) {
      return errorResult(`Forum error: ${(error as Error).message}`);
    }
  }

  private async handleProxy(
    command: Command,
    context: CommandContext,
  ): Promise<CommandResult> {
    const { userId } = context;
    const subCommand = command.args[0]?.toLowerCase();

    const forumService = forumsSvc();

    try {
      // proxy list - show available proxy servers
      if (subCommand === "list" || !subCommand) {
        const proxies = await forumService.access.listProxyServers(userId);

        const speedMap: Record<string, string> = {
          slow: "Slow",
          medium: "Medium",
          fast: "Fast",
        };

        const sections = proxies.map((proxy: any) => {
          const status = proxy.status === "active" ? "ONLINE" : "OFFLINE";
          const speed = speedMap[proxy.speed] || "Unknown";
          return {
            heading: `[${proxy.id}] ${proxy.name}`,
            rows: [
              { label: "Location:   ", value: proxy.location },
              { label: "Status:     ", value: status },
              {
                label: "Anonymity:  ",
                value: `${"█".repeat(proxy.anonymityLevel)}${"░".repeat(5 - proxy.anonymityLevel)} (${proxy.anonymityLevel}/5)`,
              },
              { label: "Speed:      ", value: speed },
            ],
          };
        });

        const output = multiPanel("AVAILABLE PROXY SERVERS", sections, 46);
        output.push(" Use 'proxy connect <id>' to establish connection");

        return {
          success: true,
          output: render(output).split("\n"),
          timestamp: new Date(),
        };
      }

      // proxy connect <id> - connect to a proxy
      if (subCommand === "connect") {
        const proxyId = command.args[1];

        if (!proxyId) {
          return errorResult("Usage: proxy connect <proxy_id>");
        }

        const connection = await forumService.access.connectToProxy(userId, proxyId);

        const lines = infoBox(
          "PROXY CONNECTED",
          [
            { label: "Status:    ", value: "✓ Connected" },
            { label: "Server:    ", value: connection.proxyServer },
            { label: "Location:  ", value: connection.location },
            {
              label: "Expires:   ",
              value: new Date(connection.expiresAt).toLocaleString(),
            },
            { label: "", value: "" },
            { label: "", value: "You can now access proxy-required forums." },
          ],
          46,
        );

        return {
          success: true,
          output: render(lines).split("\n"),
          timestamp: new Date(),
        };
      }

      // proxy disconnect - disconnect from proxy
      if (subCommand === "disconnect") {
        await forumService.access.disconnectProxy(userId);

        return successResult("✓ Disconnected from proxy server");
      }

      // proxy status - check current connection
      if (subCommand === "status") {
        const status = await forumService.access.getProxyStatus(userId);

        if (!status.connected) {
          const lines = statusCard(
            "PROXY STATUS",
            [
              { label: "Connected:  ", value: "✗ No" },
              { label: "", value: "" },
              { label: "", value: "Use 'proxy list' to see available servers" },
            ],
            44,
          );

          return {
            success: true,
            output: render(lines).split("\n"),
            timestamp: new Date(),
          };
        }

        const lines = statusCard(
          "PROXY STATUS",
          [
            { label: "Connected:  ", value: "✓ Yes" },
            { label: "Server:     ", value: `${status.proxyServer || "N/A"}` },
            { label: "Location:   ", value: `${status.location || "N/A"}` },
            {
              label: "Expires:    ",
              value: status.expiresAt
                ? new Date(status.expiresAt).toLocaleString()
                : "N/A",
            },
          ],
          44,
        );

        return {
          success: true,
          output: render(lines).split("\n"),
          timestamp: new Date(),
        };
      }

      // Unknown subcommand
      const entries: HelpEntry[] = [
        { command: "proxy list", description: "Show available proxy servers" },
        { command: "proxy connect <id>", description: "Connect to a proxy" },
        { command: "proxy disconnect", description: "Disconnect from proxy" },
        { command: "proxy status", description: "Check connection status" },
      ];

      return errorResult(render(helpPanel("PROXY COMMANDS", entries)));
    } catch (error) {
      return errorResult(`Proxy error: ${(error as Error).message}`);
    }
  }

  private async handleChatCommand(
    command: Command,
    context: CommandContext,
  ): Promise<CommandResult> {
    const { userId } = context;
    const subCommand = command.args[0]?.toLowerCase();

    if (subCommand === "history") {
      const contactId = command.args[1];
      if (!contactId) {
        return errorResult("Usage: chat history <contactId>");
      }

      try {
        const chatService = chat();
        const historyResult = await chatService.getChatHistory(
          userId,
          contactId,
        );

        if (!historyResult.success) {
          return errorResult(historyResult.message || "Failed to load chat history");
        }

        // Mark conversation as read
        await chatService.markConversationRead(userId, contactId);

        return {
          success: true,
          output: [
            `Retrieved ${historyResult.data?.messages?.length || 0} messages with contact`,
          ],
          data: { messages: historyResult.data?.messages || [] },
          timestamp: new Date(),
        };
      } catch (error) {
        return errorResult("Failed to load chat history", (error as Error).message);
      }
    }

    if (!subCommand) {
      try {
        const chatService = chat();
        const contactsResult = await chatService.getChatContacts(userId);

        if (!contactsResult.success) {
          return errorResult(contactsResult.message || "Failed to load contacts");
        }

        return {
          success: true,
          output: ["Chat contacts loaded."],
          data: { contacts: contactsResult.data?.contacts || [] },
          timestamp: new Date(),
        };
      } catch (error) {
        return errorResult("Failed to load chat contacts", (error as Error).message);
      }
    }

    return errorResult("Unknown chat command");
  }
}
