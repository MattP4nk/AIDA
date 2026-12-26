/**
 * The admin panel's escaping (code review 2026-12-26).
 *
 * The panel (server/public/admin, served in development only) builds its
 * pages with innerHTML, and every player- or AI-written string goes through
 * `escHtml` (js/ui.js). Two gaps the review's sweep found:
 *
 *   AE-1  escHtml did not escape `'` — safe only while no attribute is
 *         single-quoted. It escapes all five now, so it is safe in any
 *         quoted attribute.
 *   AE-2  the mission form wrote an objective's `target` into value="…"
 *         unescaped. A target is a number or true today, but the form also
 *         edits missions the AI designed; it is escaped now.
 *
 * In-process: ui.js is loaded as a module with `document` stubbed (it binds
 * the modal's buttons at load).
 * Run: npx tsx scripts/verify-admin-escaping.ts
 */
import { readFileSync } from "node:fs";
import { stripComments } from "./lib/strip-comments";

let pass = 0, fail = 0;
function check(n: string, ok: boolean, d = "") {
  if (ok) pass++; else fail++;
  console.log(`  [${ok ? "PASS" : "FAIL"}] ${n}${d ? ` — ${d}` : ""}`);
}

async function main() {
  console.log("AE-1 — escHtml escapes every character that ends text or an attribute");
  (globalThis as Record<string, unknown>).document = { getElementById: () => null, querySelector: () => null, addEventListener: () => {} };
  const uiSrc = readFileSync("public/admin/js/ui.js", "utf8");
  const { escHtml } = (await import(`data:text/javascript;base64,${Buffer.from(uiSrc).toString("base64")}`)) as { escHtml: (s: unknown) => string };
  const hostile = `<img src=x onerror="a('b')">&`;
  const out = escHtml(hostile);
  check("< > \" ' & all escaped", out === "&lt;img src=x onerror=&quot;a(&#39;b&#39;)&quot;&gt;&amp;", out);
  check("null and undefined are empty, numbers are text", escHtml(null) === "" && escHtml(undefined) === "" && escHtml(3) === "3");

  console.log("\nAE-2 — the mission form escapes an objective's target");
  const missions = stripComments(readFileSync("public/admin/js/pages/missions.js", "utf8"), "missions.js");
  const targetAttr = /name="obj_target_\$\{idx\}" value="\$\{([^"]*)\}"/.exec(missions);
  check("value=\"${…}\" of obj_target goes through escHtml", !!targetAttr && /^escHtml\(/.test(targetAttr[1]!), targetAttr?.[1] ?? "attribute not found");

  console.log(`\n=== ${pass} PASS / ${fail} FAIL ===`);
  process.stdout.write("", () => process.exit(fail > 0 ? 1 : 0));
}

main().catch((e) => { console.error("HARNESS ERROR:", e); process.exit(1); });
