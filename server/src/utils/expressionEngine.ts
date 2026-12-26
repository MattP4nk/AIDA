/**
 * Expression Engine - Server-side mathematical and logical expression evaluator
 * Handles arithmetic, variables, comparisons, and mathematical functions
 *
 * One parser for the whole language (code review 2026-12-26). It used to
 * paste each variable's value into the text and evaluate the result piece by
 * piece: arithmetic through `Function()` — `calc process.exit()` stopped the
 * server — and strings, comparisons and `&&`/`||` by splitting the text on
 * `+`, `==`, `&&`. So `x = -2; x ** 2` gave -4, a variable replaced the same
 * letter inside a string (`"x" + 1` → `"-21"`), a string holding `"` could
 * not be read back, and `t = "a=b"` was refused. Now variables are looked up
 * by name, strings are tokens, and nothing a player types is run as code.
 */

export interface Variable {
  name: string;
  value: any;
  type: "number" | "string" | "boolean";
}

export interface ExpressionResult {
  success: boolean;
  /** What to show the player — always text (an `any` here let a number through). */
  result: string | null;
  error?: string;
  type: string;
}

type Value = number | string | boolean;

export class ExpressionEngine {
  private variables: Map<string, Variable> = new Map();
  private readonly constants: Map<string, number> = new Map([
    ["PI", Math.PI],
    ["E", Math.E],
    ["PHI", 1.618033988749895], // Golden ratio
  ]);

  /**
   * Evaluate an expression and return the result
   */
  evaluate(expression: string): ExpressionResult {
    const cleanExpr = expression.trim();
    try {
      if (cleanExpr === "vars") return this.listVariables();
      if (cleanExpr === "clear vars") return this.clearVariables();
      if (cleanExpr.startsWith("delete ")) return this.deleteVariable(cleanExpr.substring(7).trim());

      // `name = expression` — one `=` that is not part of ==, !=, <=, >=.
      const assign = /^([^=<>!"']+?)\s*=(?!=)([^]*)$/.exec(cleanExpr);
      if (assign) return this.assign(assign[1]!.trim(), assign[2]!);

      // Formatted for display, like every other branch. The raw value went
      // out as-is: `calc 2+2` returned the NUMBER 4 as command output, and
      // formatCommandOutput's `.split` threw, so calc/expr/math answered
      // "Command execution failed" for every expression (the golden master
      // had recorded that as expected; found 2026-12-24).
      const value = this.evaluateExpression(cleanExpr);
      return { success: true, result: this.formatValue(value, typeOf(value)), type: typeOf(value) };
    } catch (error) {
      return {
        success: false,
        result: null,
        error: error instanceof Error ? error.message : "Unknown error",
        type: "error",
      };
    }
  }

  /** The value of an expression: a variable first, then a constant, by name. */
  private evaluateExpression(expression: string): Value {
    return evaluateExpression(expression, (name) => {
      const v = this.variables.get(name);
      if (v !== undefined) return v.value as Value;
      return this.constants.get(name);
    });
  }

  /**
   * List all variables
   */
  private listVariables(): ExpressionResult {
    if (this.variables.size === 0) {
      return {
        success: true,
        result: "No variables defined",
        type: "info",
      };
    }

    const vars: string[] = [];
    for (const [name, variable] of this.variables) {
      vars.push(
        `${name} = ${this.formatValue(variable.value, variable.type)} (${variable.type})`,
      );
    }

    return {
      success: true,
      result: vars.join("\n"),
      type: "info",
    };
  }

  /**
   * Clear all variables
   */
  private clearVariables(): ExpressionResult {
    const count = this.variables.size;
    this.variables.clear();
    return {
      success: true,
      result: `Cleared ${count} variable(s)`,
      type: "info",
    };
  }

  /**
   * Delete a specific variable
   */
  private deleteVariable(name: string): ExpressionResult {
    if (this.variables.has(name)) {
      this.variables.delete(name);
      return {
        success: true,
        result: `Deleted variable '${name}'`,
        type: "info",
      };
    } else {
      return {
        success: false,
        result: null,
        error: `Variable '${name}' not found`,
        type: "error",
      };
    }
  }

  /**
   * Format value for display
   */
  private formatValue(value: any, type: string): string {
    switch (type) {
      case "string":
        return `"${value}"`;
      case "boolean":
        return value ? "true" : "false";
      case "number":
        return Number.isInteger(value)
          ? value.toString()
          : value.toFixed(6).replace(/\.?0+$/, "");
      default:
        return String(value);
    }
  }

  /**
   * `name = expression`: evaluate it and store the result. `set name = …`
   * calls this directly rather than through evaluate()'s text dispatch, where
   * a variable called `delete` or `vars` would be read as that command.
   */
  assign(name: string, expression: string): ExpressionResult {
    try {
      const value = this.evaluateExpression(expression);
      this.setVariable(name, value, typeOf(value));
      return { success: true, result: `${name} = ${this.formatValue(value, typeOf(value))}`, type: "assignment" };
    } catch (error) {
      return { success: false, result: null, error: error instanceof Error ? error.message : "Unknown error", type: "error" };
    }
  }

  /**
   * Get variable value by name
   */
  getVariable(name: string): Variable | undefined {
    return this.variables.get(name);
  }

  /**
   * The ONE writer of a variable — `calc x = …` and `set` both come here, so
   * the name rule holds for both (`set true 0` got past a check that lived in
   * calc's assignment only; code review 2026-12-26, review 11). Throws.
   */
  setVariable(name: string, value: any, type?: string): void {
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(name)) {
      throw new Error("Invalid variable name. Use letters, numbers, and underscores only.");
    }
    if (["true", "false", "Infinity", "NaN"].includes(name)) {
      throw new Error(`"${name}" is a value, not a variable name.`);
    }
    const inferredType = type || typeof value;
    this.variables.set(name, {
      name,
      value,
      type: inferredType as "number" | "string" | "boolean",
    });
  }

  /**
   * Check if variable exists
   */
  hasVariable(name: string): boolean {
    return this.variables.has(name);
  }

  /**
   * Get all variables
   */
  getAllVariables(): Map<string, Variable> {
    return new Map(this.variables);
  }

  /**
   * Get help text for the expression engine
   */
  static getHelp(): string {
    return `Expression Engine Help:

Mathematical Operations:
  2 + 3 * 4          → 14
  sqrt(16)           → 4
  sin(PI/2)          → 1
  pow(2, 3)          → 8

Variables:
  x = 10             → Set variable
  y = x * 2          → Use variables
  vars               → List all variables
  delete x           → Delete variable
  clear vars         → Clear all variables

Strings:
  name = "Alice"     → String variable
  greeting = "Hello " + name → Concatenation

Comparisons:
  x > 5              → Boolean result
  x == 10 && y < 20  → Logical operations
  5 <= 10            → true
  "hello" == "world" → false

Built-in Constants:
  PI   → 3.14159... (π)
  E    → 2.71828... (e)
  PHI  → 1.61803... (φ, Golden ratio)

Mathematical Functions:
  Trigonometric:
    sin(x), cos(x), tan(x)
    asin(x), acos(x), atan(x), atan2(y,x)

  Basic:
    sqrt(x), abs(x), pow(x,y)
    floor(x), ceil(x), round(x)

  Logarithmic:
    log(x), log10(x), log2(x), exp(x)

  Utility:
    min(x,y), max(x,y), random()

Examples:
  calc 2 + 3 * 4              → 14
  calc x = 10                 → x = 10
  calc y = x * 2              → y = 20
  calc sqrt(16) + pow(2,3)    → 12
  calc PI * 2                 → 6.283185...
  calc x > 5 && y < 30        → true
  calc random() * 100         → Random 0-100`;
  }
}

function typeOf(value: Value): "number" | "string" | "boolean" {
  return typeof value === "string" ? "string" : typeof value === "boolean" ? "boolean" : "number";
}

/**
 * The functions calc knows, by name — looked up as own keys only, so
 * `constructor` or `__proto__` is an unknown name, not Object's member.
 */
const MATH_FUNCTIONS: Readonly<Record<string, (...xs: number[]) => number>> = {
  sin: Math.sin, cos: Math.cos, tan: Math.tan, asin: Math.asin, acos: Math.acos, atan: Math.atan, atan2: Math.atan2,
  sqrt: Math.sqrt, abs: Math.abs, floor: Math.floor, ceil: Math.ceil, round: Math.round,
  log: Math.log, log10: Math.log10, log2: Math.log2, exp: Math.exp, pow: Math.pow,
  min: Math.min, max: Math.max, random: Math.random,
};

type Token =
  | { k: "num"; v: number }
  | { k: "str"; v: string }
  | { k: "name"; v: string }
  | { k: "op"; v: string };

const TOKEN = new RegExp(
  [
    /\s*/.source,
    "(?:",
    // numbers: hex, binary, octal, decimal with _ separators and an exponent
    /(0[xX][0-9a-fA-F]+|0[bB][01]+|0[oO][0-7]+|(?:\d[\d_]*(?:\.[\d_]*)?|\.\d[\d_]*)(?:[eE][+-]?\d+)?)/.source,
    // "…" (\" and \\ escape, any other backslash is a character) or '…' (literal)
    /|("(?:[^"\\]|\\.)*"|'[^']*')/.source,
    /|([A-Za-z_]\w*)/.source,
    /|(\*\*|==|!=|<=|>=|&&|\|\||[-+*/(),<>])/.source,
    ")",
  ].join(""),
  "y",
);

function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let at = 0;
  while (!/^\s*$/.test(text.slice(at))) {
    TOKEN.lastIndex = at;
    const m = TOKEN.exec(text);
    if (!m) throw new Error(`Cannot read the expression at "${text.slice(at).trim().slice(0, 20)}"`);
    at = TOKEN.lastIndex;
    if (m[1] !== undefined) tokens.push({ k: "num", v: Number(m[1].replace(/_/g, "")) });
    else if (m[2] !== undefined) {
      const body = m[2].slice(1, -1);
      tokens.push({ k: "str", v: m[2][0] === '"' ? body.replace(/\\(["\\])/g, "$1") : body });
    } else if (m[3] !== undefined) tokens.push({ k: "name", v: m[3] });
    else tokens.push({ k: "op", v: m[4]! });
  }
  return tokens;
}

function toNumber(v: Value, op: string): number {
  if (typeof v === "string") throw new Error(`Text can't be used with ${op} (only + joins text)`);
  return Number(v); // true/false are 1/0, as they always were
}

function truthy(v: Value): boolean {
  return typeof v === "string" ? v.length > 0 : typeof v === "number" ? v !== 0 : v;
}

/**
 * Parse and evaluate one expression. `lookup` gives a variable's or a
 * constant's value; any other name is an error.
 *
 *   or      := and ("||" and)*
 *   and     := compare ("&&" compare)*
 *   compare := sum (("==" | "!=" | "<" | ">" | "<=" | ">=") sum)?
 *   sum     := product (("+" | "-") product)*      + joins if either side is text
 *   product := unary (("*" | "/") unary)*
 *   unary   := ("-" | "+") unary | power             so -2**2 is -(2**2)
 *   power   := primary ("**" unary)?                 right-associative
 *   primary := number | string | true | false | Infinity | NaN
 *            | function "(" [or ("," or)*] ")" | name | "(" or ")"
 */
export function evaluateExpression(text: string, lookup: (name: string) => Value | undefined = () => undefined): Value {
  const tokens = tokenize(text);
  let i = 0;
  const isOp = (v: string) => tokens[i]?.k === "op" && tokens[i]!.v === v;
  const expect = (v: string) => {
    if (!isOp(v)) throw new Error(`Expected "${v}" in the expression`);
    i++;
  };
  const or = (): Value => {
    let v = and();
    while (isOp("||")) { i++; const r = and(); v = truthy(v) || truthy(r); }
    return v;
  };
  const and = (): Value => {
    let v = compare();
    while (isOp("&&")) { i++; const r = compare(); v = truthy(v) && truthy(r); }
    return v;
  };
  const compare = (): Value => {
    const left = sum();
    const t = tokens[i];
    if (t?.k !== "op" || !["==", "!=", "<", ">", "<=", ">="].includes(t.v)) return left;
    i++;
    const right = sum();
    // Loose, as before: "5" == 5 is true.
    switch (t.v) {
      // eslint-disable-next-line eqeqeq
      case "==": return left == right;
      // eslint-disable-next-line eqeqeq
      case "!=": return left != right;
      case "<": return left < right;
      case ">": return left > right;
      case "<=": return left <= right;
      default: return left >= right;
    }
  };
  const sum = (): Value => {
    let v = product();
    while (isOp("+") || isOp("-")) {
      const op = tokens[i++]!.v;
      const r = product();
      v = op === "+" && (typeof v === "string" || typeof r === "string")
        ? String(v) + String(r)
        : op === "+" ? toNumber(v, "+") + toNumber(r, "+") : toNumber(v, "-") - toNumber(r, "-");
    }
    return v;
  };
  const product = (): Value => {
    let v = unary();
    while (isOp("*") || isOp("/")) {
      const op = tokens[i++]!.v;
      const r = unary();
      v = op === "*" ? toNumber(v, "*") * toNumber(r, "*") : toNumber(v, "/") / toNumber(r, "/");
    }
    return v;
  };
  const unary = (): Value => {
    if (isOp("-")) { i++; return -toNumber(unary(), "-"); }
    if (isOp("+")) { i++; return toNumber(unary(), "+"); }
    return power();
  };
  const power = (): Value => {
    const base = primary();
    if (!isOp("**")) return base;
    i++;
    return toNumber(base, "**") ** toNumber(unary(), "**");
  };
  const primary = (): Value => {
    const t = tokens[i++];
    if (t === undefined) throw new Error("The expression ends too soon");
    if (t.k === "num" || t.k === "str") return t.v;
    if (t.k === "op") {
      if (t.v !== "(") throw new Error(`Unexpected "${t.v}" in the expression`);
      const v = or();
      expect(")");
      return v;
    }
    if (isOp("(")) {
      if (!Object.hasOwn(MATH_FUNCTIONS, t.v)) throw new Error(`Unknown function: ${t.v}`);
      i++;
      const args: number[] = [];
      if (!isOp(")")) {
        args.push(toNumber(or(), t.v));
        while (isOp(",")) { i++; args.push(toNumber(or(), t.v)); }
      }
      expect(")");
      return MATH_FUNCTIONS[t.v]!(...args);
    }
    // Literals before names: no variable can stand in for one.
    if (t.v === "true") return true;
    if (t.v === "false") return false;
    if (t.v === "Infinity") return Infinity;
    if (t.v === "NaN") return NaN;
    const known = lookup(t.v);
    if (known !== undefined) return known;
    throw new Error(`Unknown name: ${t.v}`);
  };
  const v = or();
  if (i !== tokens.length) throw new Error("Unexpected text after the expression");
  return v;
}
