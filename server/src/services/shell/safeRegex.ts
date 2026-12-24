/**
 * Phase 9 step 4 — the pattern matcher behind `grep`.
 *
 * Not `RegExp`. A player's pattern runs on the game server's one event loop,
 * and JavaScript's engine backtracks: `grep '(a+)+$'` over a line of a's takes
 * time exponential in the line length and stalls every player at once. This is
 * a Thompson NFA simulated over state SETS, so matching costs at most
 * (line length × pattern states) — linear in the input, with no pattern that
 * can make it explode — and every step is counted against a budget the caller
 * owns, so even the linear worst case is bounded across a whole command.
 *
 * Dialect: POSIX extended (what `grep -E` reads), which is what players type
 * by reflex: `a|b`, `(x)+`, `colou?r`, `[0-9]{1,3}`, `^root`, `\.conf$`, plus
 * the GNU/Perl shorthands `\d \w \s \b \< \>`. No back-references — they are
 * exactly the feature that cannot be matched in linear time.
 *
 * Matching answers only "does this line match" — all `grep` needs without
 * `-o`, and what the set simulation answers directly.
 */

/** Hard cap on compiled states: `x{255}{255}` must be refused, not built. */
export const MAX_STATES = 4000;
/** Bound on a single `{n,m}` count (POSIX allows far more; nobody needs it here). */
export const MAX_REPEAT = 255;

export class PatternError extends Error {}

/** Thrown when a match would exceed the caller's step budget. */
export class BudgetExceeded extends Error {
  constructor() {
    super("pattern too expensive for this input");
  }
}

export interface Budget {
  steps: number;
  /**
   * Steps spent since the caller last let the event loop run. `start()`
   * pauses once this reaches SLICE_STEPS; the caller yields, zeroes it, and
   * resumes. Charged alongside `steps`.
   */
  sinceYield?: number;
}

/**
 * Steps between event-loop yields (≈ a few ms). The total budget bounds how
 * much CPU one grep may use; the slice bounds how long it holds the loop in
 * one go — a single long line used to be matched without ever yielding.
 */
export const SLICE_STEPS = 25_000;

/**
 * What starting a line costs, in steps. A line's setup is a fixed ~2 µs
 * whatever the pattern — ~25 state visits at ~80 ns — and charging it 1 let a
 * file of empty lines run ~7× longer per step than any other input
 * (measured 2026-12-24).
 */
export const LINE_STEPS = 25;

/**
 * The literal path (`includes`) in the same units: a line costs ~20 ns — about
 * one NFA step (~24 ns) — plus ~0.05 ns a character (0.19 under -i), so one
 * step per line plus one per 64 characters, still ~2× the -i cost (measured
 * 2026-12-24). It was charged `length + LINE_STEPS`, NFA rates for work that
 * is ~100× cheaper, so a plain-word `grep -r` ran out of budget long before
 * any regex would have (code review, 2026-12-24).
 */
export const LITERAL_CHARS_PER_STEP = 64;

/** A match that stopped to let the event loop run. Call `resume()` after yielding. */
export class Paused {
  constructor(readonly resume: () => boolean | Paused) {}
}

export interface MatchOptions {
  ignoreCase?: boolean;
  /** `-F`: the pattern is a literal string. */
  fixed?: boolean;
  /** `-w`: match whole words only. */
  word?: boolean;
}

export interface Matcher {
  /** True when some substring of `line` matches. Charges `budget.steps`. Never pauses. */
  test(line: string, budget: Budget): boolean;
  /**
   * Like `test`, but returns a `Paused` at a position boundary once
   * `budget.sinceYield` reaches SLICE_STEPS (see Budget). For callers that
   * can await — grep.
   */
  start(line: string, budget: Budget): boolean | Paused;
}

// ── AST ──────────────────────────────────────────────────────────────────

type CharTest = (ch: string) => boolean;
/**
 * `nwBefore` / `nwAfter` are `-w`'s edges: GNU's rule is that a whole-word
 * match has a non-word character (or the line's edge) on each side. `\<x\>`
 * is not the same thing for a pattern that starts or ends with a non-word
 * character, so `-w` gets its own pair.
 */
type AssertKind = "bol" | "eol" | "wordb" | "nwordb" | "wstart" | "wend" | "nwBefore" | "nwAfter";

type Node =
  // `negate` is kept apart from `test` so that -i can fold case on the
  // positive set first: `[^a]` under -i must reject `A` too.
  | { t: "char"; test: CharTest; negate?: boolean; literal?: string }
  | { t: "assert"; kind: AssertKind }
  | { t: "cat"; items: Node[] }
  | { t: "alt"; a: Node; b: Node }
  | { t: "repeat"; node: Node; min: number; max: number }; // max = Infinity → unbounded

const EMPTY: Node = { t: "cat", items: [] };

const isWordChar = (ch: string | undefined): boolean => ch !== undefined && /[A-Za-z0-9_]/.test(ch);

const CLASS_TESTS: Record<string, CharTest> = {
  alpha: (c) => /[A-Za-z]/.test(c),
  digit: (c) => c >= "0" && c <= "9",
  alnum: (c) => /[A-Za-z0-9]/.test(c),
  upper: (c) => c >= "A" && c <= "Z",
  lower: (c) => c >= "a" && c <= "z",
  space: (c) => /\s/.test(c),
  blank: (c) => c === " " || c === "\t",
  punct: (c) => /[!-/:-@[-`{-~]/.test(c),
  xdigit: (c) => /[0-9A-Fa-f]/.test(c),
  word: (c) => isWordChar(c),
};

const SHORTHAND: Record<string, CharTest> = {
  d: CLASS_TESTS.digit!,
  D: (c) => !CLASS_TESTS.digit!(c),
  w: CLASS_TESTS.word!,
  W: (c) => !CLASS_TESTS.word!(c),
  s: CLASS_TESTS.space!,
  S: (c) => !CLASS_TESTS.space!(c),
};

const ESCAPED_CHAR: Record<string, string> = { t: "\t", n: "\n", r: "\r" };

// ── Parser ───────────────────────────────────────────────────────────────

class Parser {
  private i = 0;
  /** Open groups. A `)` with none open is an ordinary character, as GNU reads ERE. */
  private depth = 0;
  constructor(private readonly src: string) {}

  parse(): Node {
    return this.alt();
  }

  private alt(): Node {
    let left = this.concat();
    while (this.src[this.i] === "|") {
      this.i++;
      left = { t: "alt", a: left, b: this.concat() };
    }
    return left;
  }

  private concat(): Node {
    const items: Node[] = [];
    while (
      this.i < this.src.length &&
      this.src[this.i] !== "|" &&
      !(this.src[this.i] === ")" && this.depth > 0)
    ) {
      let atom = this.atom();
      for (;;) {
        const q = this.quantifier();
        if (!q) break;
        atom = { t: "repeat", node: atom, min: q.min, max: q.max };
      }
      items.push(atom);
    }
    return items.length === 1 ? items[0]! : { t: "cat", items };
  }

  /** `* + ? {n} {n,} {n,m}` at the cursor, consumed; null when there is none. */
  private quantifier(): { min: number; max: number } | null {
    const c = this.src[this.i];
    if (c === "*") return this.i++, { min: 0, max: Infinity };
    if (c === "+") return this.i++, { min: 1, max: Infinity };
    if (c === "?") return this.i++, { min: 0, max: 1 };
    if (c === "{") {
      const m = /^\{(\d+)(,(\d*))?\}/.exec(this.src.slice(this.i));
      if (!m) return null; // `{` that is not a bound is a literal, as in GNU
      const min = Number(m[1]);
      const max = m[2] === undefined ? min : m[3] === "" ? Infinity : Number(m[3]);
      if (min > MAX_REPEAT || (max !== Infinity && max > MAX_REPEAT)) {
        throw new PatternError(`repetition count too large (max ${MAX_REPEAT})`);
      }
      if (max < min) throw new PatternError("invalid repetition bounds");
      this.i += m[0].length;
      return { min, max };
    }
    return null;
  }

  private atom(): Node {
    const c = this.src[this.i++]!;
    switch (c) {
      case "(": {
        this.depth++;
        const inner = this.src[this.i] === ")" ? EMPTY : this.alt();
        if (this.src[this.i] !== ")") throw new PatternError("unmatched ( or \\(");
        this.i++;
        this.depth--;
        return inner;
      }
      case "[":
        return this.bracket();
      case ".":
        return { t: "char", test: (ch) => ch !== "\n" };
      case "^":
        return { t: "assert", kind: "bol" };
      case "$":
        return { t: "assert", kind: "eol" };
      case "\\":
        return this.escape();
      default:
        // Includes a `* + ?` with nothing before it to repeat (the quantifier
        // loop in concat() consumes every one that follows an atom): literal,
        // as GNU reads ERE.
        return lit(c);
    }
  }

  private escape(): Node {
    if (this.i >= this.src.length) throw new PatternError("trailing backslash (\\)");
    const c = this.src[this.i++]!;
    const short = SHORTHAND[c];
    if (short) return { t: "char", test: short };
    if (c === "b") return { t: "assert", kind: "wordb" };
    if (c === "B") return { t: "assert", kind: "nwordb" };
    if (c === "<") return { t: "assert", kind: "wstart" };
    if (c === ">") return { t: "assert", kind: "wend" };
    return lit(ESCAPED_CHAR[c] ?? c);
  }

  private bracket(): Node {
    let negate = false;
    if (this.src[this.i] === "^") {
      negate = true;
      this.i++;
    }
    const tests: CharTest[] = [];
    let first = true;
    for (;;) {
      if (this.i >= this.src.length) throw new PatternError("unmatched [, [^, [:, [., or [=");
      const c = this.src[this.i]!;
      if (c === "]" && !first) {
        this.i++;
        break;
      }
      first = false;
      if (c === "[" && this.src[this.i + 1] === ":") {
        const end = this.src.indexOf(":]", this.i + 2);
        const name = end < 0 ? "" : this.src.slice(this.i + 2, end);
        const test = CLASS_TESTS[name];
        if (!test) throw new PatternError(`invalid character class${name ? ` '${name}'` : ""}`);
        tests.push(test);
        this.i = end + 2;
        continue;
      }
      let lo: string;
      if (c === "\\" && this.i + 1 < this.src.length) {
        // Not POSIX (where `\` is literal inside brackets), but `[\d.]` is what
        // players coming from every other regex dialect will write.
        const e = this.src[this.i + 1]!;
        this.i += 2;
        const short = SHORTHAND[e];
        if (short) {
          tests.push(short);
          continue;
        }
        lo = ESCAPED_CHAR[e] ?? e;
      } else {
        lo = c;
        this.i++;
      }
      if (this.src[this.i] === "-" && this.src[this.i + 1] !== undefined && this.src[this.i + 1] !== "]") {
        let hi = this.src[this.i + 1]!;
        this.i += 2;
        if (hi === "\\" && this.i < this.src.length) hi = this.src[this.i++]!;
        if (hi < lo) throw new PatternError("invalid range end");
        const l = lo;
        tests.push((ch) => ch >= l && ch <= hi);
      } else {
        const l = lo;
        tests.push((ch) => ch === l);
      }
    }
    return { t: "char", test: (ch) => tests.some((t) => t(ch)), negate };
  }
}

function lit(ch: string): Node {
  return { t: "char", test: (c) => c === ch, literal: ch };
}

// ── Compiler: Thompson NFA, built back to front ───────────────────────────

type State =
  | { k: "char"; test: CharTest; out: number }
  | { k: "split"; a: number; b: number }
  | { k: "assert"; kind: AssertKind; out: number }
  | { k: "match" };

class Compiler {
  readonly states: State[] = [{ k: "match" }];

  private push(s: State): number {
    if (this.states.length >= MAX_STATES) throw new PatternError("pattern too complex");
    this.states.push(s);
    return this.states.length - 1;
  }

  /** Compile `node` so that it continues to state `next`; returns its entry state. */
  compile(node: Node, next: number): number {
    switch (node.t) {
      case "char": {
        const { test, negate } = node;
        return this.push({ k: "char", test: negate ? (ch) => ch !== "\n" && !test(ch) : test, out: next });
      }
      case "assert":
        return this.push({ k: "assert", kind: node.kind, out: next });
      case "cat": {
        let s = next;
        for (let i = node.items.length - 1; i >= 0; i--) s = this.compile(node.items[i]!, s);
        return s;
      }
      case "alt":
        return this.push({ k: "split", a: this.compile(node.a, next), b: this.compile(node.b, next) });
      case "repeat": {
        let s = next;
        if (node.max === Infinity) {
          // x* — a loop: the split either enters x (which returns to it) or leaves.
          const loop = this.push({ k: "split", a: -1, b: next });
          (this.states[loop] as { a: number }).a = this.compile(node.node, loop);
          s = loop;
        } else {
          // The optional copies, built inside out: x{0,2} = (x(x)?)? — each
          // split either takes one more x or leaves for `next`.
          for (let i = 0; i < node.max - node.min; i++) {
            const body = this.compile(node.node, s);
            s = this.push({ k: "split", a: body, b: next });
          }
        }
        for (let i = 0; i < node.min; i++) s = this.compile(node.node, s);
        return s;
      }
    }
  }
}

function assertHolds(kind: AssertKind, line: string, i: number): boolean {
  const before = isWordChar(line[i - 1]);
  const after = isWordChar(line[i]);
  switch (kind) {
    case "bol":
      return i === 0;
    case "eol":
      return i === line.length;
    case "wordb":
      return before !== after;
    case "nwordb":
      return before === after;
    case "wstart":
      return !before && after;
    case "wend":
      return before && !after;
    case "nwBefore":
      return !before;
    case "nwAfter":
      return !after;
  }
}

function caseless(test: CharTest): CharTest {
  return (ch) => test(ch) || test(ch.toLowerCase()) || test(ch.toUpperCase());
}

/** A pattern with no operators at all: matched with indexOf, no NFA needed. */
function literalText(node: Node): string | null {
  if (node.t === "char") return node.literal ?? null;
  if (node.t !== "cat") return null;
  let out = "";
  for (const item of node.items) {
    if (item.t !== "char" || item.literal === undefined) return null;
    out += item.literal;
  }
  return out;
}

function withCase(node: Node): Node {
  switch (node.t) {
    case "char":
      return { ...node, test: caseless(node.test) };
    case "assert":
      return node;
    case "cat":
      return { t: "cat", items: node.items.map(withCase) };
    case "alt":
      return { t: "alt", a: withCase(node.a), b: withCase(node.b) };
    case "repeat":
      return { ...node, node: withCase(node.node) };
  }
}

/**
 * Compile a grep pattern. Throws `PatternError` with a grep-style message for
 * a malformed pattern.
 */
export function compilePattern(pattern: string, opts: MatchOptions = {}): Matcher {
  let ast: Node = opts.fixed
    ? { t: "cat", items: [...pattern].map(lit) }
    : new Parser(pattern).parse();

  const literal = opts.word ? null : literalText(ast);
  if (literal !== null) {
    const needle = opts.ignoreCase ? literal.toLowerCase() : literal;
    const test = (line: string, budget: Budget): boolean => {
      charge(budget, 1 + Math.ceil(line.length / LITERAL_CHARS_PER_STEP));
      return (opts.ignoreCase ? line.toLowerCase() : line).includes(needle);
    };
    // `includes` is native and linear; a line is one slice however long.
    return { test, start: test };
  }

  if (opts.ignoreCase) ast = withCase(ast);
  if (opts.word) {
    ast = { t: "cat", items: [{ t: "assert", kind: "nwBefore" }, ast, { t: "assert", kind: "nwAfter" }] };
  }

  const compiler = new Compiler();
  const start = compiler.compile(ast, 0);
  const states = compiler.states;
  // One mark table per matcher, reused for every line: generations keep
  // climbing across lines, so no per-line allocation or fill. (A fresh
  // `Int32Array(states.length).fill(-1)` per line was uncharged work — a
  // 4000-state pattern over a million empty lines filled 16 GB for free.)
  const run: Run = { mark: new Int32Array(states.length).fill(-1), gen: 0 };
  return {
    test: (line, budget) => {
      let r = simulate(states, start, line, budget, run, false);
      while (r instanceof Paused) r = r.resume();
      return r;
    },
    start: (line, budget) => simulate(states, start, line, budget, run, true),
  };
}

interface Run {
  mark: Int32Array;
  /** The last generation used; each position of each line takes the next. */
  gen: number;
}

/** Deduct without throwing: the overrun surfaces at the next `charge`. */
function spend(budget: Budget, n: number): void {
  budget.steps -= n;
  budget.sinceYield = (budget.sinceYield ?? 0) + n;
}

function charge(budget: Budget, n: number): void {
  spend(budget, n);
  if (budget.steps < 0) throw new BudgetExceeded();
}

/**
 * Unanchored search: a thread is started at every position, and the live set
 * advances one character at a time. `mark` de-duplicates states per position,
 * which also stops epsilon cycles from `(a*)*` looping.
 *
 * EVERY state visit is charged — the epsilon closure's split/assert states
 * included. Charging only the char states let `(\b|\B){1000}x` (≈3000 epsilon
 * states, one char state) walk ~300M states over a 100 KB line on a budget
 * that saw 2 per position (code review, 2026-12-24). Each line also costs
 * LINE_STEPS, so empty lines are not free.
 */
function simulate(
  states: State[],
  start: number,
  line: string,
  budget: Budget,
  run: Run,
  pausable: boolean,
): boolean | Paused {
  const mark = run.mark;
  // Generations are positions offset by where this line starts. Before they
  // could overflow int32 the table is reset — once per ~2 billion positions.
  if (run.gen > 0x7fff0000 - line.length) {
    mark.fill(-1);
    run.gen = 0;
  }
  const base = run.gen + 1;
  run.gen = base + line.length;
  charge(budget, LINE_STEPS);
  let current: number[] = [];
  let next: number[] = [];

  const add = (list: number[], s: number, i: number, gen: number): boolean => {
    const stack = [s];
    let visited = 0;
    while (stack.length > 0) {
      const id = stack.pop()!;
      if (mark[id] === gen) continue;
      mark[id] = gen;
      visited++;
      const st = states[id]!;
      if (st.k === "match") {
        // The work is done and the line matched: the match stands, and the
        // overrun (if any) stops the NEXT line. Charging in a `finally` threw
        // over this return and turned a found match into "pattern too
        // expensive" (code review, 2026-12-24).
        spend(budget, visited);
        return true;
      }
      if (st.k === "split") {
        stack.push(st.b, st.a);
      } else if (st.k === "assert") {
        if (assertHolds(st.kind, line, i)) stack.push(st.out);
      } else {
        list.push(id);
      }
    }
    charge(budget, visited);
    return false;
  };

  let i = 0;
  // Resumable: a pause returns before position i's work, so resuming re-enters
  // the loop at the same i (the increment runs only at the end of an
  // iteration). The positions' generations were reserved above, so no other
  // line can reuse them while this one is paused.
  const step = (): boolean | Paused => {
    for (; ; i++) {
      if (pausable && (budget.sinceYield ?? 0) >= SLICE_STEPS) return new Paused(step);
      // Generation base+i marks states reached at position i; `current` may
      // already hold threads carried over from i-1, so the fresh start shares
      // the marks.
      if (add(current, start, i, base + i)) return true;
      if (i === line.length) return false;
      charge(budget, current.length + 1);
      const ch = line[i]!;
      next.length = 0;
      for (const id of current) {
        const st = states[id] as { k: "char"; test: CharTest; out: number };
        if (st.test(ch) && add(next, st.out, i + 1, base + i + 1)) return true;
      }
      [current, next] = [next, current];
    }
  };
  return step();
}
