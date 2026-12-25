/**
 * Phase 9 step 4 — the text utilities: grep, wc, head, tail, sort, uniq, find
 * (SHELL_DESIGN.md §6.1, §11).
 *
 * Stream-aware from birth: each reads its input as an async stream of lines —
 * a file operand, or `stdin` when a pipe feeds it — and writes lines
 * to `io.stdout`. Nothing here touches the database or a CommandContext; files
 * come only through `io.fs`, whose implementation (commandModules/fileView.ts)
 * is the same permission-checked, redacted read `cat` makes. So a utility can
 * never show a player more than `cat` would.
 *
 * Exit codes follow GNU: 0 ok, 1 failure (grep: no match), 2 trouble (grep).
 */
import { globMatch } from "../../../../shared/shell";
import { getopt, type GetoptSpec } from "./getopt";
import { BudgetExceeded, compilePattern, Paused, PatternError, type Budget, type Matcher } from "./safeRegex";
import { EXIT_INTERRUPTED, type FsEntry, type ShellIO, type StreamCommand } from "./stream";

/** Files one `grep -r` reads before it stops (each is a full permission-checked read). */
export const GREP_MAX_FILES = 200;
/** Directories one `find` / `grep -r` lists before it stops. */
export const WALK_MAX_DIRS = 200;
/** `sort` holds its whole input; past this it refuses rather than grow without bound. */
export const SORT_MAX_LINES = 50_000;
/**
 * Matcher steps one `grep` may spend in total (see safeRegex.ts). Sized by
 * time: a step costs ~80 ns at worst (measured 2026-12-24), so this is ~0.4 s
 * of CPU, spent in SLICE_STEPS pieces with the event loop free between them.
 * It was 20M — ~2 s, held in one piece on a single long line.
 */
export const MATCH_BUDGET = 5_000_000;
/**
 * Each getopt utility's options — read by the utility itself and by Tab
 * completion (shellCompletion.ts), so completion knows `sort -rk <Tab>` wants
 * a key and `grep -epat <Tab>` a file from the same rules the command runs by.
 * A separate list of value options in completion missed every clustered form
 * (code review, 2026-12-24). `find` parses predicates, not getopt.
 */
export const TEXT_OPTIONS = {
  grep: { flags: "icvnlLrRwFEsHhq", values: "e" },
  wc: { flags: "lwcm" },
  head: { flags: "qv", values: "n", numeric: "n" },
  tail: { flags: "qv", values: "n", numeric: "n" },
  sort: { flags: "rnuf", values: "kt" },
  uniq: { flags: "cdui" },
} as const satisfies Record<string, GetoptSpec>;
/** Lines between event-loop yields while iterating a file. */
const YIELD_EVERY = 500;

class Interrupted extends Error {}

/** A file's lines. A final newline ends the last line rather than starting an empty one. */
export function splitLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split(/\r?\n/);
  if (lines[lines.length - 1] === "") lines.pop();
  return lines;
}

async function* iterate(lines: string[], io: ShellIO): AsyncGenerator<string> {
  for (let i = 0; i < lines.length; i++) {
    if (i > 0 && i % YIELD_EVERY === 0) await new Promise((r) => setImmediate(r));
    if (io.signal.aborted) throw new Interrupted();
    yield lines[i]!;
  }
}

function usage(io: ShellIO, cmd: string, message: string | null, text: string, code = 1): number {
  if (message) io.stderr.write(`${cmd}: ${message}`);
  io.stderr.write(text);
  return code;
}

/** The operands a command reads: its file arguments, or stdin when there are none. */
function operands(io: ShellIO, files: string[]): string[] | null {
  if (files.length > 0) return files;
  return io.stdin ? ["-"] : null;
}

/**
 * Open one operand for reading. On failure writes `cmd: name: reason` to
 * stderr and returns null. `-` is stdin. `terminators`: each line keeps its
 * own ending exactly as stored — `\n`, `\r\n`, or none on a last line without
 * one — for `wc`, which counts characters (a line from stdin is a whole
 * written line, so it ends in `\n`, unless stdin carries a file's exact text:
 * `Stdin.exact`). Everyone else gets the lines as the
 * player sees them. Charging every line one newline overcounted a file
 * without a final one, and splitting on `\r?\n` lost a CRLF file's `\r`
 * (code review, 2026-12-24).
 */
async function open(io: ShellIO, cmd: string, operand: string, opts: { terminators?: boolean } = {}): Promise<AsyncIterable<string> | null> {
  if (operand === "-") {
    if (io.stdin && opts.terminators) return io.stdin.exact ? io.stdin.exact() : withNewlines(io.stdin);
    if (io.stdin) return io.stdin;
    io.stderr.write(`${cmd}: -: nothing is piped in`);
    return null;
  }
  const r = await io.fs.readText(io.fs.resolve(operand));
  if (!r.ok) {
    io.stderr.write(`${cmd}: ${operand}: ${r.message}`);
    return null;
  }
  if (opts.terminators) return iterate(r.value.match(/[^\n]*\n|[^\n]+$/g) ?? [], io);
  return iterate(splitLines(r.value), io);
}

async function* withNewlines(lines: AsyncIterable<string>): AsyncGenerator<string> {
  for await (const line of lines) yield `${line}\n`;
}

/** Run a command body, mapping Ctrl+C (the signal, or `Interrupted`) to exit 130. */
async function guarded(io: ShellIO, body: () => Promise<number>): Promise<number> {
  try {
    const code = await body();
    return io.signal.aborted ? EXIT_INTERRUPTED : code;
  } catch (err) {
    if (err instanceof Interrupted) return EXIT_INTERRUPTED;
    throw err;
  }
}

// ── Tree walking (find, grep -r) ──────────────────────────────────────────

interface WalkNode {
  path: string;
  /** The path as the player wrote it, extended: `find .` prints `./a/b`. */
  display: string;
  type: FsEntry["type"];
  depth: number;
}

interface WalkState {
  dirsLeft: number;
  stopped: boolean;
}

function join(base: string, name: string): string {
  return base.endsWith("/") ? base + name : `${base}/${name}`;
}

/**
 * Pre-order walk from `root`. A directory that cannot be listed is reported
 * through `onError` and skipped; listing stops for good after WALK_MAX_DIRS.
 */
async function* walk(
  io: ShellIO,
  root: WalkNode,
  maxDepth: number,
  state: WalkState,
  onError: (display: string, message: string) => void,
): AsyncGenerator<WalkNode> {
  if (io.signal.aborted) throw new Interrupted();
  yield root;
  if (root.type !== "directory" || root.depth >= maxDepth || state.stopped) return;
  if (state.dirsLeft <= 0) {
    state.stopped = true;
    return;
  }
  state.dirsLeft--;
  const listed = await io.fs.list(root.path);
  if (!listed.ok) {
    onError(root.display, listed.message);
    return;
  }
  for (const e of listed.value) {
    yield* walk(
      io,
      { path: join(root.path, e.name), display: join(root.display, e.name), type: e.type, depth: root.depth + 1 },
      maxDepth,
      state,
      onError,
    );
    if (state.stopped) return;
  }
}

// ── grep ──────────────────────────────────────────────────────────────────

const GREP_USAGE = "usage: grep [-icvnlLrwFHhsq] [-e PATTERN] PATTERN [FILE...]";

export const grep: StreamCommand = {
  streaming: true,
  name: "grep",
  run: (argv, io) =>
    guarded(io, async () => {
      const o = getopt(argv, TEXT_OPTIONS.grep);
      if (o.error) return usage(io, "grep", o.error, GREP_USAGE, 2);
      const f = o.flags;
      // Every -e is a pattern and a line is selected when ANY matches, as in
      // GNU grep; without -e the first operand is the one pattern.
      const firstOperand = o.all.has("e") ? undefined : o.positionals.shift();
      const patterns = o.all.get("e") ?? (firstOperand === undefined ? [] : [firstOperand]);
      if (patterns.length === 0) return usage(io, "grep", null, GREP_USAGE, 2);

      let matchers: Matcher[];
      try {
        const opts = { ignoreCase: f.has("i"), fixed: f.has("F"), word: f.has("w") };
        matchers = patterns.map((p) => compilePattern(p, opts));
      } catch (err) {
        if (err instanceof PatternError) {
          io.stderr.write(`grep: ${err.message}`);
          return 2;
        }
        throw err;
      }

      const recursive = f.has("r") || f.has("R");
      const files = o.positionals.length > 0 ? o.positionals : recursive ? ["."] : operands(io, []);
      if (!files) return usage(io, "grep", "no file given", GREP_USAGE, 2);

      // Names: with -H, or with several operands; under -r also for whatever
      // a walked directory yields — but `grep -r x onefile` has no prefix, as
      // in GNU grep (code review, 2026-12-24: -r alone used to force names).
      const showName = f.has("H") || (!f.has("h") && files.length > 1);
      const showWalked = f.has("H") || !f.has("h");
      const budget: Budget = { steps: MATCH_BUDGET };
      let selected = false; // a line was selected (exit 0)
      let listedL = false; // -L printed a name
      let errored = false;
      let encryptedSkipped = 0;
      let filesRead = 0;
      const fail = (msg: string) => {
        errored = true;
        if (!f.has("s")) io.stderr.write(msg);
      };

      /** Search one input. Resolves true when -q has its answer and the run should stop. */
      const search = async (name: string, lines: AsyncIterable<string>, named = showName): Promise<boolean> => {
        let count = 0;
        let n = 0;
        for await (const line of lines) {
          n++;
          let hit: boolean | Paused = false;
          for (const matcher of matchers) {
            hit = matcher.start(line, budget);
            while (hit instanceof Paused) {
              await new Promise((r) => setImmediate(r));
              if (io.signal.aborted) throw new Interrupted();
              budget.sinceYield = 0;
              hit = hit.resume();
            }
            if (hit) break;
          }
          if (hit === f.has("v")) continue;
          count++;
          selected = true;
          if (f.has("q")) return true;
          if (f.has("l") || f.has("L")) break;
          if (f.has("c")) continue;
          io.stdout.write(`${named ? `${name}:` : ""}${f.has("n") ? `${n}:` : ""}${line}`);
        }
        // -l / -L win over -c, as in GNU grep: -l stops at the first hit, so
        // the count it printed was 1 whatever the file held, next to the name
        // (code review, 2026-12-24).
        if (f.has("c") && !f.has("l") && !f.has("L")) io.stdout.write(named ? `${name}:${count}` : String(count));
        if (f.has("l") && count > 0) io.stdout.write(name);
        if (f.has("L") && count === 0) {
          io.stdout.write(name);
          listedL = true;
        }
        return false;
      };

      /** Read and search one file by path. Resolves true to stop (see search). */
      const searchFile = async (path: string, display: string, inWalk: boolean): Promise<boolean | "cap"> => {
        if (filesRead >= GREP_MAX_FILES) return "cap";
        filesRead++;
        const r = await io.fs.readText(path, inWalk ? { walked: true } : undefined);
        if (!r.ok) {
          // An encrypted file in a recursive search is what a binary file is
          // to GNU grep: not an error, just not searchable. Counted, and
          // reported once at the end instead of once per file.
          if (inWalk && r.code === "ENCRYPTED") encryptedSkipped++;
          else fail(`grep: ${display}: ${r.message}`);
          return false;
        }
        return search(display, iterate(splitLines(r.value), io), inWalk ? showWalked : showName);
      };

      try {
        outer: for (const operand of files) {
          if (operand === "-") {
            const src = await open(io, "grep", "-");
            if (!src) {
              errored = true;
              continue;
            }
            if (await search("(standard input)", src)) return 0;
            continue;
          }
          const abs = io.fs.resolve(operand);
          if (recursive) {
            const st = await io.fs.stat(abs);
            if (!st.ok) {
              fail(`grep: ${operand}: ${st.message}`);
              continue;
            }
            if (st.value.isDirectory) {
              const state: WalkState = { dirsLeft: WALK_MAX_DIRS, stopped: false };
              const root: WalkNode = { path: abs, display: operand, type: "directory", depth: 0 };
              for await (const node of walk(io, root, Infinity, state, (d, m) => fail(`grep: ${d}: ${m}`))) {
                if (node.type !== "file") continue;
                const r = await searchFile(node.path, node.display, true);
                if (r === "cap") {
                  io.stderr.write(`grep: stopped after ${GREP_MAX_FILES} files`);
                  errored = true;
                  break outer;
                }
                if (r) return 0;
              }
              if (state.stopped) {
                io.stderr.write(`grep: stopped after listing ${WALK_MAX_DIRS} directories`);
                errored = true;
              }
              continue;
            }
          }
          const r = await searchFile(abs, operand, false);
          if (r === "cap") {
            io.stderr.write(`grep: stopped after ${GREP_MAX_FILES} files`);
            errored = true;
            break;
          }
          if (r) return 0;
        }
      } catch (err) {
        if (!(err instanceof BudgetExceeded)) throw err;
        io.stderr.write("grep: pattern too expensive for this much input — try a simpler pattern or fewer files");
        return 2;
      }

      if (encryptedSkipped > 0 && !f.has("s")) {
        io.stderr.write(
          `grep: ${encryptedSkipped} encrypted file${encryptedSkipped === 1 ? "" : "s"} skipped — crack to search ${encryptedSkipped === 1 ? "it" : "them"}`,
        );
      }
      // GNU: an error makes the status 2 even when lines matched (-q excepted,
      // handled by the early returns above).
      if (errored) return 2;
      return (f.has("L") ? listedL : selected) ? 0 : 1;
    }),
};

// ── wc ────────────────────────────────────────────────────────────────────

const WC_USAGE = "usage: wc [-lwc] FILE...";

export const wc: StreamCommand = {
  streaming: true,
  name: "wc",
  run: (argv, io) =>
    guarded(io, async () => {
      const o = getopt(argv, TEXT_OPTIONS.wc);
      if (o.error) return usage(io, "wc", o.error, WC_USAGE);
      const files = operands(io, o.positionals);
      if (!files) return usage(io, "wc", "missing file operand", WC_USAGE);
      const any = ["l", "w", "c", "m"].some((c) => o.flags.has(c));
      const show = { l: !any || o.flags.has("l"), w: !any || o.flags.has("w"), c: !any || o.flags.has("c") || o.flags.has("m") };

      const rows: Array<{ counts: number[]; name: string | null }> = [];
      const total = [0, 0, 0];
      let code = 0;
      for (const operand of files) {
        // Each line with its ending as stored, so -c is exact (see open()).
        const src = await open(io, "wc", operand, { terminators: true });
        if (!src) {
          code = 1;
          continue;
        }
        // Lines are counted as the player sees them (a last line without a
        // newline still counts); characters are the line and its ending.
        let l = 0;
        let w = 0;
        let c = 0;
        for await (const line of src) {
          l++;
          w += line.split(/\s+/).filter(Boolean).length;
          c += line.length;
        }
        const counts = [l, w, c];
        counts.forEach((v, i) => (total[i]! += v));
        rows.push({ counts, name: operand === "-" ? null : operand });
      }
      if (rows.length > 1) rows.push({ counts: total, name: "total" });

      const pick = (counts: number[]) => counts.filter((_, i) => [show.l, show.w, show.c][i]);
      const single = rows.length === 1 && pick(rows[0]!.counts).length === 1;
      const width = single ? 0 : Math.max(1, ...rows.flatMap((r) => pick(r.counts).map((v) => String(v).length)));
      for (const r of rows) {
        const nums = pick(r.counts).map((v) => String(v).padStart(width)).join(" ");
        io.stdout.write(r.name === null ? nums : `${nums} ${r.name}`);
      }
      return code;
    }),
};

// ── head / tail ───────────────────────────────────────────────────────────

const HEAD_USAGE = "usage: head [-n N] FILE...";
const TAIL_USAGE = "usage: tail [-n N|+N] FILE...";

function header(io: ShellIO, index: number, name: string): void {
  if (index > 0) io.stdout.write("");
  io.stdout.write(`==> ${name === "-" ? "standard input" : name} <==`);
}

export const head: StreamCommand = {
  streaming: true,
  name: "head",
  run: (argv, io) =>
    guarded(io, async () => {
      const o = getopt(argv, TEXT_OPTIONS.head);
      if (o.error) return usage(io, "head", o.error, HEAD_USAGE);
      const raw = o.values.get("n") ?? "10";
      if (!/^-?\d+$/.test(raw)) return usage(io, "head", `invalid number of lines: '${raw}'`, HEAD_USAGE);
      // The SIGN decides the mode, not the value: `-0` is all but the last 0
      // lines — the whole file — and Number("-0") >= 0 sent it down the
      // print-nothing branch (code review, 2026-12-24).
      const allBut = raw.startsWith("-");
      const n = Math.abs(Number(raw));
      const files = operands(io, o.positionals);
      if (!files) return usage(io, "head", "missing file operand", HEAD_USAGE);
      const headers = o.flags.has("v") || (files.length > 1 && !o.flags.has("q"));

      let code = 0;
      let shown = 0;
      for (const operand of files) {
        const src = await open(io, "head", operand);
        if (!src) {
          code = 1;
          continue;
        }
        if (headers) header(io, shown, operand);
        shown++;
        if (!allBut) {
          // Stops reading as soon as it has N lines — the reason head is
          // stream-aware: on a pipe it must not wait for the producer to end.
          if (n === 0) continue;
          let k = 0;
          for await (const line of src) {
            io.stdout.write(line);
            if (++k >= n) break;
          }
        } else {
          // -n -K: all but the last K lines.
          const hold: string[] = [];
          for await (const line of src) {
            hold.push(line);
            if (hold.length > n) io.stdout.write(hold.shift()!);
          }
        }
      }
      return code;
    }),
};

export const tail: StreamCommand = {
  streaming: true,
  name: "tail",
  run: (argv, io) =>
    guarded(io, async () => {
      const o = getopt(argv, TEXT_OPTIONS.tail);
      if (o.error) return usage(io, "tail", o.error, TAIL_USAGE);
      const raw = o.values.get("n") ?? "10";
      if (!/^[+-]?\d+$/.test(raw)) return usage(io, "tail", `invalid number of lines: '${raw}'`, TAIL_USAGE);
      const fromStart = raw.startsWith("+");
      const n = Math.abs(Number(raw));
      const files = operands(io, o.positionals);
      if (!files) return usage(io, "tail", "missing file operand", TAIL_USAGE);
      const headers = o.flags.has("v") || (files.length > 1 && !o.flags.has("q"));

      let code = 0;
      let shown = 0;
      for (const operand of files) {
        const src = await open(io, "tail", operand);
        if (!src) {
          code = 1;
          continue;
        }
        if (headers) header(io, shown, operand);
        shown++;
        if (fromStart) {
          // +K: from line K on (+0 and +1 are both the whole input, as GNU).
          let k = 0;
          for await (const line of src) if (++k >= n) io.stdout.write(line);
        } else {
          const ring: string[] = [];
          for await (const line of src) {
            if (n === 0) continue;
            ring.push(line);
            if (ring.length > n) ring.shift();
          }
          for (const line of ring) io.stdout.write(line);
        }
      }
      return code;
    }),
};

// ── sort ──────────────────────────────────────────────────────────────────

const SORT_USAGE = "usage: sort [-rnuf] [-k N[,M]] [-t SEP] FILE...";

export const sort: StreamCommand = {
  streaming: true,
  name: "sort",
  run: (argv, io) =>
    guarded(io, async () => {
      const o = getopt(argv, TEXT_OPTIONS.sort);
      if (o.error) return usage(io, "sort", o.error, SORT_USAGE, 2);
      const sep = o.values.get("t");
      if (sep !== undefined && sep.length !== 1) return usage(io, "sort", "the separator must be a single character", SORT_USAGE, 2);

      let keyFrom = 0;
      let keyTo = Infinity;
      const k = o.values.get("k");
      if (k !== undefined) {
        const m = /^(\d+)(?:,(\d+))?$/.exec(k);
        if (!m || Number(m[1]) < 1 || (m[2] !== undefined && Number(m[2]) < Number(m[1]))) {
          return usage(io, "sort", `invalid key '${k}'`, SORT_USAGE, 2);
        }
        keyFrom = Number(m[1]) - 1;
        keyTo = m[2] === undefined ? Infinity : Number(m[2]);
      }
      const files = operands(io, o.positionals);
      if (!files) return usage(io, "sort", "missing file operand", SORT_USAGE, 2);

      const lines: string[] = [];
      let code = 0;
      for (const operand of files) {
        const src = await open(io, "sort", operand);
        if (!src) {
          code = 2;
          continue;
        }
        for await (const line of src) {
          if (lines.length >= SORT_MAX_LINES) {
            io.stderr.write(`sort: input too large (over ${SORT_MAX_LINES} lines)`);
            return 2;
          }
          lines.push(line);
        }
      }
      // GNU sort reads everything before writing anything; with an operand
      // missing it still exits 2 without output.
      if (code !== 0) return code;

      const keyOf = (line: string): string => {
        if (k === undefined) return line;
        const fields = sep !== undefined ? line.split(sep) : line.trim().split(/\s+/);
        return fields.slice(keyFrom, keyTo).join(sep ?? " ");
      };
      const cmpStr = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
      const num = (s: string) => {
        const m = /^\s*[-+]?(\d+\.?\d*|\.\d+)/.exec(s);
        return m ? Number(m[0]) : 0;
      };
      const keyCmp = (a: string, b: string): number => {
        const ka = keyOf(a);
        const kb = keyOf(b);
        if (o.flags.has("n")) return num(ka) - num(kb);
        return o.flags.has("f") ? cmpStr(ka.toLowerCase(), kb.toLowerCase()) : cmpStr(ka, kb);
      };
      const dir = o.flags.has("r") ? -1 : 1;
      // Equal keys fall back to the whole line (GNU's last-resort comparison),
      // so output never depends on input order — except under -u, where equal
      // keys ARE the duplicates and the first one seen is kept.
      const sorted = lines
        .map((line, i) => ({ line, i }))
        .sort((a, b) => {
          const c = keyCmp(a.line, b.line) || (o.flags.has("u") ? 0 : cmpStr(a.line, b.line));
          return c * dir || a.i - b.i;
        });
      let prev: string | null = null;
      for (const { line } of sorted) {
        if (o.flags.has("u") && prev !== null && keyCmp(prev, line) === 0) continue;
        io.stdout.write(line);
        prev = line;
      }
      return 0;
    }),
};

// ── uniq ──────────────────────────────────────────────────────────────────

const UNIQ_USAGE = "usage: uniq [-cdui] FILE";

export const uniq: StreamCommand = {
  streaming: true,
  name: "uniq",
  run: (argv, io) =>
    guarded(io, async () => {
      const o = getopt(argv, TEXT_OPTIONS.uniq);
      if (o.error) return usage(io, "uniq", o.error, UNIQ_USAGE);
      // GNU uniq's second operand is an OUTPUT file. Writing files belongs to
      // redirection (step 5); refusing is better than silently ignoring it.
      if (o.positionals.length > 1) return usage(io, "uniq", `extra operand '${o.positionals[1]}'`, UNIQ_USAGE);
      const files = operands(io, o.positionals);
      if (!files) return usage(io, "uniq", "missing file operand", UNIQ_USAGE);
      const src = await open(io, "uniq", files[0]!);
      if (!src) return 1;

      const same = o.flags.has("i") ? (a: string, b: string) => a.toLowerCase() === b.toLowerCase() : (a: string, b: string) => a === b;
      const emit = (line: string, count: number) => {
        if (o.flags.has("d") && count < 2) return;
        if (o.flags.has("u") && count > 1) return;
        io.stdout.write(o.flags.has("c") ? `${String(count).padStart(7)} ${line}` : line);
      };
      let current: string | null = null;
      let count = 0;
      for await (const line of src) {
        if (current !== null && same(current, line)) {
          count++;
          continue;
        }
        if (current !== null) emit(current, count);
        current = line;
        count = 1;
      }
      if (current !== null) emit(current, count);
      return 0;
    }),
};

// ── find ──────────────────────────────────────────────────────────────────

const FIND_USAGE = "usage: find [PATH...] [-name GLOB] [-iname GLOB] [-type f|d] [-maxdepth N] [-mindepth N]";

export const find: StreamCommand = {
  streaming: true,
  name: "find",
  run: (argv, io) =>
    guarded(io, async () => {
      const paths: string[] = [];
      let i = 0;
      while (i < argv.length && !argv[i]!.startsWith("-")) paths.push(argv[i++]!);
      if (paths.length === 0) paths.push(".");

      const tests: Array<(name: string, type: FsEntry["type"]) => boolean> = [];
      let maxDepth = Infinity;
      let minDepth = 0;
      while (i < argv.length) {
        const pred = argv[i++]!;
        if (!pred.startsWith("-")) return usage(io, "find", `paths must precede expression: '${pred}'`, FIND_USAGE);
        const arg = argv[i++];
        if (!["-name", "-iname", "-type", "-maxdepth", "-mindepth"].includes(pred)) {
          return usage(io, "find", `unknown predicate '${pred}'`, FIND_USAGE);
        }
        if (arg === undefined) return usage(io, "find", `missing argument to '${pred}'`, FIND_USAGE);
        switch (pred) {
          case "-name":
          case "-iname": {
            const ignoreCase = pred === "-iname";
            tests.push((name) => globMatch(arg, name, { ignoreCase }));
            break;
          }
          case "-type":
            if (arg !== "f" && arg !== "d") return usage(io, "find", `unknown argument to -type: ${arg}`, FIND_USAGE);
            tests.push((_, type) => type === (arg === "f" ? "file" : "directory"));
            break;
          default: {
            if (!/^\d+$/.test(arg)) return usage(io, "find", `invalid argument '${arg}' to '${pred}'`, FIND_USAGE);
            if (pred === "-maxdepth") maxDepth = Number(arg);
            else minDepth = Number(arg);
          }
        }
      }

      let code = 0;
      const state: WalkState = { dirsLeft: WALK_MAX_DIRS, stopped: false };
      const onError = (display: string, message: string) => {
        io.stderr.write(`find: '${display}': ${message}`);
        code = 1;
      };
      for (const p of paths) {
        const abs = io.fs.resolve(p);
        const st = await io.fs.stat(abs);
        if (!st.ok) {
          onError(p, st.message);
          continue;
        }
        const root: WalkNode = { path: abs, display: p, type: st.value.isDirectory ? "directory" : "file", depth: 0 };
        for await (const node of walk(io, root, maxDepth, state, onError)) {
          if (node.depth < minDepth) continue;
          const base = node.display === "/" ? "/" : node.display.replace(/\/+$/, "").split("/").pop()!;
          if (tests.every((t) => t(base, node.type))) io.stdout.write(node.display);
        }
        if (state.stopped) break;
      }
      if (state.stopped) {
        io.stderr.write(`find: stopped after listing ${WALK_MAX_DIRS} directories`);
        code = 1;
      }
      return code;
    }),
};

/** Every text utility, by command name. */
export const TEXT_COMMANDS: Record<string, StreamCommand> = { grep, wc, head, tail, sort, uniq, find };

export const TEXT_COMMAND_USAGE: Record<string, string> = {
  grep: GREP_USAGE,
  wc: WC_USAGE,
  head: HEAD_USAGE,
  tail: TAIL_USAGE,
  sort: SORT_USAGE,
  uniq: UNIQ_USAGE,
  find: FIND_USAGE,
};
