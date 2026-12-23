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
 *   CL-1  every registered command is offered (the fragment module's through
 *         FRAGMENT_COMMANDS — CL-3)
 *   CL-2  every offered command is registered, or handled by the client itself
 *   CL-3  the fragment commands answer "Command not found" until the player
 *         has AIDA intel or a fragment. Maintainer, 2026-12-22: "keep those
 *         commands hidden until the player actually has said information about
 *         them". So none is in the static list (three were — Tab completion
 *         told every new player the secret); all six are in FRAGMENT_COMMANDS,
 *         merged only when `$fragmentAccess`; every reader uses the merge; and
 *         the store is fed by the auth ack and `commands:unlocked`, reset on
 *         teardown. The server half is verify-fragment-command-visibility.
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
  const staticList = new Set([...term.slice(start, term.indexOf("];", start)).matchAll(/"([^"]+)"/g)].map((m) => m[1]!));
  const fStart = term.indexOf("const FRAGMENT_COMMANDS = [");
  const fragmentList = fStart < 0 ? new Set<string>()
    : new Set([...term.slice(fStart, term.indexOf("];", fStart)).matchAll(/"([^"]+)"/g)].map((m) => m[1]!));
  const offered = new Set([...staticList, ...fragmentList]);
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

  console.log("\nCL-3 — the fragment commands stay hidden until the player has the intel");
  const frag = [...registered].filter(([, hidden]) => hidden).map(([c]) => c);
  check("PRECONDITION: the fragment module registers six commands", frag.length === 6, frag.join(" "));
  const leaked = frag.filter((c) => staticList.has(c));
  check("none is in the static list everyone gets", leaked.length === 0, leaked.join(" ") || "none");
  const sameSet = frag.length === fragmentList.size && frag.every((c) => fragmentList.has(c));
  check("FRAGMENT_COMMANDS is exactly the module's commands", sameSet, [...fragmentList].join(" "));
  check("they are merged in only when fragmentAccess is true",
    /\$:\s*knownCommands\s*=\s*\$fragmentAccess\s*\?\s*\[\.\.\.KNOWN_COMMANDS,\s*\.\.\.FRAGMENT_COMMANDS\]\s*:\s*KNOWN_COMMANDS/.test(term));
  // Every reader goes through the merge: KNOWN_COMMANDS appears only in its
  // declaration and the merge itself.
  const directReads = (term.match(/\bKNOWN_COMMANDS\b/g) ?? []).length;
  check("Tab, the palette, suggestions and clickable output all read the merge", directReads === 3, `${directReads} mentions (declaration + merge = 3)`);
  check("  (each reader named)",
    /knownCommands\.filter\(/.test(term) && /\$:\s*paletteCommands\s*=\s*knownCommands\.map/.test(term) &&
    /extractSuggestedCommand\(result, knownCommands\)/.test(term) && /\$:\s*COMMAND_SET\s*=\s*new Set\(knownCommands\)/.test(term));
  const sockRel = "client/src/services/socket.ts";
  const sock = stripComments(readFileSync(new URL(`../../${sockRel}`, import.meta.url), "utf8"), sockRel);
  check("the store is set from the auth ack", /fragmentAccess\.set\(response\.fragmentAccess === true\)/.test(sock));
  check("raised by commands:unlocked", /this\.on\("commands:unlocked"[\s\S]{0,120}fragmentAccess\.set\(true\)/.test(sock));
  check("reset on teardown", /public disconnect\(\): void \{[\s\S]{0,200}fragmentAccess\.set\(false\)/.test(sock));
  const appRel = "client/src/App.svelte";
  const app = stripComments(readFileSync(new URL(`../../${appRel}`, import.meta.url), "utf8"), appRel);
  check("both auth paths apply the ack the same way", /socketService\.applyAuthAck\(response\)/.test(app) && /this\.applyAuthAck\(response\)/.test(sock));

  console.log(`\n=== ${pass} PASS / ${fail} FAIL ===`);
  process.stdout.write("", () => process.exit(fail > 0 ? 1 : 0));
}

main().catch((e) => { console.error(e); process.exit(1); });
