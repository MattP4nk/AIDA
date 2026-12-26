import type { GameIO } from "../sockets/types";
import { db } from "../database/client";
import type {
  Command,
  ParsedCommand,
  CommandResult,
  ValidationResult,
} from "../types/game";
import { CommandModule, CommandContext } from "./commandModules/interface";
import { createAllModules } from "./commandModules/registry";
import { checkSkillRequirement } from "./commandModules/skillRequirements";
import { TERM_WIDTH } from "./commandModules/asciiBox";
import { formatCommandOutput, remapLineIndices } from "./commandModules/outputFormatter";
import { injectable, inject } from "tsyringe";
import type { Logger } from "pino";
import { planLine } from "./shell/lineSyntax";
import {
  fileToPipe,
  pipeCutMessage,
  pipeToFile,
  runPipeline,
  type PipeText,
  type PipelineStage,
} from "./shell/pipeline";
import { ScreenCollector, STANDALONE_TIME_LIMIT_MS } from "./shell/stream";
import { TEXT_COMMANDS } from "./shell/textUtils";
import { capturedRefusalMessage, runCaptured } from "./shell/captured";
import { censoredNotices, foldNotices, playerShellFs } from "./commandModules/fileView";
import { getServerId, getSession } from "./commandModules/helpers";
import { isValidCommandName } from "../utils/inputValidation";
import type { PipelinePlan } from "../../../shared/types";
import {
  LOGGER,
  SOCKET_IO,
  PROGRESS_SERVICE,
  GAME_STATE_MANAGER,
} from "../di/tokens";
import { safeExecute } from "../utils/safeExecute";
import { getService } from "../di/resolve";
import * as TOKENS from "../di/tokens";
import {
  validateCommand,
  validateArgs,
  validateFreeText,
  validateUserId,
} from "../utils/validators";
import { COMMAND_RATE_LIMIT, COMMAND_RATE_WINDOW_MS } from "../config/gameBalance";

import type ProgressService from "./progressService";
import type GameStateManager from "./gameStateManager";
import type PlayerProgressRepository from "../repositories/playerProgressRepository";
import type FileService from "./fileService";
import type { PlayerProgress } from "@prisma/client";

/** Optional context for `executeCommand`. */
export interface ExecuteCommandOptions {
  /** Server the command runs against (the session's current one if absent). */
  serverId?: string | undefined;
  /** Echoed back on the result, so output can be routed to its tab. */
  terminalId?: string | undefined;
  /** Client terminal width, for output wrapping. */
  terminalCols?: number | undefined;
  userRole?: string | undefined;
  /** The caller's address, for the audit log. */
  clientIp?: string | undefined;
}

/** A pipeline line preparePipeline has checked: where it runs, its `<` text, its `>` target. */
interface PreparedLine {
  fsServerId: string;
  fs: ReturnType<typeof playerShellFs>;
  stdin: PipeText | null;
  target: string | null;
}

/** A line or stage refused with `message`, exit 1. */
function refusal(message: string): CommandResult {
  return { success: false, output: message, exitCode: 1, error: message, timestamp: new Date() };
}

/** What one line ran, for settleLine. */
interface LineLedger {
  /** One per stage. */
  records: Command[];
  /** Records whose command started: the first `ran`. */
  ran: number;
  /** The line named a command that does not exist: nothing ran. */
  unknown: Command | null;
  /** Its history entry, once added. */
  entry: Command | null;
  slot: RateSlot | undefined;
  success: boolean;
}

/** The rate-limit slots one line took: `cost` timestamps, each `takenAt`. */
interface RateSlot {
  takenAt: number;
  cost: number;
}

/**
 * CommandProcessor - Server-side command processing and execution
 *
 * Handles:
 * - Command parsing and validation
 * - Permission checking
 * - Rate limiting per player
 * - Command execution routing
 * - Result formatting
 * - Audit logging
 */
@injectable()
class CommandProcessor {
  private commandHistory: Map<string, Command[]>;
  private rateLimitMap: Map<string, number[]>; // userId -> timestamps[]
  private readonly RATE_LIMIT_WINDOW = COMMAND_RATE_WINDOW_MS;
  private readonly MAX_COMMANDS_PER_WINDOW = COMMAND_RATE_LIMIT;
  /** One time limit for a whole pipeline. A field so verify-phase9-pipes can shorten it in-process. */
  private pipelineTimeLimitMs = STANDALONE_TIME_LIMIT_MS;
  private readonly rateLimitCleanupTimer: ReturnType<typeof setInterval>;

  // Service resolution cache (avoids ~26 DI lookups per command)

  // Command categories removed - now handled by modules

  // Modular architecture properties
  private modules: CommandModule[] = [];
  private commandMap: Map<string, CommandModule> = new Map();

  constructor(
    @inject(LOGGER) private logger: Logger,
    @inject(SOCKET_IO) private io: GameIO,
    @inject(PROGRESS_SERVICE) private progressService: ProgressService,
    @inject(GAME_STATE_MANAGER) private gameStateManager: GameStateManager,
  ) {
    this.commandHistory = new Map();
    this.rateLimitMap = new Map();

    // Initialize command modules from registry
    this.modules = createAllModules();

    // Build command map from modules
    this.buildCommandMap();

    // Periodic cleanup of stale rateLimitMap entries (every 5 min)
    this.rateLimitCleanupTimer = setInterval(() => {
      const now = Date.now();
      for (const [userId, timestamps] of this.rateLimitMap) {
        const recent = timestamps.filter(t => now - t < this.RATE_LIMIT_WINDOW);
        if (recent.length === 0) {
          this.rateLimitMap.delete(userId);
        } else {
          this.rateLimitMap.set(userId, recent);
        }
      }
    }, 5 * 60 * 1000);
    this.rateLimitCleanupTimer.unref();

    this.logger.info("Command Processor initialized");
  }


  private buildCommandMap() {
    for (const module of this.modules) {
      for (const cmd of module.commands) {
        this.commandMap.set(cmd, module);
      }
    }
    this.logger.info(
      { moduleCount: this.modules.length },
      "Initialized command modules",
    );
  }

  /*
   * A4: the 60-second service cache is GONE. It bought nothing and cost
   * correctness.
   *
   * Nothing: every token it cached resolves to a tsyringe SINGLETON, so
   * `getService` already returns the same instance each call. The cache
   * replaced one registry lookup with a Map lookup plus a timestamp compare.
   *
   * Correctness: `resolveService` returns `undefined` on failure, and that
   * `undefined` was written into the map — so one transient resolution failure
   * was remembered for a full TTL. Every call site asserts non-null (`!`), so
   * the cached `undefined` did not retry and did not warn; it propagated as a
   * "definitely defined" value and crashed somewhere else entirely, up to a
   * minute later. A cache that remembers failures is worse than no cache.
   */

  private async buildCommandContext(userId: string, terminalCols?: number, userRole?: string): Promise<CommandContext> {
    // A4: getService, not a swallow-to-undefined helper and a `!`. The
    // command's services are no longer resolved here at all — each module
    // resolves what it uses, lazily, from ./commandModules/deps — and a
    // failure throws at the command that needed the service.
    const fileService = getService<FileService>(TOKENS.FILE_SERVICE);
    const playerProgress = getService<PlayerProgressRepository>(TOKENS.PLAYER_PROGRESS_REPOSITORY);
    return {
      userId,
      role: userRole ?? "player",
      terminalWidth: terminalCols && terminalCols > 40 ? Math.min(terminalCols - 2, 200) : TERM_WIDTH,
      fileService,
      ...(this.io ? { io: this.io } : {}),
      commandHistory: this.commandHistory,
      gameStateManager: this.gameStateManager,
      modules: this.modules,
      playerProgress,
    };
  }

  // ==================== COMMAND PARSING ====================

  /**
   * Parse raw command input into structured command object
   */
  public parseCommand(
    _userId: string,
    rawInput: string,
    _serverId?: string,
  ): ParsedCommand {
    const trimmed = rawInput.trim();

    if (!trimmed) {
      return {
        command: "",
        args: [],
        rawInput,
        isValid: false,
        error: "Empty command",
      };
    }

    // Validate command for security (injection attacks)
    const commandValidation = validateCommand(trimmed);
    if (!commandValidation.isValid) {
      return {
        command: "",
        args: [],
        rawInput,
        isValid: false,
        error: commandValidation.error || "Invalid command",
      };
    }

    // ── Tokenize and plan ─────────────────────────────────────────────────
    // shell/lineSyntax.ts decides: one plain command (exactly the path it took
    // before pipes), a pipeline or redirect (Phase 9 step 5), or an error
    // shown before anything runs — a syntax error, or `;`/`&&`/`||`/`&`, not
    // available yet. A line starting with a raw-text command (msg, mail,
    // calc, …) keeps today's argv: its `|` and `>` are prose or math.
    const planned = planLine(trimmed);
    if (planned.kind === "error") {
      return { command: "", args: [], rawInput, isValid: false, error: planned.message };
    }
    const stages =
      planned.kind === "pipeline"
        ? planned.plan.stages
        : [{
            command: planned.command,
            args: planned.args,
            ...(planned.flags ? { flags: planned.flags } : {}),
            ...(planned.textFrom !== undefined ? { textFrom: planned.textFrom } : {}),
          }];

    for (const { command, args, flags, textFrom } of stages) {
      if (!command) {
        return { command: "", args: [], rawInput, isValid: false, error: "Invalid command format" };
      }
      if (command.length > 50) {
        return { command, args, rawInput, isValid: false, error: "Command name too long" };
      }
      // The line's first word was checked by validateCommandInput; a later
      // stage's name gets the same alphabet.
      if (!isValidCommandName(command)) {
        return { command, args, rawInput, isValid: false, error: "Command contains invalid characters" };
      }
      // The caps on how many words and how long each is are for VALUES —
      // names, ids, paths, a subject. A raw-text command's free text is
      // bounded by the line alone (validateCommand above): capped per word,
      // a quoted 540-character message was one argument too long, and a bare
      // 50-word one too many arguments (eighth review 2026-12-26).
      const values = textFrom === undefined ? args : args.slice(0, textFrom);
      if (values.length > 100) {
        return { command, args, rawInput, isValid: false, error: "Too many arguments" };
      }
      // A value flag's value (`--tags x`) is an argument too.
      const flagValues = Object.values(flags ?? {}).filter((v): v is string => typeof v === "string");
      const argsValidation = validateArgs([...values, ...flagValues]);
      if (!argsValidation.isValid) {
        return { command, args, rawInput, isValid: false, error: argsValidation.error || "Invalid arguments" };
      }
      const textValidation = validateFreeText(args.slice(values.length));
      if (!textValidation.isValid) {
        return { command, args, rawInput, isValid: false, error: textValidation.error || "Invalid text" };
      }
    }

    const first = stages[0]!;
    if (planned.kind === "pipeline") {
      const paths = [planned.plan.stdinPath, planned.plan.stdout?.path].filter((p): p is string => p !== undefined);
      const pathsValidation = validateArgs(paths);
      if (!pathsValidation.isValid) {
        return { command: first.command, args: first.args, rawInput, isValid: false, error: pathsValidation.error || "Invalid file name" };
      }
      return { command: first.command, args: first.args, ...(first.flags ? { flags: first.flags } : {}), rawInput, isValid: true, pipeline: planned.plan };
    }
    return { command: first.command, args: first.args, ...(first.flags ? { flags: first.flags } : {}), rawInput, isValid: true };
  }

  // ==================== COMMAND VALIDATION ====================

  /**
   * Validate command against user permissions, rate limits, and game state.
   * Private: it takes rate-limit slots and returns them in `slot` even on a
   * refusal — executeCommand's settleLine gives them back. Another caller
   * would leak them (sixth review 2026-12-26).
   */
  private async validateCommand(
    userId: string,
    parsedCommand: ParsedCommand,
    serverId?: string,
  ): Promise<ValidationResult & { slot?: RateSlot }> {
    // Validate userId format
    if (!validateUserId(userId)) {
      return { valid: false, error: "Invalid user ID format" };
    }

    // Check rate limiting: one slot per command the line runs, so a pipeline
    // cannot run more commands per second than typing them one by one would
    // (code review 2026-12-25 — one slot per line let a 16-stage line run 160
    // commands a second, each with its audit row and counter).
    //
    // The slots are taken FIRST — two lines validating at once must not both
    // see room for themselves. Once taken they come back with the result,
    // valid or not: executeCommand's settleLine gives back every slot of a
    // command that did not run (a skill gate's refusal, a stage a stop never
    // reached), as the one owner of what a line costs.
    const cost = parsedCommand.pipeline?.stages.length ?? 1;
    const rateLimitCheck = this.checkRateLimit(userId, cost);
    if (!rateLimitCheck.valid || !rateLimitCheck.slot) {
      return rateLimitCheck;
    }
    const rest = await this.validateAfterRateLimit(userId, parsedCommand, serverId);
    return { ...rest, slot: rateLimitCheck.slot };
  }

  /** validateCommand's checks after the rate limit. */
  private async validateAfterRateLimit(
    userId: string,
    parsedCommand: ParsedCommand,
    serverId?: string,
  ): Promise<ValidationResult> {
    try {
      // Check if user exists and is active
      const user = await db.client.user.findUnique({
        where: { id: userId },
        include: { progress: true },
      });

      if (!user) {
        return { valid: false, error: "User not found" };
      }

      if (!user.isActive) {
        return { valid: false, error: "Account is not active" };
      }

      // Check if user is online (has active session)
      const session = this.gameStateManager?.getSession(userId);
      if (!session) {
        return { valid: false, error: "No active session" };
      }

      // Every stage of a pipeline is checked as if typed alone.
      const stages = parsedCommand.pipeline?.stages ?? [{ command: parsedCommand.command, args: parsedCommand.args }];
      for (const stage of stages) {
        // Network commands require network context (home server or connected to remote)
        if (this.commandMap.get(stage.command)?.category === "network") {
          const hasNetworkContext = !!(session.currentServerId || session.homeServerId);
          if (!hasNetworkContext) {
            return {
              valid: false,
              error: "Network access required. No server context available.",
            };
          }
        }
      }

      // Skill gates apply to EVERY command, not to a list of categories.
      //
      // This used to be filtered by an allow-list of five module categories
      // (`hack`, `network`, `file`, `social`, `alias`). Four categories that own
      // gated commands were missing — `fragment`, `file_access`, `defense`,
      // `math` — so TWELVE entries in SKILL_REQUIREMENTS were declared and never
      // evaluated. The worst was `fragment.crack`, deliberately kept `mode:
      // "hard"` because failure PERMANENTLY BRICKS a unique endgame item: any
      // player could run it at any skill level and destroy one.
      //
      // The requirement map is already the single source of truth — a command
      // absent from it has no gate — so the category filter added nothing except
      // a second place to forget to register something.
      for (const stage of stages) {
        const validation = await this.validateSkillRequirements(
          { ...parsedCommand, command: stage.command, args: stage.args },
          user.progress,
        );
        if (!validation.valid) {
          return validation;
        }
      }

      // Server-specific commands require being connected
      if (serverId && !session.currentServerId) {
        return {
          valid: false,
          error: "Must be connected to a server to execute this command",
        };
      }

      return { valid: true };
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.logger.error({ err, context: "Command validation" }, `[Command validation] ${err.message}`);
      return {
        valid: false,
        error: `Validation failed: ${err.message}`,
      };
    }
  }

  /**
   * Check rate limiting for user. `cost`: the commands this line runs — each
   * spends a slot. A line running more than the whole budget is refused with
   * its own message: waiting would never let it through. A valid result
   * carries the slots taken, for refundRateLimit.
   */
  private checkRateLimit(userId: string, cost: number = 1): ValidationResult & { slot?: RateSlot } {
    if (cost > this.MAX_COMMANDS_PER_WINDOW) {
      return {
        valid: false,
        error: `Too many commands in one line: ${cost}. At most ${this.MAX_COMMANDS_PER_WINDOW} can run per second.`,
      };
    }
    const now = Date.now();
    const userTimestamps = this.rateLimitMap.get(userId) || [];

    // Remove old timestamps outside the window
    const recentTimestamps = userTimestamps.filter(
      (ts) => now - ts < this.RATE_LIMIT_WINDOW,
    );

    if (recentTimestamps.length + cost > this.MAX_COMMANDS_PER_WINDOW) {
      // Room for `cost` more once the oldest (length + cost - MAX) slots have
      // expired: the last of those is the one to wait for. recentTimestamps
      // is in insertion order, so oldest first.
      const freeing = recentTimestamps[recentTimestamps.length + cost - this.MAX_COMMANDS_PER_WINDOW - 1]!;
      const remainingTime = this.RATE_LIMIT_WINDOW - (now - freeing);
      // Rounded UP to a tenth: retrying at the time shown must get through.
      const retryIn = (Math.max(1, Math.ceil(remainingTime / 100)) / 10).toFixed(1);
      return {
        valid: false,
        error: `Rate limit exceeded. Max ${this.MAX_COMMANDS_PER_WINDOW} commands per second. Try again in ${retryIn}s.`,
        details: { remainingTime },
      };
    }

    // One timestamp per command the line runs
    for (let k = 0; k < cost; k++) recentTimestamps.push(now);
    this.rateLimitMap.set(userId, recentTimestamps);

    return { valid: true, slot: { takenAt: now, cost } };
  }

  /**
   * Give back the slots a refused line took: up to `cost` timestamps equal
   * to its own `takenAt`. Not simply the newest (third review 2026-12-25):
   * a line validating meanwhile appends its own, and those would go; and
   * once the line's own have expired — checkRateLimit drops them on the next
   * call — there is nothing to give back, while the newest belong to a line
   * that ran. Another line's slots of the same millisecond are equal
   * timestamps, so which of those goes changes nothing.
   */
  private refundRateLimit(userId: string, slot: RateSlot): void {
    const timestamps = this.rateLimitMap.get(userId);
    if (!timestamps) return;
    let left = slot.cost;
    for (let k = timestamps.length - 1; k >= 0 && left > 0; k--) {
      if (timestamps[k] === slot.takenAt) {
        timestamps.splice(k, 1);
        left--;
      }
    }
  }

  /**
   * Validate skill requirements for any command across all gated modules.
   *
   * Delegates to the shared SKILL_REQUIREMENTS map in skillRequirements.ts
   * which is also consumed by HelpCommandsModule for progressive discovery.
   */
  private async validateSkillRequirements(
    parsedCommand: ParsedCommand,
    progress: PlayerProgress | null,
  ): Promise<ValidationResult> {
    if (!progress) {
      return { valid: false, error: "Player progress not found" };
    }

    const result = checkSkillRequirement(
      parsedCommand.command,
      parsedCommand.args,
      progress as unknown as Record<string, unknown>,
    );

    if (result) {
      return {
        valid: false,
        error: result.error,
        details: {
          requiredSkill: result.requiredSkill,
          currentSkill: result.currentSkill,
          skillName: result.skillName,
        },
      };
    }

    return { valid: true };
  }

  // ==================== COMMAND EXECUTION ====================

  /**
   * Execute a validated command.
   *
   * The optional context is ONE object, not four more positional parameters:
   * three of them are strings, and this codebase has already shipped a
   * serverId landing in the wrong string slot (CLAUDE.md §5, shape 2).
   */
  public async executeCommand(
    userId: string,
    parsedCommand: ParsedCommand,
    opts: ExecuteCommandOptions = {},
  ): Promise<CommandResult> {
    const { serverId, terminalId, terminalCols, userRole, clientIp } = opts;
    const startTime = Date.now();

    // What the line ran, filled in as it goes; settleLine charges for it, in
    // `finally`, whatever path the line took — a refusal, a stop, a throw.
    const ledger: LineLedger = { records: [], ran: 0, unknown: null, entry: null, slot: undefined, success: false };
    try {
      // Validate before execution
      const validation = await this.validateCommand(
        userId,
        parsedCommand,
        serverId,
      );
      ledger.slot = validation.slot;
      if (!validation.valid) {
        return {
          success: false,
          output: validation.error || "Command validation failed",
          error: validation.error || "Validation failed",
          timestamp: new Date(),
          executionTime: Date.now() - startTime,
        };
      }

      // One record per stage: the audit log and the counters see each command
      // a pipeline ran, as if typed one by one. History keeps the LINE (one
      // entry, shown as typed — `history` printed `cat log | grep x > f` as
      // two unrelated commands and lost the file; code review 2026-12-25).
      const stages = parsedCommand.pipeline?.stages ?? [
        { command: parsedCommand.command, args: parsedCommand.args, ...(parsedCommand.flags ? { flags: parsedCommand.flags } : {}) },
      ];
      const records: Command[] = stages.map((stage) => ({
        id: this.generateCommandId(),
        userId,
        command: stage.command,
        args: stage.args,
        ...(stage.flags ? { flags: stage.flags } : {}),
        timestamp: new Date(),
        rawInput: parsedCommand.rawInput,
        ...(serverId ? { serverId } : {}),
        ...(terminalId ? { terminalId } : {}),
      }));
      ledger.records = records;
      // Into history as its first command starts (so `history` lists itself,
      // and a line refused before it ran is never there); settleLine sets the
      // stages that ran.
      const addLine = () => {
        ledger.entry = { ...records[0]! };
        this.addToHistory(userId, ledger.entry);
      };

      let result: CommandResult;
      const unknown = records.find((r) => !this.commandMap.has(r.command));
      if (unknown) {
        ledger.unknown = unknown;
        addLine();
        result = {
          success: false,
          output: `Command not found: ${unknown.command}\nType 'help' for available commands.`,
          error: "Unknown command",
          timestamp: new Date(),
        };
      } else {
        const context = await this.buildCommandContext(userId, terminalCols, userRole);
        if (parsedCommand.pipeline) {
          const prepared = await this.preparePipeline(parsedCommand.pipeline, context);
          if (!prepared.ok) {
            result = prepared.refusal;
          } else {
            result = await this.executePipeline(parsedCommand.pipeline, records, context, prepared.line, (n) => {
              if (n === 1) addLine();
              ledger.ran = n;
              // Kept current as the line runs: `echo a | stats` counts itself.
              this.syncStages(ledger);
            });
          }
        } else {
          addLine();
          ledger.ran = 1;
          result = foldNotices(await this.commandMap.get(records[0]!.command)!.execute(records[0]!, context));
        }
      }
      ledger.success = result.success;

      // Reformat output to fit client terminal width. stderrLines index rows,
      // so they follow the rows a wrap creates.
      const beforeWrap = Array.isArray(result.output) ? result.output : String(result.output ?? "").split("\n");
      result.output = formatCommandOutput(result.output, terminalCols);
      if (result.stderrLines) result.stderrLines = remapLineIndices(beforeWrap, result.stderrLines, terminalCols);

      // Add execution time and terminal ID to result
      result.executionTime = Date.now() - startTime;
      if (terminalId !== undefined) {
        result.terminalId = terminalId;
      }

      return result;
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.logger.error({ err, context: "Command execution" }, `[Command execution] ${err.message}`);
      return {
        success: false,
        output: "Command execution failed",
        error: err.message,
        timestamp: new Date(),
        executionTime: Date.now() - startTime,
      };
    } finally {
      this.settleLine(userId, ledger, clientIp);
    }
  }

  /** The commands a line is charged for — see settleLine. */
  private chargedOf(ledger: LineLedger): Command[] {
    return ledger.unknown ? [ledger.unknown] : ledger.records.slice(0, ledger.ran);
  }

  /**
   * A pipeline's history entry lists the commands charged so far: as each
   * starts (a `stats` inside the line counts what ran before it, and itself —
   * sixth review 2026-12-26), and once more when the line settles.
   */
  private syncStages(ledger: LineLedger): void {
    if (ledger.entry && ledger.records.length > 1) ledger.entry.stages = this.chargedOf(ledger).map((r) => r.command);
  }

  /**
   * What a line costs, in ONE place (fifth review 2026-12-26 — five review
   * rounds each found a cost charged at one site and not another). A command
   * that RAN costs one rate-limit slot, one audit row, one
   * `commandsExecuted`, and is one of the history entry's stages (what
   * `stats` counts). A command that did not run costs nothing: a line
   * refused before it ran (a skill gate, preparePipeline) gets every slot
   * back and never entered history (executeCommand adds the entry as the
   * first command starts); stages a stop never reached give theirs back. A line with an unknown command ran nothing, and costs ONE
   * of each, for the unknown command — as typing it alone always has. A
   * throw does not skip this: it runs in executeCommand's `finally`.
   */
  private settleLine(userId: string, ledger: LineLedger, clientIp: string | undefined): void {
    const charged = this.chargedOf(ledger);
    if (ledger.slot && charged.length < ledger.slot.cost) {
      this.refundRateLimit(userId, { takenAt: ledger.slot.takenAt, cost: ledger.slot.cost - charged.length });
    }
    this.syncStages(ledger);
    for (const record of charged) {
      // Increment command counter (fire-and-forget)
      Promise.resolve()
        .then(() =>
          getService<PlayerProgressRepository>(TOKENS.PLAYER_PROGRESS_REPOSITORY)
            .incrementCounter(userId, "commandsExecuted"),
        )
        .catch((err) => {
          this.logger.debug({ err, userId }, "Failed to increment commandsExecuted");
        });

      // Log to database (async, don't wait)
      this.logCommandExecution(userId, record, clientIp).catch((err) =>
        this.logger.error({ err }, "Failed to log command"),
      );
    }

    // Trigger progress save if needed
    if (ledger.success && charged.some((r) => this.shouldTriggerSave(r.command))) {
      this.progressService.saveOnEvent(userId, "command_executed");
    }
  }

  /**
   * A pipeline's checks before any stage runs (Phase 9 step 5), changing
   * nothing: a file system to run in; the `>`/`>>` target — an existing file
   * writable, a missing one creatable — so a target the player cannot write
   * refuses the line BEFORE any command runs, as a shell refuses it; then `<
   * path`, read through the same read `cat` makes (permission, redaction,
   * censorship), earning what naming a file earns. The target goes first so
   * that a refused line has earned nothing (fourth review 2026-12-25).
   * A refusal here means no command ran: executeCommand gives back the
   * slots and logs nothing.
   */
  private async preparePipeline(
    plan: PipelinePlan,
    context: CommandContext,
  ): Promise<{ ok: true; line: PreparedLine } | { ok: false; refusal: CommandResult }> {
    const refuse = (message: string) => ({ ok: false as const, refusal: refusal(message) });
    const fsServerId = getServerId(context);
    if (!fsServerId) return refuse("No file system context available");
    const fs = playerShellFs(context, fsServerId, getSession(context)?.currentDirectory || "/");
    const target = plan.stdout ? fs.resolve(plan.stdout.path) : null;
    if (plan.stdout && target) {
      const unwritable = await this.checkRedirectTarget(context, fsServerId, target, plan.stdout.append);
      if (unwritable) return refuse(`${plan.stdout.path}: ${unwritable}`);
    }
    let stdin: PipeText | null = null;
    if (plan.stdinPath !== undefined) {
      const read = await fs.readText(fs.resolve(plan.stdinPath));
      if (!read.ok) return refuse(`${plan.stdinPath}: ${read.message}`);
      stdin = fileToPipe(read.value);
    }
    return { ok: true, line: { fsServerId, fs, stdin, target } };
  }

  /**
   * Run a pipeline, or one command with a redirect (Phase 9 step 5;
   * shell/pipeline.ts holds the executor and what goes where).
   *
   * Files: preparePipeline has checked the `>`/`>>` target and read `<`
   * before this runs. Only then do the stages run; the last stage's
   * stdout is written at the end (`>` replaces the text, `>>` appends; a
   * missing file is created then, empty output included), and the screen
   * gets stderr and the notices.
   *
   * Deliberate differences from bash, all "a refusal changes nothing": a
   * line a stage refused (background, minigame), or whose last command did
   * not finish (the time limit cut it off, it threw) or was a game command
   * that returned an error, writes nothing and creates nothing (a text
   * command's non-zero exit still writes: `grep` exits 1 for no match); and
   * `>` truncates at the end, not before the run, so `cat f > f` leaves f as
   * it was instead of emptying it.
   *
   * Legacy stages run captured (shell/captured.ts): background commands and
   * minigames refuse there, and the refusal replaces whatever the command
   * returned, so its own wording ("Insufficient resources: …") never shows.
   */
  private async executePipeline(
    plan: PipelinePlan,
    records: Command[],
    context: CommandContext,
    line: PreparedLine,
    /** Hears each stage start: `n` commands have run (settleLine charges them, even if this throws later). */
    onRan: (n: number) => void,
  ): Promise<CommandResult> {
    const { fsServerId, fs, stdin, target } = line;
    let refusedLine = false;

    const stages: PipelineStage[] = records.map((record, i) => {
      const stdoutCaptured = i < records.length - 1 || plan.stdout !== undefined;
      const stream = TEXT_COMMANDS[record.command];
      if (stream) return { kind: "stream", name: record.command, cmd: stream, argv: record.args };
      const module = this.commandMap.get(record.command)!;
      return {
        kind: "legacy",
        name: record.command,
        run: async () => {
          const { value, refused } = await runCaptured(() => module.execute(record, context), { stdoutCaptured });
          if (!refused) return value;
          refusedLine = true;
          return refusal(capturedRefusalMessage(record.command, refused));
        },
      };
    });

    const outcome = await runPipeline(stages, {
      stdin,
      fs,
      timeLimitMs: this.pipelineTimeLimitMs,
      stopAfter: () => refusedLine,
      onStageStart: (i) => onRan(i + 1),
      onStageError: (command, err) => this.logger.error({ err, command }, "Pipeline stage threw"),
    });
    let exitCode = outcome.exitCode;
    const screen = new ScreenCollector();
    for (const { line, err } of outcome.screen) {
      if (err) screen.err.write(line);
      else if (!plan.stdout) screen.out.write(line);
    }
    if (plan.stdout && target && !refusedLine && (!outcome.lastCompleted || outcome.lastFailed)) {
      // The last command did not finish (stopped before it or mid-output by
      // the time limit, or it threw) or returned an error: what arrived is
      // not the line's output, so the file is left as it was. A legacy
      // command that returned past the limit HAS finished, and is written.
      const why = outcome.timeoutNotice !== null ? "the line was stopped" : "the last command failed";
      screen.err.write(`${plan.stdout.path}: not written — ${why}`);
    } else if (plan.stdout && target && !refusedLine) {
      if (outcome.stdoutCut) screen.err.write(pipeCutMessage(records[records.length - 1]!.command));
      // `>` writes even nothing (it empties the file); `>>` of nothing changes
      // an existing file not at all. Either creates a missing one.
      const failed = await this.writeRedirect(context, fsServerId, target, pipeToFile(outcome.stdout), plan.stdout.append);
      if (failed) {
        screen.err.write(`${plan.stdout.path}: ${failed}`);
        exitCode = 1;
      }
    }
    const { output, stderrLines } = screen.finish(outcome.timeoutNotice);
    const notices = outcome.notices.join("") + (await censoredNotices(context, fsServerId, fs.notices()));
    // How to render the output applies to output on the screen only.
    const { renderMode, ...extras } = outcome.extras;
    const result: CommandResult = {
      success: exitCode === 0,
      exitCode,
      output: output + notices,
      stderrLines,
      ...(outcome.data ? { data: outcome.data } : {}),
      ...extras,
      ...(renderMode !== undefined && !plan.stdout ? { renderMode } : {}),
      timestamp: new Date(),
    };
    return result;
  }

  /**
   * Check a redirect's target before anything runs, changing nothing: an
   * existing file must take the write (appending nothing is a pure check —
   * fileService.updateFileContent; it refuses `>>` into an encrypted file), a
   * missing one must be creatable (fileService.checkCreatable — creating it
   * here fired the create's audit row and "upload" objective for lines then
   * refused). Returns why it cannot be written, or null.
   */
  private async checkRedirectTarget(
    context: CommandContext,
    serverId: string,
    path: string,
    append: boolean,
  ): Promise<string | null> {
    const files = context.fileService;
    const check = await files.updateFileContent(serverId, context.userId, path, "", true);
    // `>` overwrites an encrypted file (as `write` does); only `>>` needs its key.
    if (check.success || (!append && check.error === "ENCRYPTED_APPEND_NOT_SUPPORTED")) return null;
    if (check.error !== "NOT_FOUND") return check.message;
    const creatable = await files.checkCreatable(serverId, context.userId, path);
    // Another command created it in between: that file is the target now.
    return creatable.success || creatable.error === "FILE_EXISTS" ? null : creatable.message;
  }

  /**
   * Write a redirect's text: overwrite (`>`) or append (`>>`), creating the
   * file when it does not exist — through fileService, so the write
   * permission, breach-lock and size checks apply as they do to `touch`.
   * Returns the reason it failed, or null.
   */
  private async writeRedirect(
    context: CommandContext,
    serverId: string,
    path: string,
    text: string,
    append: boolean,
  ): Promise<string | null> {
    const files = context.fileService;
    let r = await files.updateFileContent(serverId, context.userId, path, text, append);
    if (!r.success && r.error === "NOT_FOUND") {
      r = await files.createFile(serverId, context.userId, path, text, false);
      // Another command created it in between: write into that one.
      if (!r.success && r.error === "FILE_EXISTS") {
        r = await files.updateFileContent(serverId, context.userId, path, text, append);
      }
    }
    return r.success ? null : r.message;
  }

  // ==================== UTILITY METHODS ====================

  private generateCommandId(): string {
    return `cmd_${Date.now()}_${Math.random().toString(36).slice(2, 11)}`;
  }

  private addToHistory(userId: string, command: Command): void {
    const history = this.commandHistory.get(userId) || [];
    history.push(command);

    // Keep last 100 commands per user
    if (history.length > 100) {
      history.shift();
    }

    this.commandHistory.set(userId, history);
  }

  private shouldTriggerSave(command: string): boolean {
    // Commands that should trigger immediate progress save
    const saveTriggers = new Set([
      "hack",
      "crack",
      "exploit",
      "mission",
      "upgrade",
      "purchase",
    ]);
    return saveTriggers.has(command);
  }

  private async logCommandExecution(
    userId: string,
    command: Command,
    clientIp: string | undefined,
  ): Promise<void> {
    await safeExecute({
      fn: () => db.client.auditLog.create({
        data: {
          userId,
          action: `command:${command.command}`,
          resource: command.serverId || "local",
          // The CALLER's address. This held `command.serverId` — the processor
          // was never given an IP (fixed 2026-12-22). Null when not known
          // (an in-process caller), never a server id.
          ipAddress: clientIp ?? null,
          timestamp: new Date(),
        },
      }),
      context: "Log command execution",
      logger: this.logger,
      silent: true,
    })();
  }

  // ==================== ADMIN/DEBUG METHODS ====================

  public getStats(): object {
    return {
      totalCommands: Array.from(this.commandHistory.values()).reduce(
        (sum, hist) => sum + hist.length,
        0,
      ),
      activeUsers: this.commandHistory.size,
      rateLimitEntries: this.rateLimitMap.size,
    };
  }

  public clearHistory(userId?: string): void {
    if (userId) {
      this.commandHistory.delete(userId);
      this.rateLimitMap.delete(userId); // Clean up rate limit entry too
    } else {
      this.commandHistory.clear();
      this.rateLimitMap.clear();
    }
  }

  public clearRateLimit(userId?: string): void {
    if (userId) {
      this.rateLimitMap.delete(userId);
    } else {
      this.rateLimitMap.clear();
    }
  }

  /** Stop the rate limit cleanup timer (called during shutdown) */
  public stop(): void {
    clearInterval(this.rateLimitCleanupTimer);
  }

  // ==================== PUBLIC QUERY METHODS ====================

  /**
   * Get available commands for a user
   * @param userId - User ID
   * @param category - Optional: filter by category (system, network, hack, file, social, game)
   * @returns Array of command information objects
   */
  private getCategoryFromModule(module?: CommandModule): string {
    return module?.category ?? "other";
  }

  /**
   * Get available commands based on user permissions and context
   * @param userId - User ID
   * @param category - Optional category filter
   * @returns Array of available command objects
   */
  public async getAvailableCommands(
    _userId: string,
    category?: string,
  ): Promise<
    Array<{
      command: string;
      category: string;
      description: string;
      usage: string;
      examples?: string[];
    }>
  > {
    const commands: Array<{
      command: string;
      category: string;
      description: string;
      usage: string;
      examples?: string[];
    }> = [];

    for (const module of this.modules) {
      const moduleCategory = this.getCategoryFromModule(module);

      if (category && moduleCategory !== category) {
        continue;
      }

      const moduleCommands = module.getCommandInfo
        ? module.getCommandInfo()
        : [];
      commands.push(...moduleCommands);
    }

    return commands;
  }

  /**
   * Get autocomplete suggestions for partial input
   * @param userId - User ID
   * @param input - Partial command input
   * @param cursorPosition - Optional: cursor position in input
   * @returns Array of matching command suggestions
   */
  public async getAutocompleteSuggestions(
    _userId: string,
    input: string,
    cursorPosition?: number,
  ): Promise<string[]> {
    if (!input || input.trim().length === 0) {
      return [];
    }

    // Get the word being typed (up to cursor if provided)
    const text =
      cursorPosition !== undefined ? input.slice(0, cursorPosition) : input;
    const words = text.trim().split(/\s+/);
    const currentWord = words[words.length - 1]?.toLowerCase() || "";

    // If it's the first word, suggest commands
    if (words.length <= 1 || text.trim() === currentWord) {
      const allCommands = Array.from(this.commandMap.keys());

      return allCommands
        .filter((cmd) => cmd.startsWith(currentWord))
        .sort()
        .slice(0, 10); // Limit to 10 suggestions
    }

    return [];
  }
}

export default CommandProcessor;
