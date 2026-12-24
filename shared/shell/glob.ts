/**
 * AIDA Shell — glob patterns (`*`, `?`, `[...]`), matched against one name.
 *
 * Phase 9 step 4 uses it for `find -name`; step 7 (globbing in argv
 * expansion) is meant to reuse it. Matching is the two-pointer wildcard
 * algorithm: on a mismatch it resumes from the LAST `*` only, so cost is
 * O(name × pattern) at worst — no pattern can make it explode.
 *
 * Like fnmatch without FNM_PERIOD (what `find -name` uses), `*` and `?` match
 * a leading dot. Argv globbing, where a leading dot is special, will need a
 * flag for that.
 */

type GlobToken =
  | { t: "star" }
  | { t: "one" }
  | { t: "set"; negate: boolean; items: Array<[string, string]> }
  | { t: "lit"; ch: string };

export interface GlobOptions {
  ignoreCase?: boolean;
}

function tokenize(pattern: string): GlobToken[] {
  const out: GlobToken[] = [];
  for (let i = 0; i < pattern.length; i++) {
    const c = pattern[i]!;
    if (c === "*") {
      if (out[out.length - 1]?.t !== "star") out.push({ t: "star" });
    } else if (c === "?") {
      out.push({ t: "one" });
    } else if (c === "\\" && i + 1 < pattern.length) {
      out.push({ t: "lit", ch: pattern[++i]! });
    } else if (c === "[") {
      const set = parseSet(pattern, i);
      if (set) {
        out.push(set.token);
        i = set.end;
      } else {
        out.push({ t: "lit", ch: "[" }); // unterminated: a literal bracket, as the shell treats it
      }
    } else {
      out.push({ t: "lit", ch: c });
    }
  }
  return out;
}

function parseSet(p: string, start: number): { token: GlobToken; end: number } | null {
  let i = start + 1;
  let negate = false;
  if (p[i] === "!" || p[i] === "^") {
    negate = true;
    i++;
  }
  const items: Array<[string, string]> = [];
  let first = true;
  while (i < p.length) {
    let c = p[i]!;
    if (c === "]" && !first) return { token: { t: "set", negate, items }, end: i };
    first = false;
    if (c === "\\" && i + 1 < p.length) c = p[++i]!;
    if (p[i + 1] === "-" && p[i + 2] !== undefined && p[i + 2] !== "]") {
      items.push([c, p[i + 2]!]);
      i += 3;
    } else {
      items.push([c, c]);
      i++;
    }
  }
  return null;
}

function tokenMatches(tok: GlobToken, ch: string, ignoreCase: boolean): boolean {
  switch (tok.t) {
    case "one":
      return true;
    case "lit":
      return ignoreCase ? tok.ch.toLowerCase() === ch.toLowerCase() : tok.ch === ch;
    case "set": {
      const inSet = (c: string) => tok.items.some(([lo, hi]) => c >= lo && c <= hi);
      const hit = inSet(ch) || (ignoreCase && (inSet(ch.toLowerCase()) || inSet(ch.toUpperCase())));
      return tok.negate ? !hit : hit;
    }
    case "star":
      return false; // handled by the matcher
  }
}

/** True when the whole of `name` matches the glob `pattern`. */
export function globMatch(pattern: string, name: string, opts: GlobOptions = {}): boolean {
  const toks = tokenize(pattern);
  const ic = opts.ignoreCase === true;
  let t = 0;
  let n = 0;
  let starT = -1;
  let starN = 0;
  while (n < name.length) {
    const tok = toks[t];
    if (tok && tok.t === "star") {
      starT = t++;
      starN = n;
    } else if (tok && tokenMatches(tok, name[n]!, ic)) {
      t++;
      n++;
    } else if (starT >= 0) {
      t = starT + 1;
      n = ++starN;
    } else {
      return false;
    }
  }
  while (toks[t]?.t === "star") t++;
  return t === toks.length;
}
