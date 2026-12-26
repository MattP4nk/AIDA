/**
 * calc / expr / math / set (code review 2026-12-26) — nothing a player types
 * is ever run as code.
 *
 * The expression engine evaluated arithmetic with
 * `Function("return (" + expr + ")")()` behind a character allowlist that
 * admitted every letter, dot and parenthesis: `calc process.exit()` stopped
 * the game server for everyone, and `process.mainModule.require(...)` loaded
 * any module. It is now one parser (utils/expressionEngine.ts evaluateExpression),
 * which also looks variables up by name instead of pasting their text in.
 *
 *   C1  calc's documented behaviour still holds — the help's own examples
 *   C2  identifiers that are not calc's names are errors, never JavaScript:
 *       a global function planted here is never called, `process.pid` is
 *       never the pid
 *   C3  no dynamic code evaluation anywhere: no Function(…), eval(…) or
 *       vm.run* in server/src, client/src or shared (comments stripped)
 *   C4  the help's string examples work (they answered themselves: any line
 *       that started and ended with a quote was taken as one string)
 *   C5  variables are values, not text (tenth review 2026-12-26): a negative
 *       one keeps its sign under **, a string holding " reads back, a name
 *       inside a string is not replaced, `t = "a=b"` assigns; number forms
 *       the old evaluation accepted (0xff, 0b101, 0o17, 1_000) still parse
 *
 * In-process, no DB, no dev server.
 * Run: npx tsx scripts/verify-calc-safety.ts
 */
import "reflect-metadata";
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { ExpressionEngine, evaluateExpression } from "../src/utils/expressionEngine";
import { stripComments } from "./lib/strip-comments";

let pass = 0, fail = 0;
function check(n: string, ok: boolean, d = "") {
  if (ok) pass++; else fail++;
  console.log(`  [${ok ? "PASS" : "FAIL"}] ${n}${d ? ` — ${d}` : ""}`);
}

function run(lines: string[]): Array<string | null> {
  const e = new ExpressionEngine();
  return lines.map((l) => { const r = e.evaluate(l); return r.success ? (r.result ?? "") : null; });
}

console.log("C1 — documented arithmetic");
{
  const cases: Array<[string, string]> = [
    ["2 + 3 * 4", "14"], ["sqrt(16)", "4"], ["sin(PI/2)", "1"], ["pow(2, 3)", "8"], ["sqrt(16) + pow(2,3)", "12"],
    ["PI * 2", "6.283185"], ["(1+2)*3", "9"], ["2**3**2", "512"], ["-2**2", "-4"], [".5 + 1.5", "2"], ["1e3/4", "250"],
    ["min(3, 1, 2)", "1"], ["max(3, 1, 2)", "3"], ["atan2(1, 1)", "0.785398"], ["abs(-7) + floor(2.7) + ceil(2.1) + round(2.5)", "15"],
    ["log10(1000) + log2(8)", "6"], ["5 <= 10", "true"], ["true + 1", "2"], ["10 / 4", "2.5"],
  ];
  const got = run(cases.map(([l]) => l));
  const bad = cases.flatMap(([l, want], i) => (got[i] === want ? [] : [`${l} → ${got[i]} (want ${want})`]));
  check(`${cases.length} documented expressions give their documented results`, bad.length === 0, bad.join(" | "));
  const vars = run(["x = 10", "y = x * 2", "x > 5 && y < 30", "z = 1/0", "z + 1"]);
  check("variables: assignment, use, logic, and a stored Infinity used again", JSON.stringify(vars) === JSON.stringify(["x = 10", "y = 20", "true", "z = Infinity", "Infinity"]), JSON.stringify(vars));
  const r = Number(run(["random() * 100"])[0]);
  check("random() * 100 is in [0, 100)", r >= 0 && r < 100, String(r));
}

console.log("\nC2 — any other name is an error, never JavaScript");
{
  let called = 0;
  (globalThis as Record<string, unknown>).calcSentinel = () => { called++; return 1; };
  const attacks = [
    "calcSentinel()", "calcSentinel() + 1", "globalThis.calcSentinel()", "process.pid", "process.exit", "this",
    "constructor", "toString()", "__proto__", "Math.sin(1)", "sqrt.constructor", "sin.call(0, 1)", "1 + calcSentinel()",
    "x = calcSentinel()", "calcSentinel() > 0", "\"a\" + calcSentinel()", "min(calcSentinel())", "[1,2]", "{}", "a => 1", "1; calcSentinel()",
  ];
  const got = run(attacks);
  const answered = attacks.flatMap((a, i) => (got[i] === null ? [] : [`${a} → ${got[i]}`]));
  check(`${attacks.length} inputs naming anything but calc's own words are refused`, answered.length === 0, answered.join(" | "));
  check("a global function those inputs name was never called (the old engine called it)", called === 0, `called ${called}×`);
  const pid = run(["process.pid"])[0];
  check("`calc process.pid` is not the server's pid", pid !== String(process.pid), String(pid));
  let threw = "";
  try { evaluateExpression("process + 1"); } catch (e) { threw = (e as Error).message; }
  check("the parser names the unknown word", /Unknown name: process/.test(threw), threw);
  delete (globalThis as Record<string, unknown>).calcSentinel;
  const malformed = run(["1 +", "(1", "2 3", "1 2 +", ")", "sqrt(", "pow(2,)", ""]);
  check("malformed arithmetic is an error, not a guess", malformed.slice(0, 7).every((x) => x === null), JSON.stringify(malformed));
}

console.log("\nC3 — no dynamic code evaluation anywhere");
{
  const roots = ["src", "../client/src", "../shared"];
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (name === "node_modules" || name === "dist") continue;
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(ts|svelte)$/.test(name) && !name.endsWith(".d.ts")) files.push(p);
    }
  };
  roots.forEach(walk);
  const sink = /\bFunction\s*\(|\beval\s*\(|\bvm\.run\w*\s*\(|\brunIn(?:New|This)Context\b/;
  const hits = files.filter((f) => sink.test(stripComments(readFileSync(f, "utf8"), f)));
  check(`no Function(…), eval(…) or vm.run* in ${files.length} source files`, files.length > 200 && hits.length === 0, hits.join(", "));
  // The pattern can match: the engine's own doc comment names the old call.
  check("CONTROL: the pattern matches the old call (it is in a comment, stripped above)", sink.test(readFileSync("src/utils/expressionEngine.ts", "utf8")));
}

console.log("\nC4 — the help's string examples");
{
  const got = run(['name = "Alice"', 'greeting = "Hello " + name', '"hello" == "world"', '"a" == "a"', "'single'", '"x"']);
  check("concatenation joins, string comparison compares, a lone literal is a string",
    JSON.stringify(got) === JSON.stringify(['name = "Alice"', 'greeting = "Hello Alice"', "false", "true", '"single"', '"x"']), JSON.stringify(got));
}

console.log("\nC5 — variables are values, not text");
{
  const cases: Array<[string[], string | null]> = [
    [["x = -2", "x ** 2"], "4"],
    [["x = -2", "2 * x ** 2"], "8"],
    [["x = -2", "-x"], "2"],
    [[`s = 'say "hi"'`, "s"], `"say "hi""`],
    [[`s = 'say "hi"'`, `"<" + s + ">"`], `"<say "hi">"`],
    [["x = -2", `"x" + 1 + 2`], `"x12"`],
    [[`t = "a=b"`, "t"], `"a=b"`],
    [[`"a+b"`], `"a+b"`],
    [[`"a == b" == "a == b"`], "true"],
    [[`"he said \\"no\\""`], `"he said "no""`],
    [["0xff + 0b101 + 0o17 + 1_000"], String(255 + 5 + 15 + 1000)],
    [["y = x == 3"], null],
    [["x = 3", "y = x == 3", "y"], "true"],
    [["PI = 3", "PI"], "3"],
    [["sin = 2", "sin(0) + sin"], "2"],
    [["true = 1"], null],
    [[`"a" * 2`], null],
    [[`"a" - 1`], null],
    [["varsity = 4", "varsity"], "4"],
  ];
  const bad = cases.flatMap(([lines, want]) => {
    const got = run(lines).at(-1);
    return got === want ? [] : [`${lines.join(" ; ")} → ${got} (want ${want})`];
  });
  check(`${cases.length} variable, string and number-form cases`, bad.length === 0, bad.join(" | "));
}

void (async () => {
console.log("\nC6 — `set` stores as typed, `=` calculates, calc's name rule holds (reviews 11, 12, 13, 14)");
{
  const { MathCommandsModule } = await import("../src/services/commandModules/mathCommands");
  const m = new MathCommandsModule();
  const ctx = { userId: `calc-c6-${process.pid}` } as never;
  const set = async (...args: string[]) => {
    const r = await m.execute({ command: "set", args } as never, ctx);
    return { ok: r.success, text: Array.isArray(r.output) ? r.output.join("\n") : String(r.output ?? r.error ?? "") };
  };
  const engine = (m as unknown as { getEngine(u: string): ExpressionEngine }).getEngine(`calc-c6-${process.pid}`);
  const val = (e: string) => { const r = engine.evaluate(e); return r.success ? r.result : `ERR ${r.error}`; };
  const outs = [await set("x", "10"), await set("y", "=", "x", "*", "2"), await set("name", "Alice"), await set("flag", "true"), await set("q", '"hi', 'there"')];
  check("`set x 10`, `set y = x * 2`, `set name Alice`, `set flag true`, `set q \"hi there\"`",
    outs.every((o) => o.ok) && val("y") === "20" && val("name") === '"Alice"' && val("flag") === "true" && val("q") === '"hi there"', JSON.stringify([...outs.map((o) => o.text), val("y"), val("name"), val("q")]));
  // Review 12: every value was an expression, so these turned into arithmetic
  // or were refused. Without `=` a value is stored as typed.
  const asTyped = [await set("date", "2026-12-26"), await set("phone", "555-1234"), await set("host", "my-server"), await set("who", "O'Brien"), await set("sum", "2+3")];
  check("without `=`, text stays text: a date, a phone number, a hyphenated host, O'Brien, `2+3`",
    asTyped.every((o) => o.ok) && val("date") === '"2026-12-26"' && val("phone") === '"555-1234"' && val("host") === '"my-server"' && val("who") === `"O'Brien"` && val("sum") === '"2+3"',
    JSON.stringify(["date", "phone", "host", "who", "sum"].map(val)));
  // Review 13: Number() dropped leading zeros and digits past 2^53; and any
  // value starting and ending with a quote lost both.
  const exact = [await set("pin", "0042"), await set("zip", "02134"), await set("id", "12345678901234567890"), await set("nan", "NaN"), await set("two", '"a"', "and", '"b"'), await set("neg", "-3.5")];
  check("identifiers stay text: 0042, 02134, a 20-digit id, NaN; -3.5 is a number; `\"a\" and \"b\"` keeps its quotes",
    exact.every((o) => o.ok) && val("pin") === '"0042"' && val("zip") === '"02134"' && val("id") === '"12345678901234567890"' && val("nan") === '"NaN"' && val("two") === '""a" and "b""' && val("neg") === "-3.5" && val("neg + 1") === "-2.5",
    JSON.stringify(["pin", "zip", "id", "nan", "two", "neg"].map(val)));
  // Review 14: "reads back exactly as typed" also made ordinary decimals
  // text, and calc then refused them.
  const decimals = [await set("rate", "0.50"), await set("one", "1.0"), await set("k", "1e3"), await set("half", ".5"), await set("zero", "0"), await set("safe", "900719925474099")];
  check("ordinary numbers are numbers: 0.50, 1.0, 1e3, .5, 0, 15 digits (calc can use them)",
    decimals.every((o) => o.ok) && val("rate * 2") === "1" && val("one + 1") === "2" && val("k") === "1000" && val("half + half") === "1" && val("zero + 1") === "1" && val("safe - 1") === "900719925474098",
    JSON.stringify(["rate * 2", "one + 1", "k", "half + half", "zero + 1", "safe - 1"].map(val)));
  // Review 16: review 15 counted EVERY digit, so an exact 16-digit whole
  // number and a tiny decimal became text.
  const exactLong = [await set("e15", "1000000000000000"), await set("tiny", "0.0000000000000001"), await set("max", "9007199254740991")];
  check("exact long numbers stay numbers: 1000000000000000, 0.0000000000000001, 2^53-1",
    exactLong.every((o) => o.ok) && val("e15 * 2") === "2000000000000000" && engine.getVariable("tiny")?.value === 1e-16 && val("max - 1") === "9007199254740990",
    JSON.stringify(["e15 * 2", "tiny", "max - 1"].map(val)));
  const over = [await set("big", "9007199254740993"), await set("inf", "1e999"), await set("phone", "+15551234567"), await set("idf", "12345678901234567890.0"), await set("plus", "+5")];
  check("identifiers Number() would change stay text: 16+ digits (with or without .0), an overflowing exponent, a leading + (review 15)",
    over.every((o) => o.ok) && val("big") === '"9007199254740993"' && val("inf") === '"1e999"' && val("phone") === '"+15551234567"' && val("idf") === '"12345678901234567890.0"' && val("plus") === '"+5"',
    JSON.stringify(["big", "inf", "phone", "idf", "plus"].map(val)));
  const del = await set("delete", "=", "5");
  check("`set delete = 5` assigns a variable named delete (not read as the delete command)", del.ok && engine.getVariable("delete")?.value === 5, del.text);
  const reserved = await set("true", "0");
  check("`set true 0` is refused (calc refused it; set did not)", !reserved.ok && /is a value/.test(reserved.text), reserved.text);
  check("…and `true` is still true", val("1 == true") === "true" && val("true") === "true", `${val("1 == true")} / ${val("true")}`);
  const typo = await set("z", "=", "x * nope");
  check("an `=` expression naming an unknown word is an error, not stored as text", !typo.ok && /Unknown name: nope/.test(typo.text) && /Unknown name: z/.test(String(val("z"))), typo.text);
  engine.setVariable("w", 5, "number");
  let threw = "";
  try { engine.setVariable("NaN", 1, "number"); } catch (e) { threw = (e as Error).message; }
  check("setVariable itself refuses a literal's name (the one writer)", /is a value/.test(threw), threw || "no throw");
  // Literals are read before names, so even a variable planted past the
  // writer cannot stand in for one.
  (engine as unknown as { variables: Map<string, unknown> }).variables.set("false", { name: "false", value: 7, type: "number" });
  check("a planted variable named `false` does not change `false`", val("false") === "false" && val("false + 1") === "1", `${val("false")} / ${val("false + 1")}`);
}

console.log(`\n=== ${pass} PASS / ${fail} FAIL ===`);
process.stdout.write("", () => process.exit(fail > 0 ? 1 : 0));
})().catch((e) => { console.error("HARNESS ERROR:", e); process.exit(1); });
