/**
 * Short-option parsing for the text utilities, GNU style.
 *
 * `shared/shell/args.ts` (`parseArgs`) has no short options that take a value:
 * `head -n 5` would come back as flag `n` plus positional "5". These commands
 * live on exactly that shape (`-n 5`, `-n5`, `-k2`, `-e PATTERN`), so they get
 * the getopt rules instead:
 *
 *   -abc        three flags
 *   -n 5, -n5   option `n` with value "5"
 *   --          end of options
 *   -           a positional (stdin, by convention)
 *   options may follow positionals (`grep root -i file`), as GNU permutes them
 *   -<digits>   positional, unless `numeric` names the option it stands for
 *               (`head -5` = `head -n 5`)
 */
export interface GetoptSpec {
  /** Letters that are plain flags. */
  flags: string;
  /** Letters that take a value. */
  values?: string;
  /** `-<digits>` is shorthand for this value option. */
  numeric?: string;
}

export interface Getopt {
  flags: Set<string>;
  /** Each value option's LAST value (`head -n 3 -n 5` reads 5, as GNU does). */
  values: Map<string, string>;
  /**
   * Every value given for each option, in order — for the options that
   * accumulate (`grep -e a -e b` searches for both). Reading only `values`
   * silently dropped all but the last (code review, 2026-12-24).
   */
  all: Map<string, string[]>;
  positionals: string[];
  /** A getopt-style message (`invalid option -- 'x'`) when the argv is malformed. */
  error?: string;
  /**
   * The value option the argv ended on, its value not yet given (`sort -rk`).
   * Set together with `error`; Tab completion reads it as "the next word is
   * this option's value, not an operand".
   */
  pending?: string;
}

export function getopt(argv: string[], spec: GetoptSpec): Getopt {
  const out: Getopt = { flags: new Set(), values: new Map(), all: new Map(), positionals: [] };
  const setValue = (c: string, value: string) => {
    out.values.set(c, value);
    out.all.set(c, [...(out.all.get(c) ?? []), value]);
  };
  const values = spec.values ?? "";
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--") {
      out.positionals.push(...argv.slice(i + 1));
      break;
    }
    if (arg === "-" || !arg.startsWith("-")) {
      out.positionals.push(arg);
      continue;
    }
    if (arg.startsWith("--")) {
      out.error = `unrecognized option '${arg}'`;
      return out;
    }
    if (/^-\d+$/.test(arg)) {
      if (spec.numeric) setValue(spec.numeric, arg.slice(1));
      else out.positionals.push(arg);
      continue;
    }
    for (let j = 1; j < arg.length; j++) {
      const c = arg[j]!;
      if (values.includes(c)) {
        const rest = arg.slice(j + 1);
        const value = rest !== "" ? rest : argv[++i];
        if (value === undefined) {
          out.error = `option requires an argument -- '${c}'`;
          out.pending = c;
          return out;
        }
        setValue(c, value);
        break;
      }
      if (!spec.flags.includes(c)) {
        out.error = `invalid option -- '${c}'`;
        return out;
      }
      out.flags.add(c);
    }
  }
  return out;
}
