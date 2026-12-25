/**
 * How a file's content reaches a player's screen — one implementation, shared
 * by `cat` and the Phase 9 text utilities, so that none of them can show more
 * than another.
 *
 * Two transforms sit between `fileService.readFile` and the screen, and both
 * live in the command layer rather than in readFile:
 *   - redaction (contentRedaction.ts): garbles AIDA mentions, addresses and
 *     classified terms off the player's home server, revealing more with
 *     cryptography skill;
 *   - censorship (censorshipService): faction-server rules, FAIL CLOSED.
 *
 * Before step 4 they were inline in `cat`. A `grep` or `head` that read through
 * readFile alone would have handed over exactly what they withhold — and,
 * worse, `grep -c` / `grep -l` would answer questions about the redacted text
 * even without printing it. Utilities match against the transformed text.
 */
import { redactSensitiveContent } from "../../utils/contentRedaction";
import logger from "../../logger";
import type { CommandContext } from "./interface";
import { getSession, resolvePath } from "./helpers";
import { darknetDiscovery, darknetDungeons, fragments } from "./deps";
import { VAULT_PAYLOAD_FILENAME, AIDA_FILE_PREFIX } from "../../config/gameBalance";
import type { FsResult, ShellFs } from "../shell/stream";
import type { CommandResult } from "../../../../shared/types";

/** What `cat` shows when the censorship filter cannot run (A9: fail closed). */
export const CENSOR_UNAVAILABLE = "Unable to verify file contents right now. Try again shortly.";

/**
 * A redactor for this player on this server. Off the home server it garbles,
 * using the player's cryptography skill — read once, on first use, so a
 * multi-file command does not re-read it per file.
 */
export function viewerRedactor(context: CommandContext, serverId: string): (text: string) => Promise<string> {
  const isHomeServer = serverId === getSession(context)?.homeServerId;
  let skill: Promise<number> | null = null;
  const cryptoSkill = async (): Promise<number> => {
    try {
      const progress = await context.playerProgress.get(context.userId);
      return progress?.cryptography ?? 0;
    } catch (err) {
      logger.warn({ err }, "fileView.viewerRedactor: crypto skill read failed, redacting at skill 0");
      return 0;
    }
  };
  return async (text) => {
    if (isHomeServer) return text;
    skill ??= cryptoSkill();
    return redactSensitiveContent(text, { skipRedaction: false, cryptoSkill: await skill });
  };
}

/** Censorship filter for text shown on this server. THROWS when the filter cannot run. */
export async function censorForViewer(context: CommandContext, serverId: string, text: string): Promise<string> {
  const { filterContentOrThrow } = await import("../censorshipService");
  return filterContentOrThrow(text, { userId: context.userId, serverId });
}

/** Shown in place of reward notices the censorship filter could not check. */
export const NOTICES_WITHHELD = "\n[!] Rewards were granted, but their notices could not be verified for display right now.\n";

/**
 * Reward notices (fileReadRewards), censored for display. By the time they
 * exist the rewards are granted — every reader censors the file's own text
 * FIRST, so a filter that is down earns nothing — and a failure here can only
 * be the filter dropping out in between. It withholds the notices and says
 * so; it never takes the command's output with it. Before, a failure here
 * replaced everything with CENSOR_UNAVAILABLE: a conquered vault, its box
 * never shown, and a multi-file grep's other results thrown away (code
 * review, 2026-12-24).
 */
export async function censoredNotices(context: CommandContext, serverId: string, notices: string[]): Promise<string> {
  if (notices.length === 0) return "";
  try {
    return await censorForViewer(context, serverId, notices.join(""));
  } catch (err) {
    logger.warn({ err, userId: context.userId, serverId }, "fileView: censorship filter unavailable, withholding reward notices");
    return NOTICES_WITHHELD;
  }
}

/**
 * What reading a file EARNS, beyond its text: vault conquest, `.aida` DarkNet
 * discovery, this server's key fragment, and the CREDENTIALS DETECTED hint.
 * Each entry is the exact text `cat` appends after the content (leading
 * newlines included), in `cat`'s order. Any command that reads a file earns
 * the same — "if head and cat do the same work they should get the same
 * result" (maintainer, 2026-12-24). Before that these lived inline in `cat`
 * and only `cat` fired them.
 *
 * `rawContent` is the file as stored (the key scan reads that, not the
 * redacted view). `once`, when given, makes the per-SERVER fragment check run
 * once for all the files one command reads.
 *
 * The triggers key on the file's NAME — its basename. They used to compare the
 * argument as typed, so `cat /vault_payload.enc` or `cat ./.aida_x` read the
 * file and never fired (found 2026-12-24).
 */
export async function fileReadRewards(
  context: CommandContext,
  serverId: string,
  filePath: string,
  rawContent: string,
  once?: { fragmentChecked?: boolean },
): Promise<string[]> {
  const out: string[] = [];
  const baseName = filePath.slice(filePath.lastIndexOf("/") + 1);

  // DarkNet vault conquest: reading vault payload triggers reward
  if (baseName === VAULT_PAYLOAD_FILENAME) {
    try {
      const conquest = await darknetDungeons().conquerVault(context.userId, serverId);
      if (conquest.conquered && conquest.reward) {
        const rewardLines = [
          "",
          "╔══════════════════════════════════════════╗",
          "║        ⚡ VAULT CONQUERED ⚡             ║",
          "╠══════════════════════════════════════════╣",
          `║  Reward: ${String(conquest.reward.type).replace(/_/g, " ").toUpperCase().padEnd(30)}║`,
          "║                                          ║",
          "║  The signal shifts. This network will    ║",
          "║  collapse. A new path will emerge...     ║",
          "║                                          ║",
          "║           — The Architect                ║",
          "╚══════════════════════════════════════════╝",
        ];
        out.push("\n" + rewardLines.join("\n"));
      }
    } catch (err) {
      // Never fails the read — but a failure is logged, not hidden.
      logger.warn({ err, userId: context.userId }, "fileReadRewards: dungeon reward check failed");
    }
  }

  // DarkNet discovery: reading AIDA-related files triggers discovery check
  if (baseName.startsWith(AIDA_FILE_PREFIX) || baseName.endsWith(AIDA_FILE_PREFIX)) {
    try {
      const discovered = await darknetDiscovery().checkDiscoveryTrigger(context.userId, {
        type: "hidden_file",
        metadata: { filename: baseName, serverId },
      });
      if (discovered) {
        out.push("\n\n[SYSTEM] Something shifted in the network. A new faction has appeared in your faction list...");
      }
    } catch (err) {
      logger.warn({ err, userId: context.userId }, "fileReadRewards: darknet discovery check failed");
    }
  }

  // Key fragment discovery: check if this server contains a fragment
  if (!once?.fragmentChecked) {
    if (once) once.fragmentChecked = true;
    try {
      const fragmentResult = await fragments().checkServerFragment(context.userId, serverId);
      if (fragmentResult.claimed && fragmentResult.fragment) {
        const frag = fragmentResult.fragment;
        out.push(
          "\n\n" +
            "╔══════════════════════════════════════════╗\n" +
            "║       ◆ FRAGMENT CLAIMED ◆              ║\n" +
            "╠══════════════════════════════════════════╣\n" +
            `║  ${String(frag.name).padEnd(38)}║\n` +
            `║  Type: ${String(frag.keyType).toUpperCase().padEnd(33)}║\n` +
            "║                                          ║\n" +
            "║  You now hold this piece of AIDA.        ║\n" +
            "║  Use 'fragments' to view your holdings.  ║\n" +
            "╚══════════════════════════════════════════╝",
        );
      } else if (!fragmentResult.claimed && fragmentResult.currentHolder) {
        out.push(
          "\n\n[INTEL] This server contains an AIDA fragment, but it is already held by " +
            fragmentResult.currentHolder +
            ". Hack their home server to steal it, or negotiate a trade.",
        );
      }
    } catch (err) {
      logger.warn({ err, userId: context.userId }, "fileReadRewards: fragment discovery check failed");
    }
  }

  // Access key hint: tell the player this file contains credentials
  try {
    const keyServers = await context.fileService.scanForAccessKeys(rawContent, serverId);
    if (keyServers.length > 0) {
      const serverList = keyServers.join(", ");
      out.push(
        "\n\n" +
          "┌──────────────────────────────────────────┐\n" +
          "│  [!] CREDENTIALS DETECTED                │\n" +
          "│                                          │\n" +
          `│  This file contains access keys for:     │\n` +
          `│    ${serverList.padEnd(38)}│\n` +
          "│                                          │\n" +
          "│  Use 'download " + baseName.padEnd(25, " ") + "' │\n" +
          "│  to save and unlock access.              │\n" +
          "└──────────────────────────────────────────┘",
      );
    }
  } catch (err) {
    logger.warn({ err, userId: context.userId }, "fileReadRewards: access key scan failed");
  }

  return out;
}

/** fileService error codes → the wording a shell uses. */
const SHELL_MESSAGE: Record<string, string> = {
  NOT_FOUND: "No such file or directory",
  PERMISSION_DENIED: "Permission denied",
  IS_DIRECTORY: "Is a directory",
  NOT_DIRECTORY: "Not a directory",
};

function failure(r: { message: string; error?: string }): FsResult<never> {
  return {
    ok: false,
    message: (r.error && SHELL_MESSAGE[r.error]) || r.message,
    ...(r.error ? { code: r.error } : {}),
  };
}

/** A ShellFs that also collects what its reads earned (see fileReadRewards). */
export interface PlayerShellFs extends ShellFs {
  /** The reward notices earned so far, each once, in the order earned. */
  notices(): string[];
}

/**
 * The player's filesystem as the text utilities see it: the server they are
 * on, relative paths against their session's cwd (never a terminal's own —
 * `cd` does not maintain that), every read through readFile + redaction +
 * censorship + fileReadRewards, every listing through listDirectory.
 *
 * Reward notices are NOT part of the text a read returns: `grep` must not
 * match a CREDENTIALS box, nor `wc` count it. They are collected here and
 * shown after the command's output — where `cat` shows them.
 */
export function playerShellFs(context: CommandContext, serverId: string, cwd: string): PlayerShellFs {
  const redact = viewerRedactor(context, serverId);
  const fs = context.fileService;
  const earned: string[] = [];
  const once = { fragmentChecked: false };
  return {
    notices: () => [...earned],
    resolve: (word) => resolvePath(word, cwd),

    async readText(path, opts) {
      // A file `grep -r` walked into was not aimed at: no rewards, no read
      // objective (decision A, code review 2026-12-24). `grep -r zzz /` on a
      // vault server conquered the vault without the payload ever being opened.
      const walked = opts?.walked === true;
      // Earns nothing yet: the file may still be withheld below.
      const r = await fs.readFile(serverId, context.userId, path, undefined, { earns: false });
      if (!r.success) return failure(r);
      const raw = String(r.data?.content ?? "");
      // Censored BEFORE anything is earned: a filter that is down withholds
      // the file and grants nothing (it conquered the vault and then hid the
      // box, code review 2026-12-24).
      let value: string;
      try {
        value = await censorForViewer(context, serverId, await redact(raw));
      } catch (err) {
        logger.warn({ err, userId: context.userId, serverId }, "fileView: censorship filter unavailable, withholding file");
        return { ok: false, message: CENSOR_UNAVAILABLE, code: "CENSOR_UNAVAILABLE" };
      }
      if (!walked) {
        // Shown, so read: the stat, "read this file" objectives, discovery.
        if (r.data?.credit) await fs.creditRead(context.userId, serverId, r.data.credit);
        for (const n of await fileReadRewards(context, serverId, path, raw, once)) {
          if (!earned.includes(n)) earned.push(n);
        }
      }
      return { ok: true, value };
    },

    async list(path) {
      // `find` and `grep -r` see what `ls -a` sees: a hidden entry only if this
      // player created it or a sweep revealed it (strict A). They listed every
      // hidden file before.
      const r = await fs.listDirectory(serverId, context.userId, path, "revealed");
      if (!r.success) return failure(r);
      const entries = (r.data?.entries ?? []) as Array<{ name: string; type: "file" | "directory" }>;
      return { ok: true, value: entries.map((e) => ({ name: e.name, type: e.type })) };
    },

    async stat(path) {
      const r = await fs.statPath(serverId, context.userId, path);
      if (!r.success) return failure(r);
      return { ok: true, value: { isDirectory: Boolean(r.data?.isDirectory) } };
    },
  };
}

/**
 * A module's result as the screen gets it: `notices` (what a read earned)
 * after the output, a file's final newline dropped, and the
 * server-internal fields gone. The pipeline
 * executor keeps notices out of pipes and files; a command run on its own
 * shows them right after its output, as before step 5.
 */
export function foldNotices(result: CommandResult): CommandResult {
  const { notices, exactOutput, ...rest } = result;
  if (!notices && !exactOutput) return rest;
  let output = Array.isArray(rest.output) ? rest.output.join("\n") : String(rest.output ?? "");
  // A file's final newline ends its last line; on the screen it is not one
  // more, empty line — a terminal shows `cat` of "a\n" as one row. (Files
  // `>` writes end in one, so every one of them showed a blank row.)
  if (exactOutput && output.endsWith("\n")) output = output.slice(0, -1);
  return { ...rest, output: output + (notices ?? "") };
}
