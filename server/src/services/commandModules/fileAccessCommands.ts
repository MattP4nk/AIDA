/**
 * FileAccessCommandsModule — Commands for finding hidden files.
 *
 * Commands:
 *   sweep           — Scan current directory for hidden files (forensics minigame)
 *   sweep.reveal    — Submit answer to sweep challenge
 *   breach          — Open a protected directory on another player's home (memory_trace)
 *   breach.extract  — Submit the breach answer
 */

import type { Command, CommandResult, MinigameChallenge } from "../../../../shared/types";
import type { CommandContext, CommandInfo, CommandModule } from "./interface";
import { errorResult, getSession, minigameRefusal, resolvePath, spawnBackgroundProcess, successResult } from "./helpers";
import {
  generateAnomalyScanChallenge,
  generateDiskSectorChallenge,
  validateSweepAnswer,
} from "../fileAccessMinigameGenerator";
import { generateMemoryTraceChallenge, validateAnswer } from "../hackMinigameGenerator";

import logger from "../../logger";
import { publicChallenge } from "../../utils/publicChallenge";
import { memory, servers } from "./deps";
import { skillAwardLine, trainForDifficulty } from "../../utils/skillAward";

// ═══════════════════════════════════════════════════════════════════
// Session Management
// ═══════════════════════════════════════════════════════════════════

interface SweepSession {
  sessionId: string;
  challenge: MinigameChallenge;
  serverId: string;
  directoryPath: string;
  hiddenFileIds: string[];
  expiresAt: number;
  attemptsLeft: number;
}

const activeSweepSessions = new Map<string, SweepSession>();
/** After a solved sweep's reveal fails to save, at least this long to retry it. */
const SWEEP_RETRY_GRACE_MS = 60_000;

/**
 * Whether this player has a sweep waiting for its answer. An expired one is
 * dropped here rather than counted: the interval below prunes only every 30 s,
 * and until then the guards read a dead session as live.
 */
function hasLiveSweep(userId: string): boolean {
  const s = activeSweepSessions.get(userId);
  if (s && Date.now() > s.expiresAt) activeSweepSessions.delete(userId);
  return activeSweepSessions.has(userId);
}

interface BreachSession {
  challenge: MinigameChallenge;
  serverId: string;
  dirId: string;
  path: string;
  expiresAt: number;
  attemptsLeft: number;
}

const activeBreachSessions = new Map<string, BreachSession>();

// Cleanup expired sessions periodically
// O9: unref'd. This prunes an in-memory Map only — it touches no
// database and has no service to own a stop() — so keeping the
// process alive is the only harm it could do.
setInterval(() => {
  const now = Date.now();
  for (const [userId, session] of activeSweepSessions) {
    if (now > session.expiresAt) {
      activeSweepSessions.delete(userId);
    }
  }
  for (const [userId, session] of activeBreachSessions) {
    if (now > session.expiresAt) activeBreachSessions.delete(userId);
  }
}, 30_000).unref?.();

// ═══════════════════════════════════════════════════════════════════
// Module
// ═══════════════════════════════════════════════════════════════════

export class FileAccessCommandsModule implements CommandModule {
  public category = "file_access";
  public commands = new Set([
    "sweep",
    "sweep.reveal",
    "breach",
    "breach.extract",
  ]);

  async execute(command: Command, context: CommandContext): Promise<CommandResult> {
    switch (command.command) {
      case "sweep":
        return this.handleSweep(command, context);
      case "sweep.reveal":
        return this.handleSweepReveal(command, context);
      case "breach":
        return this.handleBreach(command, context);
      case "breach.extract":
        return this.handleBreachExtract(command, context);
      default:
        return errorResult(`Unknown command: ${command.command}`);
    }
  }

  // ═══════════════════════════════════════════════════════════════
  // SWEEP — Detect hidden files
  // ═══════════════════════════════════════════════════════════════

  private async handleSweep(
    _command: Command,
    context: CommandContext,
  ): Promise<CommandResult> {
    const session = context.gameStateManager.getSession(context.userId);
    if (!session?.currentServerId) {
      return errorResult("Not connected to any server.");
    }

    const serverId = session.currentServerId;
    const currentDir = session.currentDirectory || "/"; // not terminals[0]: `cd` never updates it (helpers.ts getSessionContext)

    // Check if already in a sweep session — or one still scanning: the session
    // is stored only when the scan finishes, so `sweep`, `cd`, `sweep` ran two
    // and the second replaced the first under its open panel (code review,
    // 2026-12-24). The process table, not a flag of our own: `kill` and a
    // disconnect remove the process without telling this module.
    if (hasLiveSweep(context.userId)) {
      return errorResult("Sweep session already active. Use 'sweep.reveal <names>' to submit or wait for it to expire.");
    }
    if (memory().getGameProcesses(context.userId).some((p) => p.type === "sweep")) {
      return errorResult("A sweep is already scanning. Wait for it, or 'kill' it ('ps' shows its PID).");
    }

    // Get player skills
    const progress = await context.playerProgress.get(context.userId);
    const forensics = progress?.forensics ?? 0;

    // Spawn background process
    const spawn = await spawnBackgroundProcess({
      context,
      processType: "sweep",
      skillKey: "forensics",
      label: "filesystem sweep",
      targetServerId: serverId,
      onComplete: async () => {
        try {
          await this.executeSweep(context, serverId, currentDir, forensics);
        } catch (err) {
          logger.error({ err }, "Sweep onComplete error");
          if (context.io) {
            context.io.to(`player:${context.userId}`).emit("command:result", {
              success: false,
              output: "Sweep failed unexpectedly.",
              timestamp: new Date(),
            });
          }
        }
      },
    });
    return spawn.result;
  }

  private async executeSweep(
    context: CommandContext,
    serverId: string,
    directoryPath: string,
    forensics: number,
  ): Promise<void> {
    const lock = await context.fileService.lockOnPath(context.userId, serverId, directoryPath);
    if (lock) {
      this.emitResult(context, false, `${lock.path} is PROTECTED. Breach it first: 'breach ${lock.path}'`);
      return;
    }
    // Resolve directory to get its node ID
    const dirResult = await context.fileService.resolvePath(serverId, directoryPath);
    if (!dirResult.exists || !dirResult.nodeId) {
      this.emitResult(context, false, `Directory not found: ${directoryPath}`);
      return;
    }

    // Query hidden files in this directory
    const children = await context.fileService.listChildrenByVisibility(serverId, dirResult.nodeId, context.userId);
    if (!children) {
      this.emitResult(context, false, `Permission denied: ${directoryPath}`);
      return;
    }
    const { hidden: hiddenNodes, visible: visibleNodes } = children;

    if (hiddenNodes.length === 0) {
      this.emitResult(context, true, "Sweep complete. No hidden anomalies detected in this directory.");
      return;
    }


    // Get server security level
    const server = await servers().findById(serverId);
    const securityLevel = server?.securityLevel ?? 3;

    // Generate challenge based on security level
    const skills = { forensics };
    const hiddenFiles = hiddenNodes.map(n => ({
      id: n.id,
      name: n.name,
      type: n.type as "file" | "directory",
      size: n.size,
      createdAt: n.createdAt,
    }));
    const visibleFiles = visibleNodes.map(n => ({
      name: n.name,
      type: n.type as "file" | "directory",
      size: n.size,
      createdAt: n.createdAt,
    }));

    const challenge = securityLevel <= 5
      ? generateAnomalyScanChallenge(securityLevel, hiddenFiles, visibleFiles, skills)
      : generateDiskSectorChallenge(securityLevel, hiddenFiles, skills);

    // Store session — unless one arrived while this scan ran (two `sweep`s
    // typed together both pass the guard above). Checked and set with no
    // await between, so exactly one wins; the first keeps its panel.
    if (hasLiveSweep(context.userId)) {
      this.emitResult(context, false, "Sweep discarded: another sweep is already waiting for its answer. Use 'sweep.reveal <names>' on that one.");
      return;
    }
    const sessionId = `sweep_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    activeSweepSessions.set(context.userId, {
      sessionId,
      challenge,
      serverId,
      directoryPath,
      hiddenFileIds: hiddenFiles.map(f => f.id),
      expiresAt: Date.now() + challenge.timeLimit * 1000 + 5000, // +5s grace
      attemptsLeft: challenge.maxAttempts,
    });

    // Emit challenge to client
    if (context.io) {
      const output = challenge.displayText.join("\n") +
        (challenge.hints.length > 0
          ? "\n\n" + challenge.hints.map(h => `hint: ${h}`).join("\n")
          : "");

      context.io.to(`player:${context.userId}`).emit("command:result", {
        success: true,
        output,
        data: {
          fileAccessSessionId: sessionId,
          fileAccessType: "sweep",
          challenge: publicChallenge(challenge),
          targetDir: directoryPath,
        },
        timestamp: new Date(),
      });
    }
  }

  // ═══════════════════════════════════════════════════════════════
  // SWEEP.REVEAL — Submit sweep answer
  // ═══════════════════════════════════════════════════════════════

  private async handleSweepReveal(
    command: Command,
    context: CommandContext,
  ): Promise<CommandResult> {
    const sweepSession = activeSweepSessions.get(context.userId);
    if (!sweepSession) {
      return errorResult("No active sweep session. Run 'sweep' first.");
    }

    // Check expiry
    if (Date.now() > sweepSession.expiresAt) {
      activeSweepSessions.delete(context.userId);
      return {
        success: false,
        output: "Sweep session expired. Run 'sweep' again.",
        data: { fileAccessResolved: true },
        timestamp: new Date(),
      };
    }

    const answer = command.args.join(" ").trim();
    if (!answer) {
      return errorResult("Usage: sweep.reveal <name1> <name2> ...");
    }

    // Validate answer
    const correct = validateSweepAnswer(sweepSession.challenge, answer);

    if (correct) {
      // Consumed before the first await: nothing serializes one player's
      // commands, so two tabs submitting the answer at once both found the
      // session and both trained forensics (code review, 2026-12-24). From the
      // get() above to here is synchronous, so only one of them gets past it.
      activeSweepSessions.delete(context.userId);

      // Persisted, not on the session: the session dies with the last socket,
      // and a page reload forgot every reveal (code review, 2026-12-24).
      // Only entries that still exist are recorded; a retry after a failed
      // write re-checks, so it cannot fail the same way forever.
      let recorded: string[];
      try {
        recorded = await context.fileService.markRevealed(context.userId, sweepSession.hiddenFileIds);
      } catch (err) {
        logger.error({ err, userId: context.userId }, "fileAccessCommands.handleSweepReveal: could not record the reveal");
        // Back, so the retry this message asks for finds it — unless a new
        // sweep was started in the meantime, which wins. With time to retry:
        // an answer near the limit came back already expired (code review,
        // 2026-12-24).
        if (!activeSweepSessions.has(context.userId)) {
          activeSweepSessions.set(context.userId, { ...sweepSession, expiresAt: Math.max(sweepSession.expiresAt, Date.now() + SWEEP_RETRY_GRACE_MS) });
        }
        return errorResult("Sweep solved, but the reveal could not be recorded. Run 'sweep.reveal' again.");
      }

      // MD8: relative to forensics (was a flat 5 + difficulty).
      let gained = 0;
      try {
        gained = await trainForDifficulty(context.playerProgress, context.userId, "forensics", sweepSession.challenge.difficulty);
      } catch (err) { logger.warn({ err }, "fileAccessCommands.handleSweepReveal: non-critical step failed"); }

      const gone = sweepSession.hiddenFileIds.length - recorded.length;
      const goneLine = gone > 0 ? `${gone} ${gone === 1 ? "was" : "were"} deleted since the scan.\n` : "";
      return {
        success: true,
        output: recorded.length > 0
          ? `Sweep successful! ${recorded.length} hidden ${recorded.length === 1 ? "entry" : "entries"} revealed.\n` + goneLine +
            "Use 'ls -a' to see them.\n" + skillAwardLine("forensics", gained)
          : "Sweep solved, but the hidden entries were deleted since the scan — nothing left to reveal.\n" + skillAwardLine("forensics", gained),
        data: { fileAccessResolved: true },
        timestamp: new Date(),
      };
    }

    // Wrong answer
    sweepSession.attemptsLeft--;
    if (sweepSession.attemptsLeft <= 0) {
      activeSweepSessions.delete(context.userId);
      return {
        success: false,
        output: "All attempts exhausted. Sweep session ended. Run 'sweep' to try again.",
        data: { fileAccessResolved: true },
        timestamp: new Date(),
      };
    }

    return errorResult(`Incorrect. ${sweepSession.attemptsLeft} attempt(s) remaining.`);
  }

  // ═══════════════════════════════════════════════════════════════
  // BREACH — open a protected directory (maintainer decision Q9, 2026-10-09)
  //
  // `protect` promised that protected directories "require memory_trace
  // minigame to access"; nothing implemented it, and intruders could ls, cd
  // and cat inside freely. fileService.lockedProtection is the gate; this is
  // the way through it. A win opens the directory until the player leaves
  // the server.
  // ═══════════════════════════════════════════════════════════════

  private async handleBreach(command: Command, context: CommandContext): Promise<CommandResult> {
    const inPipe = minigameRefusal(command);
    if (inPipe) return inPipe;
    const session = getSession(context);
    if (!session?.currentServerId) return errorResult("Not connected to any server.");
    const target = command.args[0];
    if (!target) return errorResult("Usage: breach <directory>");
    if (activeBreachSessions.has(context.userId)) {
      return errorResult("Breach already in progress. Submit with 'breach.extract <address> <hex_token>'.");
    }

    const serverId = session.currentServerId;
    const path = resolvePath(target, session.currentDirectory || "/");
    // The lock first: inside an unbreached directory, say so whether or not
    // the path exists (lockOnPath).
    const lock = await context.fileService.lockOnPath(context.userId, serverId, path);
    const resolution = await context.fileService.resolvePath(serverId, path);
    const isTarget = !!lock && resolution.exists && resolution.nodeId === lock.id;
    if (lock && !isTarget) {
      return errorResult(`${path} is inside ${lock.path}, which is protected. Breach that first: 'breach ${lock.path}'`);
    }
    if (!resolution.exists || !resolution.nodeId || !resolution.isDirectory) {
      return errorResult(`Directory not found: ${path}`);
    }
    if (!lock) return successResult(`${path} is open to you — nothing to breach.`);

    // The defender's vault makes the dump harder; the attacker's skills add hints.
    const server = await servers().findById(serverId);
    const ownerVault = server?.ownerId ? (await context.playerProgress.get(server.ownerId))?.homeVault ?? 0 : 0;
    const progress = await context.playerProgress.get(context.userId);
    const raw = generateMemoryTraceChallenge(4 + ownerVault, {
      hacking: progress?.hacking ?? 0,
      forensics: progress?.forensics ?? 0,
    });
    // The generator is shared with hack sessions, whose submit command differs.
    const challenge: MinigameChallenge = {
      ...raw,
      displayText: raw.displayText.map((l) =>
        l.startsWith("Submit with:") ? "Submit with: breach.extract <address> <hex_token>" : l),
    };

    activeBreachSessions.set(context.userId, {
      challenge,
      serverId,
      dirId: lock.id,
      path: lock.path,
      expiresAt: Date.now() + challenge.timeLimit * 1000 + 5000, // +5s grace
      attemptsLeft: challenge.maxAttempts,
    });

    return {
      success: true,
      output: challenge.displayText.join("\n"),
      data: {
        fileAccessSessionId: `breach_${Date.now().toString(36)}`,
        fileAccessType: "breach",
        challenge: publicChallenge(challenge),
        targetDir: lock.path,
      },
      timestamp: new Date(),
    };
  }

  private async handleBreachExtract(command: Command, context: CommandContext): Promise<CommandResult> {
    const breach = activeBreachSessions.get(context.userId);
    if (!breach) return errorResult("No breach in progress. Run 'breach <directory>' first.");

    const resolved = (output: string, success: boolean): CommandResult =>
      ({ success, output, data: { fileAccessResolved: true }, timestamp: new Date() });

    if (Date.now() > breach.expiresAt) {
      activeBreachSessions.delete(context.userId);
      return resolved("The trace window closed. Run 'breach' again.", false);
    }
    // The breach is held against the server it was started on.
    if (getSession(context)?.currentServerId !== breach.serverId) {
      activeBreachSessions.delete(context.userId);
      return resolved("You left the server. Breach aborted.", false);
    }

    const answer = command.args.join(" ").trim();
    if (!answer) return errorResult("Usage: breach.extract <address> <hex_token>");

    const { correct, feedback } = validateAnswer(breach.challenge, answer);
    if (correct) {
      activeBreachSessions.delete(context.userId);
      if (!(await context.fileService.grantBreach(context.userId, breach.serverId, breach.dirId))) {
        return resolved("You are no longer connected to that server. Breach lost.", false);
      }
      // MD8: relative to hacking (was a flat 5 + difficulty).
      let gained = 0;
      try {
        gained = await trainForDifficulty(context.playerProgress, context.userId, "hacking", breach.challenge.difficulty);
      } catch (err) { logger.warn({ err }, "fileAccessCommands.handleBreachExtract: non-critical step failed"); }
      return resolved(`${feedback}\n${breach.path} is open until you leave this server.\n${skillAwardLine("hacking", gained)}`, true);
    }

    breach.attemptsLeft--;
    if (breach.attemptsLeft <= 0) {
      activeBreachSessions.delete(context.userId);
      return resolved(`${feedback}\nAll attempts exhausted. Breach failed.`, false);
    }
    return errorResult(`${feedback} ${breach.attemptsLeft} attempt(s) remaining.`);
  }

  // ═══════════════════════════════════════════════════════════════
  // Helpers
  // ═══════════════════════════════════════════════════════════════

  private emitResult(context: CommandContext, success: boolean, output: string): void {
    if (context.io) {
      context.io.to(`player:${context.userId}`).emit("command:result", {
        success,
        output,
        timestamp: new Date(),
      });
    }
  }

  getCommandInfo(): CommandInfo[] {
    return [
      {
        command: "sweep",
        category: "file_access",
        description: "Scan current directory for hidden files using forensic analysis",
        usage: "sweep",
        examples: ["sweep"],
      },
      {
        command: "sweep.reveal",
        category: "file_access",
        description: "Submit hidden file names discovered during a sweep",
        usage: "sweep.reveal <name1> <name2> ...",
        examples: ["sweep.reveal .secret.key .backdoor_cfg"],
      },
      {
        command: "breach",
        category: "file_access",
        description: "Break into a protected directory on another player's home (memory trace)",
        usage: "breach <directory>",
        examples: ["breach /home/target/vault"],
      },
      {
        command: "breach.extract",
        category: "file_access",
        description: "Submit the address and token found in a breach memory dump",
        usage: "breach.extract <address> <hex_token>",
        examples: ["breach.extract 0x7F0120 BEEFCAFE"],
      },
    ];
  }
}
