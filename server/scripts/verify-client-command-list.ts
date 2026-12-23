/**
 * The client's command list (Terminal.svelte KNOWN_COMMANDS) against the
 * commands the server actually registers. Found during MD6 (2026-12-22).
 *
 * KNOWN_COMMANDS drives Tab completion, the command palette, and which words
 * in output become clickable. It is hand-kept, and had drifted:
 *   - 18 registered commands were missing — among them the very submit
 *     commands challenges tell the player to type (breach.extract,
 *     sweep.reveal, crack.storm.submit), so the instruction was not clickable
 *     and did not complete;
 *   - `pgrep` and `tutorial` were offered, and neither side handles them
 *     ("Command not found").
 *
 *   CL-1  every registered command is offered (except the fragment module's —
 *         see CL-3)
 *   CL-2  every offered command is registered, or handled by the client itself
 *   CL-3  LOUD, not counted: the fragment commands answer "Command not found"
 *         until the player has AIDA intel, yet a static list cannot know that.
 *         Open question in PLAN.md (MD6 follow-up). Prints what is exposed.
 *
 * No dev server or database needed. Run: npx tsx scripts/verify-client-command-list.ts
 */
import "reflect-metadata";
import { readFileSync } from "node:fs";
import { stripComments } from "./lib/strip-comments";

let pass = 0, fail = 0;
function check(n: string, ok: boolean, d = "") {
  if (ok) { pass++; console.log(`  [PASS] ${n}${d ? ` — ${d}` : ""}`); }
  else { fail++; console.log(`  [FAIL] ${n}${d ? ` — ${d}` : ""}`); }
}

async function main() {
  console.log("\n=== Client command list vs registered commands ===");
  const rel = "client/src/components/Terminal.svelte";
  const term = stripComments(readFileSync(new URL(`../../${rel}`, import.meta.url), "utf8"), rel);
  const start = term.indexOf("const KNOWN_COMMANDS = [");
  check("PRECONDITION: KNOWN_COMMANDS found", start >= 0);
  const offered = new Set([...term.slice(start, term.indexOf("];", start)).matchAll(/"([^"]+)"/g)].map((m) => m[1]!));
  check("PRECONDITION: the list parsed to something", offered.size > 50, `${offered.size} entries`);

  const { createAllModules } = await import("../src/services/commandModules/registry");
  const { FragmentCommandsModule } = await import("../src/services/commandModules/fragmentCommands");
  const registered = new Map<string, boolean>(); // command -> belongs to the hidden fragment module
  for (const m of createAllModules()) for (const c of m.commands) registered.set(c, m instanceof FragmentCommandsModule);
  check("PRECONDITION: the registry yields commands", registered.size > 100, `${registered.size} commands`);

  const missing = [...registered].filter(([c, hidden]) => !hidden && !offered.has(c)).map(([c]) => c);
  check("CL-1 every registered command is offered", missing.length === 0, missing.join(" ") || "none missing");

  // Client-side commands: Terminal handles these before sending anything.
  const clientHandled = (c: string) =>
    term.includes(`cmd === "${c}"`) || term.includes(`cmd.startsWith("${c}")`);
  const dead = [...offered].filter((c) => !registered.has(c) && !clientHandled(c));
  check("CL-2 every offered command is registered or handled by the client", dead.length === 0, dead.join(" ") || "none dead");
  const local = [...offered].filter((c) => !registered.has(c) && clientHandled(c));
  check("CL-2 PRECONDITION: the client-handled branch was exercised", local.length > 0, local.join(" "));

  const frag = [...registered].filter(([, hidden]) => hidden).map(([c]) => c);
  const exposed = frag.filter((c) => offered.has(c));
  console.log(`\n  [PENDING — not counted] CL-3 hidden fragment commands: ${exposed.length}/${frag.length} offered by the client`);
  console.log(`    offered: ${exposed.join(" ") || "none"}; withheld: ${frag.filter((c) => !offered.has(c)).join(" ") || "none"}`);
  console.log("    They answer 'Command not found' until the player has AIDA intel. Decision pending (PLAN.md, MD6 follow-up).");

  console.log(`\n=== ${pass} PASS / ${fail} FAIL ===`);
  process.stdout.write("", () => process.exit(fail > 0 ? 1 : 0));
}

main().catch((e) => { console.error(e); process.exit(1); });
