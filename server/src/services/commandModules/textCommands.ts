/**
 * Phase 9 step 4 — `grep`, `wc`, `head`, `tail`, `sort`, `uniq`, `find`.
 *
 * The commands themselves are stream commands (shell/textUtils.ts). This
 * module is their bridge to today's one-command-one-result protocol: it builds
 * the player's filesystem view (fileView.ts — the same read path as `cat`) and
 * runs the command standalone. Step 5's pipeline executor will call the same
 * `StreamCommand.run` with a real stdin instead.
 */
import type { Command, CommandResult } from "../../../../shared/types";
import type { CommandContext, CommandInfo, CommandModule } from "./interface";
import { errorResult, getServerId, getSession } from "./helpers";
import { CENSOR_UNAVAILABLE, censorForViewer, playerShellFs } from "./fileView";
import { runStandalone } from "../shell/stream";
import { TEXT_COMMANDS, TEXT_COMMAND_USAGE } from "../shell/textUtils";

const INFO: Record<string, { description: string; examples: string[] }> = {
  grep: {
    description: "Search files for lines matching a pattern",
    examples: ["grep password notes.txt", "grep -in 'root|admin' /etc/passwd", "grep -rl key /var/log"],
  },
  wc: { description: "Count lines, words and characters", examples: ["wc notes.txt", "wc -l /var/log/auth.log"] },
  head: { description: "Show the first lines of a file", examples: ["head /var/log/auth.log", "head -n 3 notes.txt"] },
  tail: { description: "Show the last lines of a file", examples: ["tail /var/log/auth.log", "tail -n +20 notes.txt"] },
  sort: { description: "Sort the lines of files", examples: ["sort users.txt", "sort -rn -k 2 scores.txt"] },
  uniq: { description: "Collapse repeated adjacent lines", examples: ["uniq access.log", "uniq -c access.log"] },
  find: {
    description: "Walk a directory tree, listing paths that match",
    examples: ["find /var -name '*.log'", "find . -type d", "find / -iname '*key*' -maxdepth 3"],
  },
};

export class TextCommandsModule implements CommandModule {
  public category = "text";
  public commands: Set<string> = new Set(Object.keys(TEXT_COMMANDS));

  public async execute(command: Command, context: CommandContext): Promise<CommandResult> {
    const cmd = TEXT_COMMANDS[command.command];
    if (!cmd) return errorResult(`Text command not implemented: ${command.command}`);
    const serverId = getServerId(context);
    if (!serverId) return errorResult("No file system context available");
    const cwd = getSession(context)?.currentDirectory || "/";
    const fs = playerShellFs(context, serverId, cwd);
    const result = await runStandalone(cmd, command.args, fs);
    // What the reads earned (vault, fragment, credentials …) follows the
    // output, as it follows `cat`'s — censored as `cat` censors it. In a
    // pipeline (step 5) this belongs on the terminal, not in the pipe.
    const notices = fs.notices();
    if (notices.length === 0) return result;
    try {
      const shown = await censorForViewer(context, serverId, notices.join(""));
      return { ...result, output: String(result.output) + shown };
    } catch {
      return errorResult(CENSOR_UNAVAILABLE);
    }
  }

  public getCommandInfo(): CommandInfo[] {
    return Object.keys(TEXT_COMMANDS).map((name) => ({
      command: name,
      category: "text",
      description: INFO[name]!.description,
      usage: TEXT_COMMAND_USAGE[name]!.replace(/^usage: /, ""),
      examples: INFO[name]!.examples,
    }));
  }
}
