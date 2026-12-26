import { Command, CommandResult } from "../../../../shared/types";
import { CommandModule, CommandContext } from "./interface";
import { successResult, errorResult, lockedPathRefusal, minigameRefusal, spawnBackgroundProcess } from "./helpers";
import logger from "../../logger";
import type { FactionService } from "../factionService";
import {
  boxTop,
  boxBottom,
  boxDivider,
  boxRow,
  boxCenter,
  sBoxTop,
  sBoxBottom,
  sBoxRow,
  panel,
  multiPanel,
  pad,
  padRight,
  progressBar,
  formatDuration,
  render,
} from "./asciiBox";
import { getInlineGlyph } from "../../utils/asciiAvatars";
import type { PlayerDetails } from "../playerPresenceService";
import { generateMemoryTraceChallenge, validateAnswer } from "../hackMinigameGenerator";
import type { MinigameChallenge } from "../../../../shared/types";
import { publicChallenge } from "../../utils/publicChallenge";
import type { CreditIntel } from "../../utils/whoisIntel";
import { achievements, aliases, bounties as bountiesSvc, factionKnowledge, factions as factionsSvc, fragments, leaderboard, missionIntegration as missionIntegrationSvc, missions as missionsSvc, presence, servers, topology, users } from "./deps";
import { SKILL_LABEL, skillAwardLine, trainForDifficulty } from "../../utils/skillAward";
import type { SkillName } from "../../repositories/playerProgressRepository";

/** What a player may type for each skill in `skills allocate`. */
const ALLOCATE_SKILL: Readonly<Record<string, SkillName>> = {
  hacking: "hacking",
  networking: "networking",
  cryptography: "cryptography",
  crypto: "cryptography",
  stealth: "stealth",
  socialeng: "socialEng",
  social: "socialEng",
  forensics: "forensics",
};

/**
 * MD6: a `whois.crack` in progress — the wallet of ONE target, per viewer.
 * In memory, like the sweep/breach sessions: a restart only costs the
 * attempt, and nothing is granted until `whois.extract` succeeds.
 */
interface WalletCrackSession {
  targetId: string;
  targetName: string;
  challenge: MinigameChallenge;
  expiresAt: number;
  attemptsLeft: number;
}
const activeWalletCracks = new Map<string, WalletCrackSession>();
// Prunes an in-memory Map only; unref'd so it never holds the process open.
setInterval(() => {
  const now = Date.now();
  for (const [viewerId, crack] of activeWalletCracks) {
    if (now > crack.expiresAt) activeWalletCracks.delete(viewerId);
  }
}, 30_000).unref?.();

/** The `Credits:` value whois shows, by band (MD6). */
export function whoisCreditsLine(credits: number, intel: Pick<CreditIntel, "band">): string {
  return intel.band === "clear" ? `${credits}` : "[ENCRYPTED]";
}

export class PlayerInfoCommandsModule implements CommandModule {
  public category = "player";
  public commands: Set<string> = new Set([
    "status",
    "skills",
    "players",
    "who",
    "whois",
    "whois.crack",
    "whois.extract",
    "share_intel",
    "bounties",
    "bounty",
    "leaderboard",
    "achievements",
    "report",
  ]);

  public async execute(
    command: Command,
    context: CommandContext,
  ): Promise<CommandResult> {
    try {
      switch (command.command) {
        case "status":
          return await this.handleStatus(command, context);
        case "skills":
          return await this.handleSkills(command, context);
        case "players":
          return await this.handlePlayers(command, context);
        case "who":
          return await this.handleWho(command, context);
        case "whois":
          return await this.handleWhois(command, context);
        case "whois.crack":
          return await this.handleWhoisCrack(command, context);
        case "whois.extract":
          return await this.handleWhoisExtract(command, context);
        case "share_intel":
          return await this.handleShareIntel(command, context);
        case "bounties":
          return await this.handleBounties(command, context);
        case "bounty":
          return await this.handleBounty(command, context);
        case "leaderboard":
          return await this.handleLeaderboard(command, context);
        case "achievements":
          return await this.handleAchievements(command, context);
        case "report":
          return await this.handleReport(command, context);
        default:
          return errorResult(`Player info command not implemented: ${command.command}`);
      }
    } catch (error) {
      return errorResult("Player info command failed", error instanceof Error ? error.message : "Unknown error");
    }
  }

  public getCommandInfo(): import("./interface").CommandInfo[] {
    return [
      {
        command: "status",
        category: "player",
        description: "Display player status and progress",
        usage: "status",
        examples: ["status"],
      },
      {
        command: "skills",
        category: "player",
        description: "Show your skills and free points; spend free points with 'skills allocate'",
        usage: "skills [allocate <skill> <points>]",
        examples: ["skills", "skills allocate hacking 2"],
      },
      {
        command: "players",
        category: "player",
        description: "List all online players",
        usage: "players",
        examples: ["players"],
      },
      {
        command: "who",
        category: "player",
        description: "Show players on current server",
        usage: "who",
        examples: ["who"],
      },
      {
        command: "whois",
        category: "player",
        description: "Get detailed player information",
        usage: "whois <username>",
        examples: ["whois h4x0r", "whois admin"],
      },
      {
        command: "whois.crack",
        category: "player",
        description: "Try to decrypt a player's wallet when whois shows [ENCRYPTED] (memory trace)",
        usage: "whois.crack <username>",
        examples: ["whois.crack h4x0r"],
      },
      {
        command: "whois.extract",
        category: "player",
        description: "Submit the address and token found in a wallet memory dump",
        usage: "whois.extract <address> <hex_token>",
        examples: ["whois.extract 0x7F0120 BEEFCAFE"],
      },
      {
        command: "share_intel",
        category: "player",
        description:
          "Share discovered intel with your faction (requires Operative+ rank)",
        usage: "share_intel <server|file|player> <id>",
        examples: [
          "share_intel server srv_abc123",
          "share_intel file file_xyz789",
          "share_intel player user_456",
        ],
      },
      {
        command: "bounties",
        category: "player",
        description: "View active bounties posted by factions",
        usage: "bounties",
        examples: ["bounties"],
      },
      {
        command: "bounty",
        category: "player",
        description: "Claim or complete a bounty",
        usage: "bounty <claim|complete> <bounty_id>",
        examples: ["bounty claim abc123", "bounty complete abc123"],
      },
      {
        command: "leaderboard",
        category: "player",
        description: "View top players by category",
        usage:
          "leaderboard [level|credits|hacking|networking|cryptography|stealth|reputation|achievements|missions]",
        examples: [
          "leaderboard",
          "leaderboard hacking",
          "leaderboard reputation",
        ],
      },
      {
        command: "achievements",
        category: "player",
        description: "View your achievements and progress",
        usage: "achievements",
        examples: ["achievements"],
      },
      {
        command: "report",
        category: "player",
        description: "Submit intel to a faction (server, file, or mission findings)",
        usage: "report [server|file <name>|mission] [to <faction>]",
        examples: [
          "report",
          "report server",
          "report server to The Garrison",
          "report file secrets.txt",
          "report file config.dat to dotHackers",
          "report mission",
        ],
      },
    ];
  }

  private async handleStatus(
    _command: Command,
    context: CommandContext,
  ): Promise<CommandResult> {
    const [userRow, progressRow] = await Promise.all([
      users().findById(context.userId),
      context.playerProgress.get(context.userId),
    ]);

    if (!userRow || !progressRow) {
      return errorResult("User data not found");
    }
    const user = { ...userRow, progress: progressRow };

    // Build dynamic faction standings
    const standings = await factionsSvc().getAllStandings(
      context.userId,
    );
    const membership = await factionsSvc().getUserFaction(
      context.userId,
    );

    const factionId = membership?.faction?.id ?? undefined;
    const playerGlyph = getInlineGlyph("player", factionId);

    const factionRows =
      standings.length > 0
        ? standings.map((s) => ({
            label: pad(s.factionName + ":", 20),
            value: `${s.reputation}${s.isAllied ? " (Allied)" : s.isHostile ? " (Hostile)" : ""}`,
          }))
        : [{ label: "", value: "No faction standings yet." }];

    // Query story/fragment progress — HIDDEN until player reaches discoveryLevel >= 3
    // Players must discover the existence of fragments through gameplay, not the status screen
    const discoveryLevel = await fragments().getDiscoveryLevel(context.userId);

    let storyRows: { label: string; value: string }[];
    if (discoveryLevel >= 3) {
      // Player has discovered AIDA fragments — show full progress
      const fragSvc = fragments();
      const fragmentProgress = fragSvc
        ? await fragSvc.getPlayerFragments(context.userId)
        : null;

      if (fragmentProgress) {
        const swordHeld = fragmentProgress.sword.fragments.filter(
          (f: any) => f.isHeldByPlayer,
        ).length;
        const keyHeld = fragmentProgress.key.fragments.filter(
          (f: any) => f.isHeldByPlayer,
        ).length;
        const collarHeld = fragmentProgress.collar.fragments.filter(
          (f: any) => f.isHeldByPlayer,
        ).length;
        storyRows = [
          { label: pad("Discovery:", 20), value: `Level ${discoveryLevel}` },
          { label: pad("Fragments Held:", 20), value: `${fragmentProgress.totalHeld}/9` },
          { label: pad("  Sword:", 20), value: `${swordHeld}/3` },
          { label: pad("  Key:", 20), value: `${keyHeld}/3` },
          { label: pad("  Collar:", 20), value: `${collarHeld}/3` },
          {
            label: pad("Endgame:", 20),
            value: fragmentProgress.gameCompleted
              ? `COMPLETED (${fragmentProgress.endgameChoice})`
              : fragmentProgress.endgameUnlocked
                ? "UNLOCKED"
                : "LOCKED",
          },
        ];
      } else {
        storyRows = [{ label: pad("Discovery:", 20), value: `Level ${discoveryLevel}` }];
      }
    } else if (discoveryLevel >= 1) {
      // Player has some awareness — show vague hints only
      storyRows = [
        { label: pad("Discovery:", 20), value: `Level ${discoveryLevel}` },
        { label: "", value: "Whispers of something ancient echo in the net..." },
      ];
    } else {
      // No discovery yet — generic message
      storyRows = [
        { label: "", value: "Explore the network. The truth is out there." },
      ];
    }

    const output = render(
      multiPanel(
        `${playerGlyph} PLAYER STATUS`,
        [
          {
            rows: [
              { label: pad("Username:", 20), value: user.username },
              { label: pad("Home IP:", 20), value: user.homeIp },
              { label: pad("Level:", 20), value: `${user.progress.level}` },
              {
                label: pad("Experience:", 20),
                value: `${user.progress.experience}`,
              },
              {
                label: pad("Credits:", 20),
                value: `$${user.progress.credits}`,
              },
              {
                label: pad("Faction:", 20),
                value: membership
                  ? `${membership.faction.name} [${membership.rank.toUpperCase()}]`
                  : "None",
              },
            ],
          },
          {
            heading: "FACTION STANDINGS",
            rows: factionRows,
          },
          {
            heading: "STORY PROGRESS",
            rows: storyRows,
          },
        ],
        44,
      ),
    );

    return {
      success: true,
      output,
      // The prompt reads the username; this sent the whole user record and
      // the progress row, which nothing read.
      data: { user: { username: user.username } },
      timestamp: new Date(),
    };
  }

  private async handleSkills(
    command: Command,
    context: CommandContext,
  ): Promise<CommandResult> {
    if ((command.args?.[0] ?? "").toLowerCase() === "allocate") {
      return this.handleSkillsAllocate(command.args.slice(1), context);
    }
    const progress = await context.playerProgress.get(context.userId);

    if (!progress) {
      return errorResult("Player progress not found");
    }

    const output = render(
      panel(
        "PLAYER SKILLS",
        [
          {
            label: pad("Hacking:", 20),
            value: `${progressBar(progress.hacking / 100)} ${padRight(String(progress.hacking), 3)}/100`,
          },
          {
            label: pad("Networking:", 20),
            value: `${progressBar(progress.networking / 100)} ${padRight(String(progress.networking), 3)}/100`,
          },
          {
            label: pad("Cryptography:", 20),
            value: `${progressBar(progress.cryptography / 100)} ${padRight(String(progress.cryptography), 3)}/100`,
          },
          {
            label: pad("Stealth:", 20),
            value: `${progressBar(progress.stealth / 100)} ${padRight(String(progress.stealth), 3)}/100`,
          },
          {
            label: pad("Social Eng:", 20),
            value: `${progressBar(progress.socialEng / 100)} ${padRight(String(progress.socialEng), 3)}/100`,
          },
          {
            label: pad("Forensics:", 20),
            value: `${progressBar(progress.forensics / 100)} ${padRight(String(progress.forensics), 3)}/100`,
          },
          {
            label: pad("Free points:", 20),
            value: String(progress.skillPoints),
          },
        ],
        44,
      ),
    ) + (progress.skillPoints > 0 ? "\nSpend free points: skills allocate <skill> <points>" : "");

    return {
      success: true,
      output,
      timestamp: new Date(),
    };
  }

  /**
   * MD8: spend free skill points. All or nothing — the repository checks the
   * pool and the skill's headroom inside one UPDATE.
   */
  private async handleSkillsAllocate(args: string[], context: CommandContext): Promise<CommandResult> {
    const usage = "Usage: skills allocate <skill> <points>\n" +
      "Skills: hacking, networking, cryptography, stealth, socialeng, forensics";
    // Own keys only: `constructor` read Object's member and passed `!skill`,
    // reaching the repository as an unknown skill — an internal error.
    const key = (args[0] ?? "").toLowerCase();
    const skill = Object.hasOwn(ALLOCATE_SKILL, key) ? ALLOCATE_SKILL[key] : undefined;
    const raw = args[1] ?? "";
    const amount = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!skill || !Number.isInteger(amount) || amount <= 0) return errorResult(usage);

    const result = await context.playerProgress.allocateSkillPoints(context.userId, skill, amount);
    if (result.ok) {
      return successResult(
        `${SKILL_LABEL[skill]} ${result.value - amount} → ${result.value}. ` +
        `${result.pool} free point${result.pool === 1 ? "" : "s"} left.`,
      );
    }
    if (result.pool < amount) {
      return errorResult(`You have ${result.pool} free point${result.pool === 1 ? "" : "s"}; ${amount} requested.`);
    }
    return errorResult(`${SKILL_LABEL[skill]} is ${result.value}/100 — room for ${Math.max(0, 100 - result.value)} more.`);
  }

  private async handlePlayers(
    _command: Command,
    context: CommandContext,
  ): Promise<CommandResult> {
    const presenceService = presence();

    const players = presenceService.getOnlinePlayers();

    if (players.length === 0) {
      return {
        success: true,
        output: render(
          panel(
            "PLAYERS ONLINE (0)",
            [{ label: "", value: "No players currently online." }],
            48,
          ),
        ),
        timestamp: new Date(),
      };
    }

    const rows = players.map((p: any) => {
      const glyph = getInlineGlyph("player");
      const name = (p.username || "Unknown").padEnd(18);
      const level = `Lv.${String(p.level || "??").padEnd(4)}`;
      return { label: `${glyph} ${name}`, value: `${level}  ON` };
    });

    const output = render(
      panel(`PLAYERS ONLINE (${players.length})`, rows, context.terminalWidth),
    );

    return {
      success: true,
      output,
      timestamp: new Date(),
    };
  }

  private async handleWho(
    _command: Command,
    context: CommandContext,
  ): Promise<CommandResult> {
    // Get current server connection
    // The game session is where "current server" lives. This read the newest
    // connection row with `disconnectedAt: null` — a second source of truth
    // that a session ending without a clean disconnect leaves stale.
    const currentServerId = context.gameStateManager.getSession(context.userId)?.currentServerId;
    const current = currentServerId ? await servers().findBasicById(currentServerId) : null;
    const connection = current ? { serverId: current.id, server: current } : null;

    if (!connection) {
      return errorResult("You are not connected to any server.");
    }

    const presenceService = presence();
    const output = presenceService.formatServerOccupancy(connection.serverId);

    return {
      success: true,
      output,
      timestamp: new Date(),
    };
  }

  /**
   * The `whois` profile panel. A9: written out twice, verbatim — once for the
   * background-process path and once for the instant fallback — so the two
   * could drift with nothing to notice (AUDIT_2026-08-30, ~115 lines each).
   * Pure: details in, rendered panel out.
   */
  private formatWhois(details: PlayerDetails, intel: CreditIntel): string {
    const playerGlyph = getInlineGlyph("player");

    // Format output
    const successRate =
      details.totalHacks > 0
        ? Math.round((details.successfulHacks / details.totalHacks) * 100)
        : 0;

    const sections: Array<{
      heading?: string;
      rows: Array<{ label: string; value: string }>;
    }> = [
      {
        rows: [
          { label: pad("Level:", 20), value: `${details.level}` },
          { label: pad("Reputation:", 20), value: `${details.reputation}` },
          { label: pad("Credits:", 20), value: whoisCreditsLine(details.credits, intel) },
          {
            label: pad("Member Since:", 20),
            value: details.joinedAt.toLocaleDateString(),
          },
          {
            label: pad("Location:", 20),
            value: details.currentServerName || "Not connected",
          },
        ],
      },
      {
        heading: "SKILLS",
        rows: [
          { label: pad("Hacking:", 20), value: `${details.skills.hacking}` },
          { label: pad("Stealth:", 20), value: `${details.skills.stealth}` },
          {
            label: pad("Networking:", 20),
            value: `${details.skills.networking}`,
          },
          {
            label: pad("Cryptography:", 20),
            value: `${details.skills.cryptography}`,
          },
          {
            label: pad("Social Eng:", 20),
            value: `${details.skills.socialEng}`,
          },
          {
            label: pad("Forensics:", 20),
            value: `${details.skills.forensics}`,
          },
        ],
      },
      {
        heading: "STATS",
        rows: [
          { label: pad("Total Hacks:", 20), value: `${details.totalHacks}` },
          {
            label: pad("Successful:", 20),
            value: `${details.successfulHacks}`,
          },
          { label: pad("Success Rate:", 20), value: `${successRate}%` },
        ],
      },
    ];

    // MD6: why the balance is hidden, and the way in.
    if (intel.band === "crackable") {
      sections.push({
        heading: "WALLET",
        rows: [
          { label: "", value: "Encrypted, but within reach." },
          { label: "", value: `Try: whois.crack ${details.username}` },
        ],
      });
    } else if (intel.band === "sealed") {
      sections.push({
        heading: "WALLET",
        rows: [
          { label: "", value: "Encryption beyond your social eng." },
          { label: "", value: "Evidence of their hacking helps." },
        ],
      });
    }

    if (details.achievements.length > 0) {
      sections.push({
        heading: "ACHIEVEMENTS",
        rows: details.achievements.map((ach: string) => ({
          label: "",
          value: `• ${ach}`,
        })),
      });
    }

    return render(
      multiPanel(
        `${playerGlyph} PLAYER INFO: ${details.username}`,
        sections,
        44,
      ),
    );
  }

  private async handleWhois(
    command: Command,
    context: CommandContext,
  ): Promise<CommandResult> {
    const targetUsername = command.args?.[0];

    if (!targetUsername) {
      return errorResult("Usage: whois <username>");
    }

    const presenceService = presence();

    // Find player by username (cheap lookup — keep before spawn)
    const player = presenceService.findPlayerByUsername(targetUsername);

    if (!player) {
      return errorResult(`Player '${targetUsername}' not found or is offline.`);
    }

    // ── Resource check: spawn whois as a background process ──
    const spawn = await spawnBackgroundProcess({
      context,
      processType: "whois",
      skillKey: "networking",
      label: `whois ${targetUsername}`,
      onComplete: async () => {
        try {
          // Get detailed info, and whether this viewer may read the wallet (MD6)
          const [details, intel] = await Promise.all([
            presenceService.getPlayerDetails(player.userId),
            presenceService.getCreditIntel(context.userId, player.userId),
          ]);

          if (!details) {
            if (context.io) {
              context.io.to(`player:${context.userId}`).emit("command:result", {
                success: false,
                output: "Failed to retrieve player information.",
                terminalId: command.terminalId,
                timestamp: new Date(),
              });
            }
            return;
          }

          const resultOutput = this.formatWhois(details, intel);

          if (context.io) {
            context.io.to(`player:${context.userId}`).emit("command:result", {
              success: true,
              output: resultOutput,
              terminalId: command.terminalId,
              timestamp: new Date(),
            });
          }
        } catch (err) {
          logger.error({ err }, "Whois background process error");
          if (context.io) {
            context.io.to(`player:${context.userId}`).emit("command:result", {
              success: false,
              output: "Query failed",
              terminalId: command.terminalId,
              timestamp: new Date(),
            });
          }
        }
      },
    });

    return spawn.result;
  }

  // ==================== WALLET CRACK (MD6) ====================

  private async handleWhoisCrack(command: Command, context: CommandContext): Promise<CommandResult> {
    const inPipe = minigameRefusal(command);
    if (inPipe) return inPipe;
    const targetName = command.args?.[0];
    if (!targetName) return errorResult("Usage: whois.crack <username>");
    // A timed-out crack is dead, not running: the prune sweep only runs every
    // 30s, and refusing on a stale entry locked the player out until it did.
    const running = activeWalletCracks.get(context.userId);
    if (running && Date.now() <= running.expiresAt) {
      return errorResult("A wallet crack is already running. Submit with 'whois.extract <address> <hex_token>'.");
    }
    const player = presence().findPlayerByUsername(targetName);
    if (!player) return errorResult(`Player '${targetName}' not found or is offline.`);

    const intel = await presence().getCreditIntel(context.userId, player.userId);
    if (intel.band === "clear") {
      return successResult(`${player.username}'s wallet is open to you — run 'whois ${player.username}'.`);
    }
    if (intel.band === "sealed") {
      return errorResult(
        `${player.username}'s wallet encryption is beyond your social engineering. ` +
        "Evidence of their hacking against you would narrow the gap.",
      );
    }

    const progress = await context.playerProgress.get(context.userId);
    const raw = generateMemoryTraceChallenge(intel.minigameDifficulty, {
      hacking: progress?.hacking ?? 0,
      forensics: progress?.forensics ?? 0,
    });
    // The generator is shared with hack sessions and breach; the submit differs.
    const challenge: MinigameChallenge = {
      ...raw,
      displayText: raw.displayText.map((l) =>
        l.startsWith("Submit with:") ? "Submit with: whois.extract <address> <hex_token>" : l),
    };
    activeWalletCracks.set(context.userId, {
      targetId: player.userId,
      targetName: player.username,
      challenge,
      expiresAt: Date.now() + challenge.timeLimit * 1000 + 5000, // +5s grace
      attemptsLeft: challenge.maxAttempts,
    });
    return {
      success: true,
      output: challenge.displayText.join("\n"),
      data: {
        fileAccessSessionId: `whois_${Date.now().toString(36)}`,
        fileAccessType: "whois",
        challenge: publicChallenge(challenge),
        targetFile: `${player.username}:wallet`,
      },
      timestamp: new Date(),
    };
  }

  private async handleWhoisExtract(command: Command, context: CommandContext): Promise<CommandResult> {
    const crack = activeWalletCracks.get(context.userId);
    if (!crack) return errorResult("No wallet crack in progress. Run 'whois.crack <username>' first.");
    const resolved = (output: string, success: boolean): CommandResult =>
      ({ success, output, data: { fileAccessResolved: true }, timestamp: new Date() });

    if (Date.now() > crack.expiresAt) {
      activeWalletCracks.delete(context.userId);
      return resolved("The dump went stale. Run 'whois.crack' again.", false);
    }
    const answer = command.args.join(" ").trim();
    if (!answer) return errorResult("Usage: whois.extract <address> <hex_token>");

    const { correct, feedback } = validateAnswer(crack.challenge, answer);
    if (correct) {
      activeWalletCracks.delete(context.userId);
      const details = await presence().getPlayerDetails(crack.targetId);
      if (!details) return resolved(`${feedback}\nThe wallet vanished before you could read it.`, false);
      // MD8: relative to social engineering (was a flat 3 + difficulty).
      let gained = 0;
      try {
        gained = await trainForDifficulty(context.playerProgress, context.userId, "socialEng", crack.challenge.difficulty);
      } catch (err) { logger.warn({ err }, "playerInfoCommands.handleWhoisExtract: non-critical step failed"); }
      return resolved(`${feedback}\nWallet decrypted: ${crack.targetName} holds ${details.credits} credits.\n${skillAwardLine("socialEng", gained)}`, true);
    }

    crack.attemptsLeft--;
    if (crack.attemptsLeft <= 0) {
      activeWalletCracks.delete(context.userId);
      return resolved(`${feedback}\nAll attempts exhausted. The wallet stays sealed.`, false);
    }
    return errorResult(`${feedback} ${crack.attemptsLeft} attempt(s) remaining.`);
  }

  // ==================== SHARE INTEL ====================

  private async handleShareIntel(
    command: Command,
    context: CommandContext,
  ): Promise<CommandResult> {
    const fkService = factionKnowledge();

    const assetType = command.args?.[0] as "server" | "file" | "player";
    const assetId = command.args?.[1];

    if (!assetType || !assetId) {
      const W = context.terminalWidth;
      const lines: string[] = [];
      lines.push(boxTop(W));
      lines.push(boxCenter("SHARE INTEL", W));
      lines.push(boxDivider(W));
      lines.push(boxRow("Usage: share_intel <type> <id>", W));
      lines.push(boxRow("", W));
      lines.push(boxRow("Types:", W));
      lines.push(boxRow("  server  - Share a discovered server", W));
      lines.push(boxRow("  file    - Share a discovered file", W));
      lines.push(boxRow("  player  - Share info about a player", W));
      lines.push(boxRow("", W));
      lines.push(boxRow("Example: share_intel server srv_abc123", W));
      lines.push(boxBottom(W));
      return successResult(render(lines));
    }

    if (!["server", "file", "player"].includes(assetType)) {
      return errorResult(`Invalid intel type: ${assetType}. Use: server, file, or player`);
    }

    // Check faction membership
    const factionId = await fkService.getPlayerFactionId(context.userId);
    if (!factionId) {
      return errorResult("You must be in a faction to share intel.");
    }

    // Check faction rank — must be at least operative
    const membership = await factionsSvc().getUserFaction(context.userId);
    const member = membership?.factionId === factionId ? membership : null;
    const allowedRanks = ["operative", "elite", "council_member"];
    if (!member || !allowedRanks.includes(member.rank)) {
      const currentRank = member?.rank?.toUpperCase() ?? "UNKNOWN";
      return errorResult(`Insufficient faction rank. You must be at least OPERATIVE rank to share intel. Current rank: ${currentRank}`);
    }

    // Verify the asset exists
    let assetMeta: Record<string, unknown> = {};
    if (assetType === "server") {
      const server = await servers().findById(assetId);
      // A4: the file branch already reported only what you can read (S10);
      // this one wrote ANY server's name, IP, security level and owner into
      // faction knowledge — including servers the player had never found.
      // Report only servers you know, by the rule `tap` uses.
      if (server && !(await topology().playerKnowsServer(context.userId, server.id, server.ownerId))) {
        return errorResult(`Server not found: ${assetId}`);
      }
      if (!server) {
        return errorResult(`Server not found: ${assetId}`);
      }
      assetMeta = {
        name: server.name,
        ip: server.ipAddress,
        serverType: server.type,
        securityLevel: server.securityLevel,
        ownerId: server.ownerId,
      };
    } else if (assetType === "file") {
      const file = await context.fileService.findNodeById(assetId);
      if (!file) {
        return errorResult(`File not found: ${assetId}`);
      }
      // S10: the id above comes straight from the player. Without this check
      // anyone could report ANY file in the game — including on servers they
      // have never reached — and its name, server, hidden and encrypted flags
      // were written into faction knowledge. Report what you can actually read.
      const currentServer = context.gameStateManager.getPlayerSession(
        context.userId,
      )?.currentServerId;
      if (
        !(await context.fileService.canUserReadFile(
          context.userId,
          file.id,
          currentServer,
        ))
      ) {
        return errorResult(`File not found: ${assetId}`);
      }
      assetMeta = {
        name: file.name,
        serverId: file.serverId,
        isHidden: file.isHidden,
        isEncrypted: file.isEncrypted,
      };
    } else if (assetType === "player") {
      const player = await users().findById(assetId);
      if (!player) {
        return errorResult(`Player not found: ${assetId}`);
      }
      assetMeta = { username: player.username };
    }

    await fkService.addEntry(factionId, {
      assetType,
      assetId,
      assetMeta,
      source: "player_report",
      confidence: 0.9,
      discoveredBy: context.userId,
    });

    const W = context.terminalWidth;
    const lines: string[] = [];
    lines.push(sBoxTop(W));
    lines.push(sBoxRow(" [+] Intel shared with your faction", W));
    lines.push(sBoxRow(`     Type: ${assetType}`, W));
    lines.push(sBoxRow(`     ID:   ${assetId.substring(0, 20)}...`, W));
    lines.push(sBoxRow("     Confidence: HIGH (player report)", W));
    lines.push(sBoxBottom(W));

    return successResult(render(lines));
  }

  // ==================== BOUNTIES ====================

  private async handleBounties(
    _command: Command,
    context: CommandContext,
  ): Promise<CommandResult> {
    // Show active bounties — all public, plus highlight ones from player's faction
    const bounties = await bountiesSvc().listLive(20);

    if (bounties.length === 0) {
      return successResult("No active bounties. The network is quiet... for now.");
    }

    // Get player's faction for highlighting
    const membership = await factionsSvc().getUserFaction(context.userId);

    // Get faction names
    const factionIds = [...new Set(bounties.map((b) => b.issuedByFactionId))];
    const factions = await factionsSvc().getFactionsByIds(factionIds);
    const factionMap = new Map(
      factions.map((f) => [f.id, f.shortName || f.name]),
    );

    const W = 58;
    const lines: string[] = [];
    lines.push(boxTop(W));
    lines.push(boxCenter("ACTIVE BOUNTIES", W));
    lines.push(boxDivider(W));

    // Each target as THIS player sees them — an alias, unless they revealed
    // it. Resolved live: rows written before aliases applied hold real names.
    const targets = await aliases().publicIdentities(bounties.map((b) => b.targetUserId), context.userId);
    for (const b of bounties) {
      const fName = factionMap.get(b.issuedByFactionId) || "unknown";
      const remaining = b.expiresAt.getTime() - Date.now();
      const isMine = membership?.factionId === b.issuedByFactionId;
      const tag = isMine ? " [YOUR FACTION]" : "";
      const claimed = b.claimedByUserId ? " [CLAIMED]" : "";

      lines.push(boxRow(` TARGET: ${targets.get(b.targetUserId)?.name ?? b.targetUsername}${tag}${claimed}`, W));
      lines.push(
        boxRow(`   ID: ${b.id.substring(0, 16)}  Faction: ${fName}`, W),
      );
      lines.push(
        boxRow(`   Reward: ${b.rewardCredits}c + ${b.rewardReputation} rep`, W),
      );
      lines.push(boxRow(`   Expires: ${formatDuration(remaining)}`, W));
      lines.push(boxRow(`   Reason: ${b.reason.substring(0, W - 12)}`, W));
      lines.push(boxRow("", W));
    }

    lines.push(boxDivider(W));
    lines.push(boxRow("  'bounty claim <id>' to accept a bounty", W));
    lines.push(boxRow("  Hack the target's home server to complete", W));
    lines.push(boxBottom(W));

    return successResult(render(lines));
  }

  private async handleBounty(
    command: Command,
    context: CommandContext,
  ): Promise<CommandResult> {
    const action = command.args?.[0];
    const bountyId = command.args?.[1];

    if (!action || !bountyId) {
      return errorResult("Usage: bounty <claim|complete> <bounty_id>\n'bounties' to see active bounties.");
    }

    // The listing prints a 16-char prefix; `resolve` accepts it (findUnique
    // on the full id could never match what the player was shown).
    const found = await bountiesSvc().resolve(bountyId);
    if (!found.ok) return errorResult(found.error);

    if (action === "claim") {
      const r = await bountiesSvc().claim(found.bounty.id, context.userId);
      if (!r.ok) return errorResult(r.error);
      const bounty = r.bounty;
      const targetName = (await aliases().publicIdentity(bounty.targetUserId, context.userId)).name;

      const W = context.terminalWidth;
      const lines: string[] = [];
      lines.push(boxTop(W));
      lines.push(boxCenter("BOUNTY CLAIMED", W));
      lines.push(boxDivider(W));
      lines.push(boxRow(` Target: ${targetName}`, W));
      lines.push(
        boxRow(
          ` Reward: ${bounty.rewardCredits}c + ${bounty.rewardReputation} rep`,
          W,
        ),
      );
      lines.push(boxDivider(W));
      lines.push(boxRow(" OBJECTIVE:", W));
      lines.push(boxRow(` Hack ${targetName}'s home server`, W));
      if (r.targetHomeIp) {
        lines.push(boxRow(` Home IP: ${r.targetHomeIp}`, W));
      }
      lines.push(
        boxRow(" Then run: bounty complete " + bounty.id.substring(0, 16), W),
      );
      lines.push(boxBottom(W));

      return successResult(render(lines));
    }

    if (action === "complete") {
      const r = await bountiesSvc().complete(found.bounty.id, context.userId);
      if (!r.ok) return errorResult(r.error);
      const { bounty, filesDeleted, decoysHit, keysRevoked, filesShielded } = r;
      const targetName = (await aliases().publicIdentity(bounty.targetUserId, context.userId)).name;

      const W = context.terminalWidth;
      const lines: string[] = [];
      lines.push(boxTop(W));
      lines.push(boxCenter("BOUNTY COMPLETED", W));
      lines.push(boxDivider(W));
      lines.push(boxRow(` Target: ${targetName}`, W));
      lines.push(boxDivider(W));
      if (filesDeleted > 0) {
        lines.push(boxRow(` Stolen files purged: ${filesDeleted}`, W));
      }
      if (decoysHit > 0) {
        lines.push(boxRow(` Honeypot decoys hit: ${decoysHit} (${filesShielded} file(s) survived)`, W));
      }
      if (keysRevoked > 0) {
        lines.push(boxRow(` Access keys revoked: ${keysRevoked}`, W));
      }
      lines.push(boxDivider(W));
      lines.push(boxRow(` + ${bounty.rewardCredits} credits`, W));
      lines.push(boxRow(` + ${bounty.rewardReputation} faction reputation`, W));
      // The honeypot absorbed the whole purge (Q2). This compared decoys to
      // files DELETED, both counting the same decoys — and could never be
      // true, because decoys were never among the stolen files.
      if (decoysHit > 0 && filesDeleted === 0) {
        lines.push(boxDivider(W));
        lines.push(boxRow(" Target used a honeypot. Every hit struck a decoy.", W));
        lines.push(boxRow(" No real intel was destroyed.", W));
      }
      lines.push(boxDivider(W));
      lines.push(boxRow(" Well done, hunter.", W));
      lines.push(boxBottom(W));

      return successResult(render(lines));
    }

    return errorResult("Usage: bounty <claim|complete> <bounty_id>");
  }

  // ==================== LEADERBOARD ====================

  private async handleLeaderboard(
    command: Command,
    context: CommandContext,
  ): Promise<CommandResult> {
    const service = leaderboard();

    const category = (command.args[0]?.toLowerCase() || "level") as any;
    const validCategories = [
      "level",
      "credits",
      "hacking",
      "networking",
      "cryptography",
      "stealth",
      "reputation",
      "achievements",
      "missions",
    ];
    if (!validCategories.includes(category)) {
      return successResult(`Usage: leaderboard [${validCategories.join("|")}]\n\nCategories:\n  level        - Highest level players\n  credits      - Wealthiest players\n  hacking      - Top hackers\n  networking   - Network specialists\n  cryptography - Cipher masters\n  stealth      - Ghost operatives\n  reputation   - Faction heroes\n  achievements - Most achievements\n  missions     - Most missions completed`);
    }

    const W = 60;
    const entries = await service.getLeaderboard(category, 15);
    // MD6: another player's balance is shown only where `whois` would show it
    // (getCreditIntel: your social engineering against their wallet). The
    // board printed every top balance to anyone, past a wallet they paid for.
    // The ORDER stays — "richer than" is not the number.
    const shown = new Map<string, string>();
    if (category === "credits") {
      const intel = await Promise.all(entries.map((e) => presence().getCreditIntel(context.userId, e.userId)));
      entries.forEach((e, i) => shown.set(e.userId, intel[i]!.band === "clear" ? String(e.value) : "[ENCRYPTED]"));
    }
    const lines: string[] = [];

    lines.push(boxTop(W));
    lines.push(boxRow(` LEADERBOARD: ${category.toUpperCase()}`, W));
    lines.push(boxRow("", W));

    if (entries.length === 0) {
      lines.push(boxRow("  No entries yet.", W));
    } else {
      lines.push(
        boxRow(
          ` ${"#".padEnd(4)}${"PLAYER".padEnd(22)}${"SCORE".padStart(10)}${"".padStart(10)}`,
          W,
        ),
      );
      lines.push(boxRow(` ${"─".repeat(W - 4)}`, W));

      for (const e of entries) {
        const medal =
          e.rank === 1
            ? "[1st]"
            : e.rank === 2
              ? "[2nd]"
              : e.rank === 3
                ? "[3rd]"
                : `#${e.rank}`;
        const detail = e.detail ? ` (${e.detail})` : "";
        const isMe = e.userId === context.userId;
        const marker = isMe ? " <-YOU" : "";
        lines.push(
          boxRow(
            ` ${medal.padEnd(6)}${e.username.padEnd(20)}${(shown.get(e.userId) ?? String(e.value)).padStart(10)}${detail}${marker}`,
            W,
          ),
        );
      }
    }

    // Show player's own rank if not in top
    const myRank = await service.getPlayerRank(context.userId, category);
    const inTop = entries.some((e) => e.userId === context.userId);
    if (myRank && !inTop) {
      lines.push(boxRow(` ${"─".repeat(W - 4)}`, W));
      lines.push(boxRow(` Your rank: #${myRank}`, W));
    }

    lines.push(boxBottom(W));
    return successResult(render(lines));
  }

  // ==================== ACHIEVEMENTS ====================

  private async handleAchievements(
    _command: Command,
    context: CommandContext,
  ): Promise<CommandResult> {
    const service = achievements();

    // Check for new achievements first
    const newlyAwarded = await service.checkAndAward(context.userId);

    const all = await service.getPlayerAchievements(context.userId);
    const unlocked = all.filter((a) => a.unlocked);
    const locked = all.filter((a) => !a.unlocked);

    const W = 65;
    const lines: string[] = [];

    lines.push(boxTop(W));
    lines.push(boxRow(` ACHIEVEMENTS  [${unlocked.length}/${all.length}]`, W));

    if (newlyAwarded.length > 0) {
      lines.push(boxRow("", W));
      for (const id of newlyAwarded) {
        const def = all.find((a) => a.def.id === id);
        if (def) {
          lines.push(
            boxRow(` *** NEW: ${def.def.name} — ${def.def.description} ***`, W),
          );
        }
      }
    }

    lines.push(boxRow("", W));
    lines.push(boxRow(` UNLOCKED:`, W));
    lines.push(boxRow(` ${"─".repeat(W - 4)}`, W));
    if (unlocked.length === 0) {
      lines.push(boxRow("  None yet. Keep playing!", W));
    } else {
      for (const a of unlocked) {
        lines.push(
          boxRow(` [+] ${a.def.name.padEnd(24)} ${a.def.description}`, W),
        );
      }
    }

    lines.push(boxRow("", W));
    lines.push(boxRow(` LOCKED:`, W));
    lines.push(boxRow(` ${"─".repeat(W - 4)}`, W));
    const shownLocked = locked.slice(0, 10);
    for (const a of shownLocked) {
      lines.push(
        boxRow(` [ ] ${a.def.name.padEnd(24)} ${a.def.description}`, W),
      );
    }
    if (locked.length > 10) {
      lines.push(boxRow(`     ...and ${locked.length - 10} more`, W));
    }

    lines.push(boxBottom(W));
    return successResult(render(lines));
  }

  // ==================== REPORT COMMAND ====================

  /**
   * Parse `to <faction>` from args. Returns remaining args + target faction info.
   */
  private async resolveReportTarget(
    args: string[],
    userId: string,
    factionService: FactionService,
  ): Promise<{ targetFactionId: string; targetFactionName: string; cleanArgs: string[] } | { error: string }> {
    // Check for "to <faction>" at the end of args
    const toIdx = args.findIndex((a) => a.toLowerCase() === "to");
    let cleanArgs = [...args];
    let targetFactionName: string | null = null;

    if (toIdx >= 0 && toIdx < args.length - 1) {
      targetFactionName = args.slice(toIdx + 1).join(" ");
      cleanArgs = args.slice(0, toIdx);
    }

    if (targetFactionName) {
      // Explicit target faction
      const faction = await factionService.getFactionByName(targetFactionName);
      if (!faction) {
        return { error: `Faction not found: "${targetFactionName}". Use 'faction list' to see factions.` };
      }
      return { targetFactionId: faction.id, targetFactionName: faction.name, cleanArgs };
    }

    // Default to player's own faction
    const membership = await factionService.getUserFaction(userId);

    if (!membership) {
      return { error: "No faction specified. Use: report ... to <faction>\nOr join a faction with 'faction join <name>'." };
    }

    return { targetFactionId: membership.factionId, targetFactionName: membership.faction.name, cleanArgs };
  }

  /**
   * Report intel to faction, complete recon objectives, or submit findings.
   *
   * Usage:
   *   report                    — Show current server intel summary
   *   report server             — Report current server to faction knowledge
   *   report file <filename>    — Report a specific file as intel
   *   report mission            — Report findings for active mission objectives
   */
  private async handleReport(
    command: Command,
    context: CommandContext,
  ): Promise<CommandResult> {
    const { userId } = context;
    const subCommand = command.args?.[0]?.toLowerCase();
    const session = context.gameStateManager?.getSession(userId);
    const serverId = session?.currentServerId || session?.homeServerId;

    if (!serverId) {
      return errorResult("No active server connection.");
    }

    const W = context.terminalWidth;

    // ── report (no args) — show current server intel summary ──
    if (!subCommand) {
      const server = await servers().findById(serverId);

      if (!server) {
        return errorResult("Server not found.");
      }

      const { files: fileCount, directories: dirCount } = await context.fileService.countNodes(serverId);

      const lines: string[] = [];
      lines.push(boxTop(W));
      lines.push(boxCenter("INTEL REPORT", W));
      lines.push(boxDivider(W));
      lines.push(boxRow(`  Server: ${server.name}`, W));
      lines.push(boxRow(`  IP: ${server.ipAddress}`, W));
      lines.push(boxRow(`  Role: ${server.role}`, W));
      lines.push(boxRow(`  Security: Level ${server.securityLevel}`, W));
      lines.push(boxRow(`  Files: ${fileCount} | Dirs: ${dirCount}`, W));
      lines.push(boxRow(`  Faction: ${(server as any).faction?.name || "Unaffiliated"}`, W));
      lines.push(boxDivider(W));
      lines.push(boxRow("  Commands:", W));
      lines.push(boxRow("    report server [to <faction>]", W));
      lines.push(boxRow("    report file <name> [to <faction>]", W));
      lines.push(boxRow("    report mission", W));
      lines.push(boxBottom(W));

      return successResult(render(lines));
    }

    // ── report server [to <faction>] — add current server to faction knowledge ──
    if (subCommand === "server") {
      const targetResult = await this.resolveReportTarget(command.args?.slice(1) || [], userId, factionsSvc());
      if ("error" in targetResult) {
        return errorResult(targetResult.error);
      }

      const server = await servers().findById(serverId);

      if (!server) {
        return errorResult("Server not found.");
      }

      // Add to faction knowledge
      const fkService = factionKnowledge();
      await fkService.addEntry(targetResult.targetFactionId, {
        assetType: "server",
        assetId: server.id,
        assetMeta: {
          name: server.name,
          ip: server.ipAddress,
          serverType: server.type,
          role: server.role,
          securityLevel: server.securityLevel,
        },
        source: "player_report",
        confidence: 1.0,
        discoveredBy: userId,
      });

      // Trigger mission integration
      const missionIntegration = missionIntegrationSvc();
      try {
        await (missionIntegration as any).onServerConnect(userId, server.id);
        await (missionIntegration as any).onReportSubmitted(userId, "server");
      } catch (err) { logger.warn({ err }, "playerInfoCommands.handleReport: non-critical step failed"); }

      return {
        success: true,
        output: `Intel submitted to ${targetResult.targetFactionName}: Server "${server.name}" (${server.ipAddress}) reported.`,
        soundEvent: "success" as const,
        timestamp: new Date(),
      };
    }

    // ── report file <filename> [to <faction>] — report a specific file as intel ──
    if (subCommand === "file") {
      const restArgs = command.args?.slice(1) || [];
      const targetResult = await this.resolveReportTarget(restArgs, userId, factionsSvc());
      if ("error" in targetResult) {
        return errorResult(targetResult.error);
      }

      const filename = targetResult.cleanArgs.join(" ");
      if (!filename) {
        return errorResult("Usage: report file <filename> [to <faction>]");
      }

      const currentDir = session?.currentDirectory || "/";
      const { resolvePath } = await import("./helpers");
      const filePath = resolvePath(filename, currentDir);
      const pathParts = filePath.split("/").filter(Boolean);
      const targetName = pathParts.pop() || filename;

      // S10: `...(parentId ? { parentId } : {})` dropped the directory scope
      // entirely for a bare filename, so `report file secrets.txt` matched that
      // name ANYWHERE on the server — including inside directories the player
      // cannot read. `resolvePath` above has already made `filePath` absolute,
      // so the parent is whatever `pathParts` names; failing to resolve it
      // means the directory does not exist, which is a "not found", not a
      // licence to search the whole server.
      //
      // Walk ONCE, from the root. An earlier version of this fix walked a
      // second time from the player's current directory whenever `parentId`
      // came back null — which conflated "the path had no components" (a file
      // at the root, the case it was written for) with "the walk broke
      // partway". `report file /etc/keys.txt` on a server with no `/etc` then
      // silently re-scoped to the cwd and reported `<cwd>/keys.txt` instead,
      // naming the requested path in the success line.
      // Resolved through fileService from the root of the absolute path —
      // the scoping S10 needed (a bare name used to match ANYWHERE).
      const refused = await lockedPathRefusal(context, serverId, filePath);
      if (refused) return refused;
      const resolved = await context.fileService.resolvePath(serverId, filePath);
      const file = resolved.exists && resolved.node?.type === "file" && resolved.node.name === targetName
        ? resolved.node
        : null;

      if (!file) {
        return errorResult(`File not found: ${filename}`);
      }

      // S10: and the player must actually be able to READ it — reporting
      // copies its content into faction knowledge.
      if (!(await context.fileService.canUserReadFile(userId, file.id, serverId))) {
        return errorResult(`File not found: ${filename}`);
      }

      // Add file to faction knowledge
      const fkService = factionKnowledge();
      await fkService.addEntry(targetResult.targetFactionId, {
        assetType: "file",
        assetId: file.id,
        assetMeta: {
          name: file.name,
          fileName: file.name,
          serverId,
          isEncrypted: file.isEncrypted,
          // A LOCKED file's content column holds its plaintext (R9: keyless
          // provisioned files are opened only by the crack flow), so a
          // preview of it would store the answer to the minigame in faction
          // knowledge. Nothing renders this field today — which is exactly
          // when to stop writing it, before someone does.
          contentPreview: file.isEncrypted ? "" : file.content?.substring(0, 100) || "",
        },
        source: "player_report",
        confidence: 1.0,
        discoveredBy: userId,
      });

      // Trigger mission integration
      const missionIntegration = missionIntegrationSvc();
      try {
        await (missionIntegration as any).onFileOperation(userId, "read", file.id, serverId);
        await (missionIntegration as any).onReportSubmitted(userId, "file");
      } catch (err) { logger.warn({ err }, "playerInfoCommands.handleReport: non-critical step failed"); }

      return {
        success: true,
        output: `Intel submitted to ${targetResult.targetFactionName}: File "${file.name}" reported${file.isEncrypted ? " (encrypted)" : ""}.`,
        soundEvent: "success" as const,
        timestamp: new Date(),
      };
    }

    // ── report mission — check active missions and submit relevant intel ──
    if (subCommand === "mission") {
      const missionService = missionsSvc();

      const missions = await missionService.getPlayerMissions(userId);
      const active = missions.filter((m: any) => m.status === "active");

      if (active.length === 0) {
        return errorResult("No active missions. Accept a mission first with 'missions' → 'accept <id>'.");
      }

      // Trigger mission checks for current server context
      const missionIntegration = missionIntegrationSvc();
      try {
        await (missionIntegration as any).onServerConnect(userId, serverId);
        await (missionIntegration as any).onReportSubmitted(userId, "mission");
      } catch (err) { logger.warn({ err }, "playerInfoCommands.handleReport: non-critical step failed"); }

      const lines: string[] = [];
      lines.push(boxTop(W));
      lines.push(boxCenter("MISSION REPORT SUBMITTED", W));
      lines.push(boxDivider(W));
      for (const m of active.slice(0, 5)) {
        const objectives = ((m as any).objectives as any[] || []);
        const completed = objectives.filter((o: any) => o.completed).length;
        lines.push(boxRow(`  ${(m as any).title || "Mission"}`, W));
        lines.push(boxRow(`    Objectives: ${completed}/${objectives.length}`, W));
      }
      lines.push(boxDivider(W));
      lines.push(boxRow("  Findings from current server submitted.", W));
      lines.push(boxRow("  Check 'progress' for objective status.", W));
      lines.push(boxBottom(W));

      return {
        success: true,
        output: render(lines),
        soundEvent: "success" as const,
        suggestedCommand: "progress",
        timestamp: new Date(),
      };
    }

    return errorResult("Usage: report [server|file <name>|mission] [to <faction>]");
  }
}
