/**
 * Phase 9 — tab completion for command ARGUMENTS (SHELL_DESIGN.md §11 step 3).
 *
 * The client completes command names itself (it holds the list); everything
 * after the command word comes here, because only the server knows the
 * player's filesystem, the hosts they have found, their processes and their
 * inventory. Socket event `shell:complete` (sockets/handlers.ts).
 *
 * The rule for every kind: complete only what the player could already see
 * by running the obvious command — `ls -a` for paths (same listDirectory
 * call, same hidden-file rule), the hosts they have discovered or been on for IPs,
 * `ps` for PIDs, `shop` / `inventory` for items. Completion is never a free
 * scan.
 */
import { cursorContext, type CursorContext } from "../../../shared/shell";
import type { CompletionCandidate, CompletionReply } from "../../../shared/types/socketEvents";
import { resolvePath } from "./commandModules/helpers";
import type { FileService } from "./fileService";
import type GameStateManager from "./gameStateManager";
import type { NetworkTopologyService } from "./networkTopologyService";
import type MemoryService from "./memoryService";
import type ShopService from "./shopService";
import { getopt } from "./shell/getopt";
import { TEXT_OPTIONS } from "./shell/textUtils";

export type ArgKind = "path" | "dir" | "ip" | "pid" | "shop_item" | "owned_item";

/**
 * What each argument of a command is. A single kind covers every positional;
 * an array is by position (a hole: nothing to complete there); `{ from, kind }`
 * is that kind from position `from` on (`grep PATTERN FILE...`). Commands that
 * are not listed complete nothing — better silence than a wrong guess.
 */
export type ArgSpec = ArgKind | Array<ArgKind | undefined> | { from: number; kind: ArgKind };

export const ARG_KINDS: Record<string, ArgSpec> = {
  // files and directories (systemCommands, fileCommands, hackCommands, fragments)
  ls: "path", cat: "path", rm: "path", cp: "path", mv: "path", touch: "path",
  cd: ["dir"], mkdir: ["dir"], breach: ["dir"], protect: ["dir"],
  write: ["path"], upload: ["path"], download: ["path"], analyze: ["path"],
  encrypt: ["path"], decrypt: ["path"],
  crack: ["path"], "crack.protected": ["path"], "crack.storm": ["path"],
  "collar.shield": ["path"], "fragment.crack": ["path"],
  // text utilities (textCommands). find: only its starting directory — the
  // words after a predicate are globs and types, not paths.
  grep: { from: 1, kind: "path" }, wc: "path", head: "path", tail: "path", sort: "path", uniq: ["path"],
  find: ["dir"],
  // hosts (networkCommands, hackCommands)
  connect: ["ip"], probe: ["ip"], traceroute: ["ip"], hack: ["ip"], exploit: ["ip"],
  backdoor: ["ip"], "backdoor.use": ["ip"], "backdoor.remove": ["ip"], rootkit: ["ip"],
  "security.scan": ["ip"], tap: ["ip"], "tap.remove": ["ip"],
  // processes (processCommands)
  kill: ["pid"], renice: [undefined, "pid"],
  // items (shopCommands)
  buy: ["shop_item"], sell: ["owned_item"], use: ["owned_item"], equip: ["owned_item"], unequip: ["owned_item"],
};

/** At most this many candidates go back; the rest is `truncated`. */
export const MAX_CANDIDATES = 200;

export interface CompletionDeps {
  gameStateManager: Pick<GameStateManager, "getSession">;
  fileService: Pick<FileService, "listDirectory">;
  topology: Pick<NetworkTopologyService, "knownServerIps">;
  memory: Pick<MemoryService, "getGameProcesses">;
  shop: Pick<ShopService, "getAllItems" | "getPlayerInventory">;
}

/**
 * For the commands that do not parse with getopt (`find`'s predicates): the
 * options whose NEXT word is a value — a pattern, a number, a type — never a
 * path. `find -name <Tab>` used to fill in a directory (code review,
 * 2026-12-24). The getopt utilities need no list: their own spec
 * (textUtils.ts TEXT_OPTIONS) answers it, clustered forms included.
 */
export const VALUE_OPTIONS: Record<string, readonly string[]> = {
  find: ["-name", "-iname", "-type", "-maxdepth", "-mindepth"],
};

/**
 * An option that supplies a command's first positional: with `grep -e PAT`
 * there is no PATTERN operand, so the first positional is already a file.
 */
const FIRST_POSITIONAL_OPTION: Partial<Record<keyof typeof TEXT_OPTIONS, string>> = { grep: "e" };

/**
 * Which positional the cursor's word is, or null when it is an option's value
 * instead. A getopt utility's words are parsed with its own spec: counting
 * every non-flag word missed `sort -rk <Tab>` (a key, not a file) and
 * `grep -epat <Tab>` (a file, not the pattern) (code review, 2026-12-24).
 */
function positionalAt(ctx: CursorContext): number | null {
  const command = ctx.command!;
  if (Object.hasOwn(TEXT_OPTIONS, command)) {
    const name = command as keyof typeof TEXT_OPTIONS;
    const o = getopt(ctx.args, TEXT_OPTIONS[name]);
    if (o.pending !== undefined) return null;
    if (o.error === undefined) {
      const option = FIRST_POSITIONAL_OPTION[name];
      return o.positionals.length + (option !== undefined && o.all.has(option) ? 1 : 0);
    }
    // An option the command does not have: the line fails as typed, so fall
    // back to the plain count rather than complete nothing.
  }
  // After `--` the previous word is an operand too, not an option (code review, 2026-12-24).
  if (!ctx.afterDashes && ctx.prevWord !== null && VALUE_OPTIONS[command]?.includes(ctx.prevWord)) return null;
  return ctx.argIndex;
}

/** The kind of the argument the cursor is on, or null when there is nothing to complete. */
export function argKindAt(ctx: CursorContext): ArgKind | null {
  if (ctx.redirect) return "path";
  if (!ctx.command || ctx.argIndex < 0) return null;
  const spec = ARG_KINDS[ctx.command];
  if (!spec) return null;
  const index = positionalAt(ctx);
  if (index === null) return null;
  if (typeof spec === "string") return spec;
  if (Array.isArray(spec)) return spec[index] ?? null;
  return index >= spec.from ? spec.kind : null;
}

const EMPTY = (ctx: CursorContext | null, cursor: number): CompletionReply =>
  ({ from: ctx?.word.from ?? cursor, to: ctx?.word.to ?? cursor, openQuote: ctx?.word.openQuote ?? null, candidates: [] });

export async function completeLine(deps: CompletionDeps, userId: string, line: string, cursor: number): Promise<CompletionReply> {
  const ctx = cursorContext(line, cursor);
  const kind = ctx ? argKindAt(ctx) : null;
  if (!ctx || !kind) return EMPTY(ctx, cursor);

  const prefix = ctx.word.text;
  let all: CompletionCandidate[];
  switch (kind) {
    case "path":
    case "dir":
      all = await completePath(deps, userId, prefix, kind === "dir");
      break;
    case "ip": {
      const ips = await deps.topology.knownServerIps(userId);
      if (ctx.command === "connect") ips.push("home");
      all = ips.filter((ip) => ip.startsWith(prefix)).map((value) => ({ value }));
      break;
    }
    case "pid":
      all = deps.memory.getGameProcesses(userId).map((p) => ({ value: String(p.pid) })).filter((c) => c.value.startsWith(prefix));
      break;
    case "shop_item":
      all = deps.shop.getAllItems().map((i) => ({ value: i.id })).filter((c) => c.value.startsWith(prefix));
      break;
    case "owned_item":
      all = (await deps.shop.getPlayerInventory(userId)).map((i) => ({ value: i.itemId })).filter((c) => c.value.startsWith(prefix));
      break;
  }

  const unique = [...new Map(all.map((c) => [c.value, c])).values()].sort((a, b) => a.value.localeCompare(b.value));
  return {
    from: ctx.word.from,
    to: ctx.word.to,
    openQuote: ctx.word.openQuote,
    candidates: unique.slice(0, MAX_CANDIDATES),
    ...(unique.length > MAX_CANDIDATES ? { truncated: true } : {}),
  };
}

/**
 * Entries of the directory the word names, through the SAME listDirectory
 * call `ls -a` makes (permission-checked; a hidden entry only once a sweep
 * revealed it to this player). A revealed entry whose name starts with a dot
 * waits for the word to start with one, as every shell does with dotfiles;
 * one without a dot (a dungeon's `trace_0.dat`) completes like any file. Hidden
 * in this game is a flag, not a dot name: asking for revealed entries only
 * when the word began with "." never completed those (maintainer's decision
 * A, code review 2026-12-24).
 */
async function completePath(deps: CompletionDeps, userId: string, word: string, dirsOnly: boolean): Promise<CompletionCandidate[]> {
  const session = deps.gameStateManager.getSession(userId);
  const serverId = session?.currentServerId || session?.homeServerId;
  if (!session || !serverId) return [];
  const currentDir = session.currentDirectory || "/";

  const slash = word.lastIndexOf("/");
  const dirPart = slash === -1 ? "" : word.slice(0, slash + 1);
  const base = word.slice(slash + 1);
  const dir = dirPart === "" ? currentDir : resolvePath(dirPart, currentDir);

  const listed = await deps.fileService.listDirectory(serverId, userId, dir, "revealed");
  if (!listed.success) return [];
  const entries = ((listed.data as { entries?: Array<{ name: string; type: string; isHidden?: boolean }> } | undefined)?.entries) ?? [];
  const dotWord = base.startsWith(".");
  return entries
    .filter((e) => !(e.isHidden && e.name.startsWith(".") && !dotWord))
    .filter((e) => e.name.startsWith(base) && (!dirsOnly || e.type === "directory"))
    .map((e) => (e.type === "directory" ? { value: `${dirPart}${e.name}/`, dir: true } : { value: `${dirPart}${e.name}` }));
}
