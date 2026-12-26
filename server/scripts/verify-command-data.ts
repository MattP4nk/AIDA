/**
 * `CommandResult.data` is typed, and what it carries is what its readers read.
 *
 * It was `any` from ~80 producers to a dozen client readers (2026-12-22).
 * Typing it against the READERS (shared/types/commandData.ts) turned up:
 *   - the chat dialog never had contacts: it read `initialData.contacts`,
 *     and from the terminal `initialData` was always `{ command }`;
 *   - `msg <user> <text>` typed in the terminal opened the chat dialog and
 *     sent nothing — the dialog never read the command it was given;
 *   - every `forum …` command opened the forum index (it looked for
 *     `forumId`/`postId`, which nothing sent);
 *   - MailDialog's decrypt ran `crack <id>`, the third-party attack, which
 *     never returns the body — it always failed; `requestDecryption`, the
 *     recipient's own path, had zero callers;
 *   - ~35 payloads no client read (forum bodies, votes, reports, the full
 *     user record on `status`, a whole HackResult spread into hack replies).
 *
 * CD-1 proves at the TYPE level that no producer hands `data` an `any`.
 * CD-3 drives the real wire with three players. Needs the dev server.
 */
import "reflect-metadata";
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import ts from "typescript";
import { io as ioClient } from "../../client/node_modules/socket.io-client/build/esm/index.js";
import { deleteRegisteredUsers } from "./lib/fixture-users";
import { runSocketCommand, replyText, type SocketCommandReply } from "./lib/socket-command";
import { stripComments } from "./lib/strip-comments";
import { quoteText } from "../../client/src/utils/quoteText";
import { forumNavigation } from "../../client/src/utils/forumNav";

const prisma = new PrismaClient();
const BASE = "http://localhost:3001";
let pass = 0, fail = 0;
function check(n: string, ok: boolean, d = "") {
  if (ok) { pass++; console.log(`  [PASS] ${n}${d ? ` — ${d}` : ""}`); }
  else { fail++; console.log(`  [FAIL] ${n}${d ? ` — ${d}` : ""}`); }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const here = (rel: string) => new URL(rel, import.meta.url).pathname;

/** The keys `CommandData` declares, read from the shared file itself. */
function declaredKeys(): Set<string> {
  const file = here("../../shared/types/commandData.ts");
  const src = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const keys = new Set<string>();
  src.forEachChild((n) => {
    if (ts.isInterfaceDeclaration(n) && n.name.text === "CommandData") {
      for (const m of n.members) if (m.name) keys.add(m.name.getText(src));
    }
  });
  return keys;
}

async function main() {
  console.log("\n=== CommandResult.data — typed, and read ===");
  const KEYS = declaredKeys();
  check("PRECONDITION: CommandData declares keys", KEYS.size > 10, `${KEYS.size} keys`);

  // ── CD-1 no producer passes `any` ──────────────────────────────────
  console.log("\nCD-1 — every `data` a command returns has a real type");
  {
    const cfgPath = here("../tsconfig.json");
    const cfg = ts.getParsedCommandLineOfConfigFile(cfgPath, {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: () => {} })!;
    const program = ts.createProgram(cfg.fileNames, cfg.options);
    const checker = program.getTypeChecker();
    const dir = here("../src/services/commandModules/");
    const files = [...readdirSync(dir).filter((f) => f.endsWith(".ts")).map((f) => dir + f), here("../src/services/commandProcessor.ts")];
    let sites = 0;
    const anyAt: string[] = [];
    const isAny = (t: ts.Type): boolean =>
      (t.flags & ts.TypeFlags.Any) !== 0 || (t.isUnion() && t.types.some(isAny));
    for (const f of files) {
      const sf = program.getSourceFile(f);
      if (!sf) { anyAt.push(`${f}: not in program`); continue; }
      const visit = (n: ts.Node) => {
        if (ts.isObjectLiteralExpression(n)) {
          const names = n.properties.map((p) => p.name?.getText(sf));
          const isResult = names.includes("success") || names.includes("output");
          if (isResult) {
            for (const p of n.properties) {
              if (ts.isPropertyAssignment(p) && p.name.getText(sf) === "data") {
                sites++;
                if (isAny(checker.getTypeAtLocation(p.initializer))) {
                  anyAt.push(`${f.split("/").pop()}:${sf.getLineAndCharacterOfPosition(p.getStart()).line + 1}`);
                }
              }
            }
          }
        }
        // `...(cond ? { data: x } : {})` and similar: any `data:` whose value is `any`
        if (ts.isPropertyAssignment(n) && n.name.getText(sf) === "data" && ts.isObjectLiteralExpression(n.parent)) {
          const names = n.parent.properties.map((p) => p.name?.getText(sf));
          if (!names.includes("success") && !names.includes("output") && isAny(checker.getTypeAtLocation(n.initializer))) {
            const ctx = checker.getContextualType(n.parent);
            if (ctx && checker.typeToString(ctx).includes("CommandData")) {
              anyAt.push(`${f.split("/").pop()}:${sf.getLineAndCharacterOfPosition(n.getStart()).line + 1} (spread)`);
            }
          }
        }
        ts.forEachChild(n, visit);
      };
      visit(sf);
    }
    check("PRECONDITION: the scan found the producers", sites > 30, `${sites} result literals with data`);
    check("none of them is `any`", anyAt.length === 0, anyAt.join(", ") || `${sites} checked`);

    const shared = stripComments(readFileSync(here("../../shared/types/game.ts"), "utf8"), "game.ts");
    check("CommandResult.data is CommandData", /data\?:\s*CommandData;/.test(shared));
    const cd = stripComments(readFileSync(here("../../shared/types/commandData.ts"), "utf8"), "commandData.ts");
    check("and the contract itself has no `any`", !/\bany\b/.test(cd));
  }

  // ── CD-2 what the terminal does with a dialog command ──────────────
  console.log("\nCD-2 — dialog routing");
  {
    // The client is ESM and shared/types' `export *` does not survive the CJS
    // interop, so the module is transpiled here with its imports stubbed —
    // `resolveDialogCommand` uses none of them.
    const clientSrc = readFileSync(here("../../client/src/services/commandResult.ts"), "utf8")
      .replace(/^import [^;]+;$/gm, "");
    const js = ts.transpileModule(`const ReservedPID: any = {};\n${clientSrc}`, {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const { resolveDialogCommand } = (await import(
      `data:text/javascript;base64,${Buffer.from(js).toString("base64")}`
    )) as typeof import("../../client/src/services/commandResult");
    check("`msg bob hello` goes to the SERVER", resolveDialogCommand("msg bob hello") === null,
      JSON.stringify(resolveDialogCommand("msg bob hello")));
    check("`dm bob hi` too", resolveDialogCommand("dm bob hi") === null);
    check("bare `msg` opens the chat dialog", resolveDialogCommand("msg")?.dialog === "chat");
    check("`chat` opens the chat dialog", resolveDialogCommand("chat")?.dialog === "chat");
    const forum = resolveDialogCommand("forum read f1 p2");
    check("`forum read f1 p2` opens the forum WITH the command",
      forum?.dialog === "forum" && forum.data?.command.join(" ") === "forum read f1 p2", JSON.stringify(forum));

    const strip = (rel: string) => stripComments(readFileSync(here(rel), "utf8"), rel);
    const chat = strip("../../client/src/components/ChatDialog.svelte");
    const mail = strip("../../client/src/components/MailDialog.svelte");
    const forumSrc = strip("../../client/src/components/ForumDialog.svelte");
    check("ChatDialog loads its contacts with `chat`", /executeCommand\("chat"\)/.test(chat));
    check("ChatDialog no longer reads initialData", !/initialData/.test(chat));
    check("MailDialog decrypts with `mail decrypt`, not `crack`",
      /mail decrypt \$\{quoteText\(messageId\)\}/.test(mail) && !/`crack /.test(mail));
    check("MailDialog loads the same contacts with `chat`", /executeCommand\("chat"\)/.test(mail));
    check("and completes TO: from them on TAB",
      /on:keydown=\{completeRecipient\}/.test(mail) && /event\.key !== "Tab"/.test(mail) && /event\.preventDefault\(\)/.test(mail));
    const dialog = strip("../../client/src/components/AsciiDialog.svelte");
    check("the dialog focus trap leaves a Tab a field already handled",
      /case "Tab":\s*if \(event\.defaultPrevented\) break;/.test(dialog));
    check("ForumDialog runs the typed command", /initialData\?\.command/.test(forumSrc) && !/initialData\?\.forumId/.test(forumSrc));
    // Ninth review 2026-12-26: rebuilt from its words, the typed line lost
    // the spacing inside quoted text.
    const spaced = `forums reply f p1 "col1    col2"  end`;
    check("the forum route carries the line exactly as typed, spacing included", resolveDialogCommand(spaced)?.data?.line === spaced.trim(),
      JSON.stringify(resolveDialogCommand(spaced)?.data));
    check("ForumDialog runs that line, only its name made `forum` (was: its words rejoined)",
      /runCommand\(line\.replace\(\/\^\\S\+\/, "forum"\)\)/.test(forumSrc) && !/typed\.slice\(1\)\]\.join/.test(forumSrc));
    check("the forum list offers no search — a search is within a forum (`/` and its hint were there, every search refused)",
      /case "\/":\s*if \(nav\.forumId\)/.test(forumSrc) && /return "\[S\]can \[F\]orums \[ESC\]Close \[:\]Cmd";/.test(forumSrc));
    // Where a command leaves the dialog: forumNavigation (client/src/utils/forumNav.ts).
    const navs: Array<[string, ReturnType<typeof forumNavigation>]> = [
      ["forum access general", { forumId: "general", postId: "" }],
      ["forum access --proxy general", { forumId: "general", postId: "" }],
      ["forum --proxy access general", { forumId: "general", postId: "" }],
      [`forum read "general" "p1"`, { forumId: "general", postId: "p1" }],
      ["forum READ general p1", { forumId: "general", postId: "p1" }],
      ["forum access 'general'", { forumId: "general", postId: "" }],
      [`forum read 'general' "p1"`, { forumId: "general", postId: "p1" }],
      ["forum scan --proxy", { forumId: "", postId: "" }],
      ["forum", { forumId: "", postId: "" }],
      ["forum search general x", null],
      ["forum access", null],
      ["mail read 5", null],
    ];
    const navBad = navs.filter(([c, want]) => JSON.stringify(forumNavigation(c)) !== JSON.stringify(want)).map(([c]) => `${c} → ${JSON.stringify(forumNavigation(c))}`);
    check("forum navigation reads the command's values: a flag is never the forum, a quoted id is unquoted (was: `access --proxy general` → forum \"--proxy\")",
      navBad.length === 0, navBad.join(" | "));
    check("ForumDialog navigates with it, and only when the command worked",
      /if \(result\.success\) extractNavContext\(cmd\)/.test(forumSrc) && /forumNavigation\(cmd\)/.test(forumSrc));
  }

  // ── CD-3 the real wire ─────────────────────────────────────────────
  console.log("\nCD-3 — three players over the socket");
  const tag = `cd${Date.now().toString(36)}`;
  const sockets: Array<{ disconnect(): unknown }> = [];
  try {
    const register = async (name: string) => {
      const r = await fetch(`${BASE}/api/auth/register`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username: name, email: `${name}@fixture.invalid`, password: randomUUID() + "Aa1!" }),
      });
      const body: any = await r.json().catch(() => null);
      if (!body?.token) throw new Error(`register ${name}: ${r.status}`);
      const s = ioClient(BASE, { auth: { token: body.token }, transports: ["websocket"] });
      sockets.push(s);
      await new Promise<void>((res, rej) => {
        s.once("connect_error", rej);
        s.once("connect", () => s.emit("authenticated", (a: any) => (a?.success ? res() : rej(new Error(JSON.stringify(a))))));
      });
      return { id: body.user.id as string, name, s };
    };
    const a = await register(`${tag}a`);
    const b = await register(`${tag}b`);
    const c = await register(`${tag}c`);
    const run = async (who: { s: any }, cmd: string, ...args: string[]): Promise<SocketCommandReply> => {
      await sleep(400); // under the socket's 20-per-10s limit
      return runSocketCommand(who.s, cmd, { args });
    };
    const undeclared = (r: SocketCommandReply) =>
      r.data ? Object.keys(r.data).filter((k) => !KEYS.has(k)) : [];

    // Chat: `msg` answers with the message it sent (ChatDialog echoes it).
    const chatText = `cd-chat-${tag}`;
    const sent = await run(a, "msg", b.name, chatText);
    check("`msg` succeeds", sent.success === true, replyText(sent).slice(0, 80));
    const m = sent.data?.message;
    check("and answers with the sent message", !!m?.id && m.content === chatText && m.senderId === a.id,
      JSON.stringify(m ? { id: !!m.id, content: m.content } : null));
    check("its data carries only declared keys", undeclared(sent).length === 0, undeclared(sent).join(","));
    // `dm` / `message` are server synonyms of msg (the client routes them
    // here when they have arguments); before 2026-12-22 they were unknown.
    const viaDm = await run(a, "dm", b.name, `${chatText}-dm`);
    check("`dm <user> <text>` sends too", viaDm.success === true && viaDm.data?.message?.content === `${chatText}-dm`,
      replyText(viaDm).slice(0, 60));

    // Free text as the DIALOGS send it — one command string. The character
    // allowlist covered the whole line, so accents, `¿`, emoji, `;`, `&`,
    // `[`, `<` and backslashes were refused ("Command contains invalid
    // characters") until the end-of-Phase-7 review.
    const freeText = `¿Dónde está el archivo? ñ 🙂 a;b & [x] <y> ${tag}`;
    const chatLine = await run(a, `msg ${quoteText(b.name)} ${quoteText(freeText)}`); // ChatDialog's form (client utils/quoteText)
    check("chat free text with accents/emoji/;&[<> is sent (was refused)",
      chatLine.success === true && chatLine.data?.message?.content === freeText,
      `${replyText(chatLine).slice(0, 60)} | ${chatLine.data?.message?.content ?? ""}`);
    const typedLine = await run(a, `msg ${b.name} ${freeText}`); // the same, typed bare in the terminal
    check("…and typed bare in the terminal", typedLine.success === true && typedLine.data?.message?.content === freeText,
      `${replyText(typedLine).slice(0, 60)} | ${typedLine.data?.message?.content ?? ""}`);
    // validators.ts's "injection" blocklist refused these too (no shell exists).
    const codeText = `use \`ls -a\` then $(pwd) and a; rm it | rm ${tag}`;
    const codeLine = await run(a, `msg ${b.name} ${codeText}`);
    check("chat text with backticks, $( and `; rm` is sent (was refused)",
      codeLine.success === true && codeLine.data?.message?.content === codeText,
      `${replyText(codeLine).slice(0, 60)} | ${codeLine.data?.message?.content ?? ""}`);
    const slashBody = `path C:\\temp\\x ${tag}`;
    const mailLine = await run(a, `mail ${quoteText(b.name)} ${quoteText(`bs-${tag}`)} ${quoteText(slashBody)}`); // MailDialog's form
    check("a mail body with backslashes is sent (was refused)", mailLine.success === true, replyText(mailLine).slice(0, 80));
    const bsInbox = await run(b, "inbox");
    const bsMail = bsInbox.data?.messages?.find((x) => x.subject === `bs-${tag}`);
    check("and arrives verbatim", bsMail?.content === slashBody, JSON.stringify(bsMail?.content ?? null));
    // `;` is a shell operator since pipes (2026-12-25), not a name character:
    // `ls;rm -rf` is refused as chaining, and the name check needs a name.
    const refused = await run(a, "b@d -rf");
    check("CONTROL: a forbidden character in the command NAME is still refused",
      refused.success === false && /invalid characters/i.test(replyText(refused)), replyText(refused).slice(0, 60));
    const chained = await run(a, "ls;rm -rf");
    check("CONTROL: `ls;rm -rf` is refused too (chaining), and nothing runs",
      chained.success === false && /Chaining commands/.test(replyText(chained)), replyText(chained).slice(0, 60));

    // The conversation as ChatDialog loads it: oldest first (it came newest
    // first, so every conversation rendered upside down — MD5, 2026-12-22).
    const hist = await run(b, "chat", "history", a.id);
    const times = (hist.data?.messages ?? []).map((x) => new Date(x.timestamp).getTime());
    check("`chat history` is chronological (oldest first)",
      times.length >= 2 && times.every((t, i) => i === 0 || t >= times[i - 1]!), `${times.length} messages`);

    // Mail, encrypted. Encryption needs cryptography >= 10 (level = skill/10);
    // a fresh player has less, so the fixture sender is given some — on its
    // OWN progress row, deleted with it.
    await prisma.playerProgress.update({ where: { userId: a.id }, data: { cryptography: 30 } });
    const secret = `cd-secret-${tag}`;
    const mailed = await run(a, "mail", b.name, `subj-${tag}`, secret, "--encrypt");
    check("an encrypted `mail` succeeds", mailed.success === true, replyText(mailed).slice(0, 80));

    // Flags are the line splitter's (lineSyntax RAW_TEXT_COMMANDS): one before
    // the text or ending the line counts; in the middle it is a word. The
    // handlers searched their arguments, so `msg bob use -e to encrypt` went
    // encrypted as "use to encrypt" (sixth review 2026-12-26).
    const lastFromA = () => prisma.message.findFirst({ where: { senderId: a.id, recipientId: b.id }, orderBy: { timestamp: "desc" }, select: { content: true, isEncrypted: true, subject: true } });
    await run(a, `msg ${b.name} use -e to encrypt ${tag}`);
    const midFlag = await lastFromA();
    check("`msg <user> use -e to encrypt` sends all of it, in clear (was: encrypted, \"use to encrypt\")",
      midFlag?.content === `use -e to encrypt ${tag}` && midFlag.isEncrypted === false, JSON.stringify(midFlag));
    await run(a, `msg ${b.name} hush ${tag} -e`);
    const endFlag = await lastFromA();
    check("CONTROL: `msg <user> <text> -e` — the flag ending the line — still encrypts", endFlag?.isEncrypted === true && endFlag.content !== `hush ${tag}`, JSON.stringify(endFlag));
    // ChatDialog, encryption off, a message that starts or ends with the flag:
    // quoted (utils/quoteText), it is text. Sent bare, it set the flag.
    // …and the third is the escaping itself: quotes, `\"`, `\\` and a trailing backslash read back exactly.
    for (const text of [`-e is the flag ${tag}`, `run it with ${tag} -e`, `he said "no" then \\" and \\\\ ${tag} end\\`]) {
      await run(a, `msg ${quoteText(b.name)} ${quoteText(text)}`);
      const viaDialog = await lastFromA();
      check(`ChatDialog's form, encryption off: "${text.replace(tag, "…")}" arrives whole and in clear (was: encrypted, the flag word gone)`,
        viaDialog?.content === text && viaDialog.isEncrypted === false, JSON.stringify(viaDialog));
    }
    // Eighth review 2026-12-26: a long message is bounded by the line, not
    // by the per-word caps — quoted, a 540-character message was one argument
    // "too long (max 500)"; bare, a 51-word one had "too many arguments".
    {
      const longText = `${tag} ${"lorem ipsum dolor sit amet ".repeat(22)}end`; // ~620 characters
      await run(a, `msg ${quoteText(b.name)} ${quoteText(longText)}`);
      const viaDialog = await lastFromA();
      check(`ChatDialog's form: a ${longText.length}-character message arrives whole (was: "Argument 1 is too long (max 500 characters)")`,
        viaDialog?.content === longText, JSON.stringify(viaDialog?.content?.length));
      const manyWords = `${tag} ${Array.from({ length: 60 }, (_, i) => `w${i}`).join(" ")}`;
      await run(a, `msg ${b.name} ${manyWords}`);
      const typed = await lastFromA();
      check("typed bare in the terminal: a 61-word message arrives whole (was: \"Too many arguments (max 50)\")",
        typed?.content === manyWords, JSON.stringify(typed?.content));
    }
    // calc over the real wire (code review 2026-12-26): the engine ran what
    // it was given as JavaScript — `calc process.exit()` stopped this server.
    // A harmless read stands in: it answered 8, the length of Node's version.
    {
      const probe = await run(a, "calc process.version.length");
      const text = JSON.stringify(probe.output);
      check("`calc process.version.length` over the socket is an error, not the server's answer (was: 8)",
        probe.success === false && /Cannot read the expression/.test(text), text);
      const sum = await run(a, "calc sqrt(16) + pow(2,3)");
      check("CONTROL: calc still calculates over the socket", JSON.stringify(sum.output).includes("12") && sum.success === true, JSON.stringify(sum.output));
    }
    // The dialogs must really build their lines with it (the client is not run here).
    {
      const dlg = (f: string) => stripComments(readFileSync(`../client/src/components/${f}`, "utf8"), f);
      const chatSrc = dlg("ChatDialog.svelte"), mailSrc = dlg("MailDialog.svelte"), forumSrc = dlg("ForumDialog.svelte");
      const msgLines = [...chatSrc.matchAll(/`msg [^`]*`/g)].map((x) => x[0]);
      check("ChatDialog builds its msg line with quoteText for the recipient and the text, --encrypt only when on",
        msgLines.length === 1 && /^`msg \$\{quoteText\([^)]*\)\} \$\{quoteText\(content\)\}\$\{encryptEnabled \? " --encrypt" : ""\}`$/.test(msgLines[0]!), JSON.stringify(msgLines));
      const handEscaped = [chatSrc, mailSrc, forumSrc].filter((x) => /replace\(\/"\/g/.test(x)).length;
      // EVERY value a dialog puts in a social command line (eighth review
      // 2026-12-26: five report/search/register/tag lines still went bare):
      // quoteText, or a choice between string literals; a bare name is
      // followed to its `const` and judged by what it holds. Ids too (ninth
      // review): "a name ending in Id" passed nav.forumId, which held a typed
      // "--proxy".
      const judge = (expr: string, src: string, depth = 0): boolean => {
        const e = expr.trim();
        if (/^quoteText\([^]*\)$/.test(e)) return true;
        if (/^[^?]+\? "[^"]*" : "[^"]*"$/.test(e)) return true; // " --encrypt" or "", "up" or "down"
        const def = /^\w+$/.test(e) && depth < 3 ? new RegExp(`const ${e} = ([^;\\n]+);`).exec(src) : null;
        return def ? judge(def[1]!, src, depth + 1) : false;
      };
      const lines = [["ChatDialog", chatSrc], ["MailDialog", mailSrc], ["ForumDialog", forumSrc]].flatMap(([f, src]) =>
        [...src!.matchAll(/`(?:msg|dm|message|mail|forum|chat|contact)\b[^`]*`/g)].map((m) => ({ f: f!, src: src!, line: m[0] })));
      const unquoted = lines.flatMap(({ f, src, line }) =>
        [...line.matchAll(/\$\{([^{}]*)\}/g)].filter((m) => !judge(m[1]!, src)).map((m) => `${f}: ${line} — \${${m[1]}}`));
      check(`every value in the dialogs' ${lines.length} social command lines is quoteText(…) or a literal choice — ids included; no hand-rolled escaping left`,
        lines.length >= 20 && handEscaped === 0 && unquoted.length === 0,
        `hand-escaping files ${handEscaped}; ${lines.length} lines; unquoted ${JSON.stringify(unquoted)}`);
    }
    await run(a, `msg ${quoteText(b.name)} ${quoteText(`on ${tag}`)} --encrypt`);
    const dialogOn = await lastFromA();
    check("CONTROL: ChatDialog's form with encryption on encrypts", dialogOn?.isEncrypted === true, JSON.stringify(dialogOn));
    await run(a, `mail ${b.name} "midsubj-${tag}" "a body" that says --encrypt is off`);
    const midMail = await lastFromA();
    check("a mail body that mentions --encrypt is sent in clear, word kept",
      midMail?.subject === `midsubj-${tag}` && midMail.isEncrypted === false && midMail.content === "a body that says --encrypt is off", JSON.stringify(midMail));

    const inbox = await run(b, "inbox");
    const inMail = inbox.data?.messages?.find((x) => x.subject === `subj-${tag}`);
    check("the recipient's `inbox` lists it", !!inMail, `${inbox.data?.messages?.length ?? 0} messages`);
    check("encrypted: the inbox carries ciphertext, not the plaintext",
      !!inMail && inMail.isEncrypted === true && inMail.content !== secret,
      JSON.stringify(inMail ? { isEncrypted: inMail.isEncrypted } : null));

    const dec = await run(b, "mail", "decrypt", inMail?.id ?? "none");
    check("the recipient's `mail decrypt` returns the body", dec.success === true && dec.data?.content === secret,
      `success=${dec.success} content=${JSON.stringify(dec.data?.content)?.slice(0, 40)}`);

    const thief = await run(c, "mail", "decrypt", inMail?.id ?? "none");
    check("a third player's `mail decrypt` is refused", thief.success === false && thief.data?.content === undefined,
      replyText(thief).slice(0, 60));
    check("CONTROL: and its output does not contain the body", !replyText(thief).includes(secret));

    const chat = await run(b, "chat");
    check("the recipient's `chat` lists the sender as a contact",
      !!chat.data?.contacts?.some((x) => x.userId === a.id), `${chat.data?.contacts?.length ?? 0} contacts`);

    const status = await run(a, "status");
    check("`status` sends only the username", JSON.stringify(status.data) === JSON.stringify({ user: { username: a.name } }),
      JSON.stringify(status.data)?.slice(0, 80));

    for (const [name, r] of [["inbox", inbox], ["mail decrypt", dec], ["chat", chat], ["status", status]] as const) {
      check(`\`${name}\` data carries only declared keys`, undeclared(r).length === 0, undeclared(r).join(","));
    }
  } finally {
    for (const s of sockets) s.disconnect();
    await deleteRegisteredUsers(prisma).catch((e: unknown) => { fail++; console.log(`  [FAIL] cleanup — fixture users: ${(e as Error).message}`); });
  }

  console.log(`\n=== ${pass} PASS / ${fail} FAIL ===`);
  await prisma.$disconnect();
  process.stdout.write("", () => process.exit(fail > 0 ? 1 : 0));
}

main().catch(async (e) => {
  console.error(e);
  await deleteRegisteredUsers(prisma)
    .catch((err) => console.log(`  [FAIL] cleanup — fixture users: ${err instanceof Error ? err.message : err}`));
  await prisma.$disconnect();
  process.exit(1);
});
