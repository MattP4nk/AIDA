/**
 * MD5 (maintainer decision, 2026-12-22) — who opens a dialog.
 *
 *   "Mail shouldn't open automatically but Chat messages should open the chat."
 *
 *   D-1  the rule (chatAutoOpenFocus): an incoming CHAT opens the chat dialog on
 *        its sender; MAIL never does; neither does a message from the backlog,
 *        nor one that arrives over another dialog, during a challenge, while a
 *        command runs, or while the player is typing.
 *   D-2  `chat <user>` names the conversation (it was a server usage error).
 *   D-3  the wiring: Terminal runs the rule on every liveMessages update and
 *        hands the focus to ChatDialog, which selects it; ChatDialog no longer
 *        files mail into chat conversations.
 *   D-4  server results open nothing: `openDialog` is gone from CommandResult and
 *        every command module (27 sites, most unreachable, the reachable ones
 *        opening a dialog over the answer just printed).
 *
 * No dev server needed. Run: npx tsx scripts/verify-md5-dialog-open.ts
 */
import { readFileSync, readdirSync } from "node:fs";
import { stripComments } from "./lib/strip-comments";

let pass = 0, fail = 0;
function check(n: string, ok: boolean, d = "") {
  if (ok) { pass++; console.log(`  [PASS] ${n}${d ? ` — ${d}` : ""}`); }
  else { fail++; console.log(`  [FAIL] ${n}${d ? ` — ${d}` : ""}`); }
}
const root = new URL("../..", import.meta.url).pathname;
const read = (rel: string) => stripComments(readFileSync(root + rel, "utf8"), rel);

async function main() {
  console.log("\n=== MD5 — dialogs open on the client's terms ===");
  // Bundled as verify-phase7-a8 does (shared/types interop).
  const { build } = await import("esbuild");
  const bundled = await build({
    stdin: { contents: 'export * from "./client/src/services/commandResult.ts";', resolveDir: root, loader: "ts" },
    bundle: true, format: "esm", platform: "neutral", write: false, logLevel: "silent",
  });
  const M: any = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0]!.text).toString("base64")}`);

  console.log("\nD-1 — the auto-open rule");
  const hasRule = typeof M.chatAutoOpenFocus === "function" && typeof M.chatFocusFromCommand === "function";
  check("the client module exports the rule and the focus parser", hasRule);
  if (hasRule) {
  const chatMsg = { id: "m1", subject: null, senderId: "u-bob", senderUsername: "bob" };
  const idle = { seen: false, dialogOpen: false, challengeActive: false, executing: false, typing: false };
  const f = M.chatAutoOpenFocus(chatMsg, idle);
  check("an incoming chat opens the dialog on its sender", f?.id === "u-bob" && f?.username === "bob", JSON.stringify(f));
  check("an empty-string subject is still chat", !!M.chatAutoOpenFocus({ ...chatMsg, subject: "  " }, idle));
  check("MAIL never opens anything", M.chatAutoOpenFocus({ ...chatMsg, subject: "Contract" }, idle) === null);
  const blockers: Array<keyof typeof idle> = ["seen", "dialogOpen", "challengeActive", "executing", "typing"];
  const leaked = blockers.filter((k) => M.chatAutoOpenFocus(chatMsg, { ...idle, [k]: true }) !== null);
  check("it never interrupts: backlog, another dialog, a challenge, a running command, typing",
    leaked.length === 0, leaked.join(", ") || `${blockers.length} blockers hold`);

  console.log("\nD-2 — `chat <user>` names the conversation");
  const cases: Array<[string[] | undefined, unknown]> = [
    [undefined, null], [["chat"], null],
    [["chat", "alice"], { username: "alice" }],
    [["chat", "history", "u-1", "alice"], { id: "u-1", username: "alice" }],
    [["chat", "history"], null],
  ];
  const wrong = cases.filter(([cmd, want]) => JSON.stringify(M.chatFocusFromCommand(cmd)) !== JSON.stringify(want));
  check(`all ${cases.length} forms resolve as specified`, wrong.length === 0, wrong.map((w) => JSON.stringify(w[0])).join(" "));
  const route = M.resolveDialogCommand("chat alice");
  check("`chat alice` routes to the chat dialog with its command (was: the server, a usage error)",
    route?.dialog === "chat" && JSON.stringify(route.data?.command) === '["chat","alice"]', JSON.stringify(route));
  } else {
    console.log("  [SKIP→FAIL] D-1/D-2 behaviour cannot run without the exports (counted above)");
  }

  console.log("\nD-3 — the wiring");
  const term = read("client/src/components/Terminal.svelte");
  const sub = term.slice(term.indexOf("liveMessages.subscribe("));
  check("Terminal runs the rule on every liveMessages update",
    /liveMessages\.subscribe\(/.test(term) && /maybeOpenChatFor\(messages\)/.test(sub.slice(0, sub.indexOf("});") + 3)));
  check("the rule is fed the real state (dialog, three challenges, executing, input)",
    /dialogOpen:\s*activeDialog !== "none"/.test(term) &&
    /\$activeHackSession\?\.active \|\| \$activeConnectionSession\?\.active \|\| \$activeFileChallenge\?\.active/.test(term) &&
    /executing:\s*isExecuting/.test(term) && /typing:\s*inputValue\.trim\(\) !== ""/.test(term));
  check("the first liveMessages value (backlog) is marked seen, not opened", /if \(!chatPrimed\)/.test(term));
  check("ChatDialog receives the focus", /<ChatDialog[^>]*focus=\{chatFocus\}/.test(term));
  const chatDlg = read("client/src/components/ChatDialog.svelte");
  check("ChatDialog selects it once contacts load", /loadContacts\(\)\.then\(applyFocus\)/.test(chatDlg));
  check("ChatDialog no longer files mail into chat conversations",
    /if \(msg\.subject && msg\.subject\.trim\(\) !== ""\) return;\s*addMessageToHistory\(msg\)/.test(chatDlg));

  console.log("\nD-4 — server results open nothing");
  const dir = root + "server/src/services/commandModules/";
  const sites = readdirSync(dir).filter((f) => f.endsWith(".ts"))
    .flatMap((f) => (read(`server/src/services/commandModules/${f}`).match(/openDialog\s*:/g) ?? []).map(() => f));
  check("no command module sets openDialog", sites.length === 0, sites.join(", ") || "0 sites");
  check("CommandResult has no openDialog", !/openDialog/.test(read("shared/types/game.ts")));
  check("Terminal does not read result.openDialog", !/result\.openDialog|result && result\.openDialog/.test(term));

  console.log(`\n=== ${pass} PASS / ${fail} FAIL ===`);
  process.stdout.write("", () => process.exit(fail > 0 ? 1 : 0));
}

main().catch((e) => { console.error(e); process.exit(1); });
