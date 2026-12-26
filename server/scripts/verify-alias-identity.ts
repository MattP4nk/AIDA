/**
 * Aliases hide who you are — in chat and mail, contacts, the forums and
 * hacking traces (maintainer, 2026-12-26).
 *
 * `alias create` charged 10000 credits and said "You are now hidden behind
 * this identity", but nothing outside aliasService read an alias
 * (getApparentIdentity had zero callers): every surface printed the real
 * username, and payloads carried the real User.id the chat files threads
 * under. `alias reveal` could never succeed either — it read skills from an
 * empty Json — and took the real username, so you had to know who someone
 * was to find out who they were.
 *
 *   AI-1  the rule (aliasService.publicIdentities): hidden behind the alias
 *         with an `alias:<id>` key, except to themselves, to a player who
 *         revealed them; null observer (a public surface) sees the alias
 *   AI-2  a typed name or key reaches the player: resolveName (username or
 *         alias), resolveKey; alias names follow the username rule and can
 *         collide with no username (both directions) or other alias
 *   AI-3  reveal works, by the alias name only, scored from the skill COLUMNS,
 *         with a cooldown after a failed roll;
 *         AI-3b DarkNet discovery had the same empty-Json read
 *   AI-4  chat: message:received, the msg echo, `chat` contacts, `chat
 *         history <alias key>`, typing — never the real name or id; a reply
 *         to the alias name arrives; the revealer sees the real name
 *   AI-5  mail: new_mail and the inbox name the alias
 *   AI-6  contacts: `contact add <alias>` echoes the alias
 *   AI-7  traces: trace.status, security.scan, the victim alert, bounties
 *   AI-8  forums: a handle that is another player's name or alias is refused,
 *         and an alias that is another player's handle;
 *         AI-8b an NPC handle never takes a player's account, name or alias
 *
 * Needs the dev server. Accounts are registered and deleted (the alias,
 * trace, backdoor and notifications cascade with them; the bounty is
 * deleted by id).
 * Run: npx tsx scripts/verify-alias-identity.ts
 */
import "reflect-metadata";
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { io as ioClient } from "../../client/node_modules/socket.io-client/build/esm/index.js";
import { deleteRegisteredUsers, trackFixtureUser } from "./lib/fixture-users";
import { runSocketCommand, replyText } from "./lib/socket-command";

const prisma = new PrismaClient();
const BASE = "http://localhost:3001";
let pass = 0, fail = 0;
function check(n: string, ok: boolean, d = "") {
  if (ok) pass++; else fail++;
  console.log(`  [${ok ? "PASS" : "FAIL"}] ${n}${d ? ` — ${d}` : ""}`);
}
type Sock = ReturnType<typeof ioClient>;

async function register(name: string): Promise<{ id: string; token: string; name: string; status: number }> {
  const r = await fetch(`${BASE}/api/auth/register`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: name, email: `${name}@fixture.invalid`, password: randomUUID() + "Aa1!" }),
  });
  const j: any = await r.json().catch(() => ({}));
  if (j?.user?.id) trackFixtureUser(j.user.id);
  return { id: j?.user?.id, token: j?.token, name, status: r.status };
}
async function connect(token: string): Promise<Sock> {
  const s = ioClient(BASE, { auth: { token }, transports: ["websocket"], reconnection: false });
  await new Promise<void>((res, rej) => { s.once("connect", () => s.emit("authenticate:request", () => res())); s.once("connect_error", rej); });
  return s;
}
const next = (s: Sock, ev: string, ms = 8000) =>
  new Promise<any>((res) => { const t = setTimeout(() => res(null), ms); s.once(ev, (d: unknown) => { clearTimeout(t); res(d); }); });
const cmd = (s: Sock, command: string, ...args: string[]) => runSocketCommand(s, command, { args, terminalCols: 100, timeoutMs: 20000 });

async function main() {
  const tag = `al${Date.now().toString(36)}`;
  const sockets: Sock[] = [];
  const bountyIds: string[] = [];
  try {
    const a = await register(`${tag}a`); // hides behind the alias
    const b = await register(`${tag}b`); // an observer
    const c = await register(`${tag}c`); // has revealed A
    if (!a.id || !b.id || !c.id) throw new Error(`registration failed: ${a.status} ${b.status} ${c.status}`);
    const aliasName = `${tag}Gh`;
    const alias = await prisma.playerAlias.create({ data: { userId: a.id, aliasName, revealedBy: [c.id] } });
    const KEY = `alias:${alias.id}`;
    const leaks = (x: unknown) => { const j = JSON.stringify(x ?? null); return j.includes(a.id) || j.toLowerCase().includes(a.name.toLowerCase()); };

    const { setupContainer, getService } = await import("../src/di/container");
    const TOKENS = await import("../src/di/tokens");
    const { Server: SocketIOServer } = await import("socket.io");
    const loggerMod: any = await import("../src/logger");
    setupContainer(new SocketIOServer() as any, prisma as any, (loggerMod.default ?? loggerMod) as any);
    const aliases = getService<any>(TOKENS.ALIAS_SERVICE);

    console.log("AI-1 — the rule");
    {
      const toB = await aliases.publicIdentity(a.id, b.id);
      const toA = await aliases.publicIdentity(a.id, a.id);
      const toC = await aliases.publicIdentity(a.id, c.id);
      const toWorld = await aliases.publicIdentity(a.id, null);
      check("to another player: the alias name and an alias: key", toB.name === aliasName && toB.id === KEY && toB.aliased, JSON.stringify(toB));
      check("to themselves: their own name and id", toA.name === a.name && toA.id === a.id, JSON.stringify(toA));
      check("to a player who revealed them: the real name", toC.name === a.name && toC.id === a.id, JSON.stringify(toC));
      check("on a public surface (no observer): the alias", toWorld.name === aliasName, JSON.stringify(toWorld));
      const plain = await aliases.publicIdentity(b.id, a.id);
      check("CONTROL: a player with no alias is themselves", plain.name === b.name && plain.id === b.id, JSON.stringify(plain));
    }

    console.log("\nAI-2 — names and keys reach the player; names cannot collide");
    {
      const byAlias = await aliases.resolveName(aliasName.toUpperCase());
      const byName = await aliases.resolveName(a.name);
      check("resolveName: the alias (any case) and the username both mean A", byAlias?.id === a.id && byName?.id === a.id, JSON.stringify([byAlias?.id === a.id, byName?.id === a.id]));
      check("resolveKey: an alias key is A; a plain id is itself", (await aliases.resolveKey(KEY)) === a.id && (await aliases.resolveKey(b.id)) === b.id);
      const asB = await aliases.createAlias(c.id, b.name.toUpperCase());
      const spaced = await aliases.createAlias(c.id, "two words");
      const taken = await aliases.createAlias(c.id, aliasName.toLowerCase());
      check("an alias may not be a username, have spaces, or repeat an alias (case ignored) — refused before any charge",
        // The MESSAGE, not just a failure: with the username check gone it
        // failed on "Insufficient credits" instead — a check that would also
        // have passed with the rule missing (its first control stayed green).
        /already in use/.test(asB.message) && /3-20 letters/.test(spaced.message) && /already in use/.test(taken.message),
        [asB, spaced, taken].map((r: any) => r.message).join(" | "));
      const reg = await register(aliasName.toLowerCase());
      check("a new username may not be an alias", reg.status === 409, `HTTP ${reg.status}`);
    }

    console.log("\nAI-3 — reveal, by the alias name, from the skill columns");
    {
      await prisma.playerAlias.update({ where: { id: alias.id }, data: { revealedBy: [] } });
      await prisma.playerProgress.update({ where: { userId: b.id }, data: { forensics: 7, socialEng: 8 } });
      const weak = await aliases.attemptReveal(b.id, aliasName);
      check("the skill check reads the columns (7 + 8 = 15/40; the Json read 0)", !weak.success && /15\/40/.test(weak.message), weak.message);
      const weakAgain = await aliases.attemptReveal(b.id, aliasName);
      check("too little skill spends no roll, so it starts no wait", /15\/40/.test(weakAgain.message), weakAgain.message);
      // Review 12: a real username was accepted, and its answer differed from
      // a hidden player's — a free test of who has an alias.
      const byUsername = await aliases.attemptReveal(b.id, a.name);
      const byNobody = await aliases.attemptReveal(b.id, `nobody${process.pid}`);
      check("a real username is not a way in, and answers exactly like a name nobody uses", !byUsername.success && byUsername.message.replace(a.name, "X") === byNobody.message.replace(`nobody${process.pid}`, "X"),
        `${byUsername.message} | ${byNobody.message}`);
      await prisma.playerProgress.update({ where: { userId: c.id }, data: { forensics: 60, socialEng: 60 } });
      const saved = aliases.roll;
      let r: any = null;
      try {
        aliases.roll = () => 1; // the roll fails
        const missed = await aliases.attemptReveal(c.id, aliasName);
        aliases.roll = () => 0; // …and would succeed now
        const retried = await aliases.attemptReveal(c.id, aliasName.toUpperCase());
        check("a failed roll starts a cooldown: the retry is refused, not re-rolled (review 12)", !missed.success && !retried.success && /Try again in 10 minutes/.test(missed.message) && /went cold/.test(retried.message),
          `${missed.message} | ${retried.message}`);
        // Review 13: the wait was written only after a failed roll, so
        // concurrent attempts all passed the check and each rolled.
        (aliases as any).revealCooldowns.clear();
        let rolls = 0;
        aliases.roll = () => { rolls++; return 1; };
        const burst = await Promise.all(Array.from({ length: 10 }, () => aliases.attemptReveal(c.id, aliasName)));
        check("ten concurrent attempts get ONE roll; the rest are told to wait", rolls === 1 && burst.filter((x: any) => /went cold/.test(x.message)).length === 9, `${rolls} rolls`);
        // Review 14: the wait was kept when anything after the claim threw —
        // a DB error after a SUCCESSFUL roll locked the player out with
        // nothing saved. Now only a failed roll keeps it.
        (aliases as any).revealCooldowns.clear(); // the burst's wait, passed
        aliases.roll = () => 0;
        const realPrisma = (aliases as any).prisma;
        (aliases as any).prisma = new Proxy(realPrisma, {
          get: (t, k) => k === "playerAlias"
            ? new Proxy(t.playerAlias, { get: (d, m) => m === "updateMany" ? async () => { throw new Error("db down"); } : Reflect.get(d, m) })
            : Reflect.get(t, k),
        });
        let threw = "";
        try { await aliases.attemptReveal(c.id, aliasName); } catch (e) { threw = (e as Error).message; } finally { (aliases as any).prisma = realPrisma; }
        check("a DB error after a successful roll releases the wait (the error still surfaces)", threw === "db down" && !(aliases as any).revealCooldowns.size, `threw "${threw}", ${(aliases as any).revealCooldowns.size} wait(s) held`);
        r = await aliases.attemptReveal(c.id, aliasName); // no clear: the retry works at once
        // Review 15: the wait was released after a success, so an attempt
        // that read the alias BEFORE the save passed the check afterwards,
        // rolled again and saved the reveal twice. B's alias read is held
        // until A has finished.
        await prisma.playerAlias.update({ where: { id: alias.id }, data: { revealedBy: [] } });
        (aliases as any).revealCooldowns.clear();
        let reads = 0, releaseB: () => void = () => {};
        const aDone = new Promise<void>((res) => { releaseB = res; });
        (aliases as any).prisma = new Proxy(realPrisma, {
          get: (t, k) => k === "playerAlias"
            ? new Proxy(t.playerAlias, { get: (d, m) => m === "findFirst" ? async (q: unknown) => { const n = ++reads; const got = await d.findFirst(q); if (n === 2) await aDone; return got; } : Reflect.get(d, m) })
            : Reflect.get(t, k),
        });
        try {
          const pA = aliases.attemptReveal(c.id, aliasName);
          const pB = aliases.attemptReveal(c.id, aliasName);
          const rA = await pA; releaseB(); const rB = await pB;
          const saved = (await prisma.playerAlias.findUniqueOrThrow({ where: { id: alias.id }, select: { revealedBy: true } })).revealedBy.filter((x) => x === c.id).length;
          check("an attempt overlapping a success does not roll again: the reveal is saved ONCE", rA.success && !rB.success && saved === 1, `${rA.message} | ${rB.message} | saved ${saved}×`);
          check("…and it is told \"you already know\", not that its lead went cold (review 16)", /already know this is/.test(rB.message), rB.message);
          // The in-memory wait is per process; the WRITE refuses a second copy
          // on its own. A stale alias read (another process, say) rolls and
          // saves again: the reveal must still be stored once.
          (aliases as any).revealCooldowns.clear();
          (aliases as any).prisma = new Proxy(realPrisma, {
            get: (t, k) => k === "playerAlias"
              ? new Proxy(t.playerAlias, { get: (d, m) => m === "findFirst" ? async (q: any) => { const got = await d.findFirst(q); return got && q?.where?.aliasName ? { ...got, revealedBy: [] } : got; } : Reflect.get(d, m) })
              : Reflect.get(t, k),
          });
          const stale = await aliases.attemptReveal(c.id, aliasName);
          (aliases as any).prisma = realPrisma;
          const savedAfterStale = (await prisma.playerAlias.findUniqueOrThrow({ where: { id: alias.id }, select: { revealedBy: true } })).revealedBy.filter((x) => x === c.id).length;
          check("a stale read that rolls again still leaves the reveal stored ONCE (the write guards itself)", stale.success && savedAfterStale === 1, `${stale.message} | saved ${savedAfterStale}×`);
        } finally {
          (aliases as any).prisma = realPrisma;
        }
      } finally {
        aliases.roll = saved;
      }
      check("CONTROL: the retry after the error reveals the alias at once", !!r?.success && r.realName === a.name, r?.message);
      const sc = await connect(c.token); sockets.push(sc);
      const byCmd = await cmd(sc, "alias", "reveal", aliasName);
      check("`alias reveal <alias name>` finds the player (it took the real username)", /already know this is/.test(replyText(byCmd)), replyText(byCmd));
    }

    console.log("\nAI-3b — the same empty-Json read, DarkNet discovery; and none left anywhere");
    {
      const discovery = getService<any>(TOKENS.DARKNET_DISCOVERY_SERVICE);
      await prisma.playerProgress.update({ where: { userId: a.id }, data: { hacking: 60, stealth: 50 } });
      const skilled = await discovery.checkSkillThreshold(a.id);
      const unskilled = await discovery.checkSkillThreshold(b.id);
      check("hacking 60 + stealth 50 opens the skill path (it read the empty Json: never); CONTROL: 5/5 does not", skilled === true && unskilled === false, `${skilled} / ${unskilled}`);
      const { readdirSync, readFileSync, statSync } = await import("node:fs");
      const { join } = await import("node:path");
      const { stripComments } = await import("./lib/strip-comments");
      const files: string[] = [];
      const walk = (d: string) => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) walk(p); else if (n.endsWith(".ts")) files.push(p); } };
      walk("src");
      const readers = files.filter((f) => /\bprogress\w*\??\.skills\b|\.skills as Record/.test(stripComments(readFileSync(f, "utf8"), f)));
      check(`no code reads PlayerProgress.skills (an empty Json) in ${files.length} files`, files.length > 150 && readers.length === 0, readers.join(", "));
    }

    const sa = await connect(a.token); sockets.push(sa);
    const sb = await connect(b.token); sockets.push(sb);
    const sc = sockets[0]!;

    console.log("\nAI-4 — chat");
    {
      const got = next(sb, "message:received");
      const sent = await cmd(sa, "msg", b.name, `hello ${tag}`);
      const m = await got;
      check("PRECONDITION: B received A's message", !!m && sent.success, replyText(sent));
      check("B sees the alias, keyed alias:… — no real name or id anywhere in it", m?.senderUsername === aliasName && m?.from === aliasName && m?.senderId === KEY && !leaks(m), JSON.stringify(m).slice(0, 200));

      const back = next(sa, "message:received");
      const reply = await cmd(sb, "msg", aliasName, `reply ${tag}`);
      const r = await back;
      check("B replies to the alias NAME and A gets it", reply.success && r?.content?.includes(`reply ${tag}`), replyText(reply));
      check("B's echo names the alias and carries its key, not A", !leaks(reply) && (reply as any).data?.message?.recipientId === KEY, `${replyText(reply)} ${JSON.stringify((reply as any).data?.message?.recipientId)}`);

      const contacts = await cmd(sb, "chat");
      const list = ((contacts as any).data?.contacts ?? []) as any[];
      check("B's chat contacts: the alias, keyed alias:… (the avatar is the alias's)", list.some((x) => x.userId === KEY && x.username === aliasName) && !leaks(list), JSON.stringify(list.map((x) => [x.userId, x.username])));
      const hist = await cmd(sb, "chat", "history", KEY);
      const msgs = ((hist as any).data?.messages ?? []) as any[];
      check("`chat history <alias key>` loads the thread, with no real name or id", msgs.length >= 2 && !leaks(msgs), `${msgs.length} messages; ${replyText(hist)}`);

      const typingAtB = next(sb, "typing:start", 4000);
      sa.emit("typing:start", { recipientId: b.id });
      const t1 = await typingAtB;
      check("A typing to B: B sees A's alias key", t1?.userId === KEY, JSON.stringify(t1));
      const typingAtA = next(sa, "typing:start", 4000);
      sb.emit("typing:start", { recipientId: KEY });
      const t2 = await typingAtA;
      check("B typing to the alias key reaches A", t2?.userId === b.id, JSON.stringify(t2));
      // Review 12: each relay awaits DB lookups, so a `stop` right behind a
      // `start` could overtake it and leave B seeing "typing" for good.
      const seen: string[] = [];
      const onStart = () => seen.push("start"), onStop = () => seen.push("stop");
      sb.on("typing:start", onStart); sb.on("typing:stop", onStop);
      const burst: string[] = [];
      for (let i = 0; i < 12; i++) { const ev = i % 2 ? "stop" : "start"; burst.push(ev); sa.emit(`typing:${ev}`, { recipientId: b.id }); }
      for (let i = 0; i < 15 && seen.length < burst.length; i++) await new Promise((r) => setTimeout(r, 100));
      sb.off("typing:start", onStart); sb.off("typing:stop", onStop);
      // Waiting events coalesce (review 13), so B may get fewer — or all of
      // them, when each relay finishes before the next packet lands: both
      // are right (review 14: asserting "fewer" was a timing bet). What must
      // hold: B's events are the sent ones, in order, ending on the last.
      for (let i = 0; i < 10 && seen.at(-1) !== "stop"; i++) await new Promise((r) => setTimeout(r, 100));
      let at = 0;
      for (const ev of seen) { while (at < burst.length && burst[at] !== ev) at++; at++; }
      check("a burst of start/stop: B gets an in-order subsequence of it, ending on the final stop", seen.length > 0 && seen.length <= burst.length && at <= burst.length && seen.at(-1) === "stop", seen.join());

      // Review 14: two keys naming one person (B types to A by the alias key
      // and by A's id). A stop folded into an early slot reached A before a
      // start queued behind it, leaving "typing" on.
      const atA: string[] = [];
      const aStart = () => atA.push("start"), aStop = () => atA.push("stop");
      sa.on("typing:start", aStart); sa.on("typing:stop", aStop);
      sb.emit("typing:start", { recipientId: KEY });
      sb.emit("typing:stop", { recipientId: a.id });
      sb.emit("typing:start", { recipientId: KEY });
      sb.emit("typing:stop", { recipientId: a.id });
      await new Promise((r) => setTimeout(r, 1200));
      sa.off("typing:start", aStart); sa.off("typing:stop", aStop);
      check("B typing to A by two keys: A's last event is B's last (stop)", atA.length > 0 && atA.at(-1) === "stop", atA.join());

      // Review 14: the rate limit ran before coalescing, so a stop after a
      // spent budget was dropped and B saw "typing" for good. LAST in this
      // section: it spends A's typing budget for the window.
      const shown = next(sb, "typing:start", 4000);
      sa.emit("typing:start", { recipientId: b.id });
      const shownEv = await shown;
      // Spend the shared budget on the other event that draws on it: starts
      // refused by the waiting cap no longer cost anything (review 16).
      for (let i = 0; i < 40; i++) sa.emit("state:request");
      const cleared = next(sb, "typing:stop", 3000);
      sa.emit("typing:stop", { recipientId: b.id });
      const clearedEv = await cleared;
      const spent = next(sb, "typing:start", 800);
      sa.emit("typing:start", { recipientId: b.id });
      const spentEv = await spent;
      check("CONTROL: the budget really is spent (a further start to B is refused)", !!shownEv && !spentEv, JSON.stringify([shownEv, spentEv]));
      check("…and the stop still reached B: a stop with something to clear is never refused", !!clearedEv, JSON.stringify(clearedEv));

      const atC = next(sc, "message:received");
      await cmd(sa, "msg", c.name, `hi ${tag}`);
      const mc = await atC;
      check("CONTROL: C, who revealed A, sees A's real name and id", mc?.senderUsername === a.name && mc?.senderId === a.id, JSON.stringify([mc?.senderUsername, mc?.senderId]));
    }

    console.log("\nAI-5 — mail");
    {
      const notice = next(sb, "message:new_mail");
      const sent = await cmd(sa, "mail", b.name, `"subj ${tag}"`, '"body"');
      const n = await notice;
      check("B's new-mail notice names the alias", sent.success && n?.senderUsername === aliasName && n?.senderId === KEY && !leaks(n), `${replyText(sent)} ${JSON.stringify(n).slice(0, 160)}`);
      const inbox = await cmd(sb, "inbox");
      const rows = ((inbox as any).data?.messages ?? []) as any[];
      check("B's inbox names the alias, never A", rows.some((x) => x.senderUsername === aliasName) && !leaks(rows) && !leaks(replyText(inbox)), `${rows.length} rows`);
    }

    console.log("\nAI-6 — contacts");
    {
      const add = await cmd(sb, "contact", "add", aliasName);
      check("`contact add <alias>` echoes the alias, not who it is", add.success && replyText(add).includes(aliasName) && !leaks(replyText(add)), replyText(add));
      const list = await cmd(sb, "contact", "list");
      check("B's contact list shows the alias", replyText(list).includes(aliasName) && !leaks(replyText(list)), replyText(list).slice(0, 160));
    }

    console.log("\nAI-7 — hacking traces");
    {
      const home = await prisma.user.findUniqueOrThrow({ where: { id: b.id }, select: { homeServerId: true, homeIp: true } });
      await prisma.activeTrace.create({ data: { targetId: a.id, initiatedBy: b.id, serverId: home.homeServerId!, evidenceLevel: 40, expiresAt: new Date(Date.now() + 3600_000) } });
      const status = replyText(await cmd(sb, "trace.status"));
      check("B's trace.status names its target by the alias", status.includes(aliasName) && !leaks(status), status.split("\n").find((l) => /Target:/.test(l)) ?? status.slice(0, 120));
      await prisma.backdoor.create({ data: { installerId: a.id, serverId: home.homeServerId!, accessLevel: 2 } });
      await prisma.playerProgress.update({ where: { userId: b.id }, data: { forensics: 100 } });
      const scan = replyText(await cmd(sb, "security.scan", home.homeIp!));
      check("security.scan names the installer by the alias", scan.includes(aliasName) && !leaks(scan), scan.split("\n").find((l) => /Installer/.test(l)) ?? scan.slice(0, 160));

      const hack = getService<any>(TOKENS.HACK_SERVICE);
      await hack.countermeasures.alertVictim(b.id, a.id, "fixture-srv", 95, "breached", []);
      const alert = await prisma.notification.findFirst({ where: { userId: b.id, type: "security_alert" }, orderBy: { createdAt: "desc" } });
      check("the victim alert names the intruder by the alias", !!alert && alert.message.includes(aliasName) && !leaks(alert.message), alert?.message);

      const faction = await prisma.faction.findFirst({ select: { id: true } });
      if (!faction) console.log("  [SKIP] no faction — the bounty check cannot run");
      else {
        const bounty = await prisma.bounty.create({ data: { targetUserId: a.id, targetUsername: a.name, issuedByFactionId: faction.id, reason: "fixture", rewardCredits: 1, rewardReputation: 1, expiresAt: new Date(Date.now() + 3600_000) } });
        bountyIds.push(bounty.id);
        const list = replyText(await cmd(sb, "bounties"));
        const row = list.split("\n").find((l) => l.includes("TARGET") && list.indexOf(bounty.id.slice(0, 16)) > -1 && l.includes(aliasName)) ?? "";
        check("`bounties` names the target by the alias — even a row stored with the real name", list.includes(aliasName) && !leaks(list), row || list.slice(0, 200));
        // Review 12: `bounty complete` without the hack printed the stored
        // (real) name in its error.
        const bounties = getService<any>(TOKENS.BOUNTY_SERVICE);
        const claimed = await bounties.claim(bounty.id, b.id);
        const done = await bounties.complete(bounty.id, b.id);
        check("`bounty complete` before the hack names the target by the alias, not the stored name",
          claimed?.ok !== false && done?.ok === false && String(done.error).includes(aliasName) && !leaks(done.error), `${JSON.stringify(claimed)} | ${done?.error}`);
      }
    }

    console.log("\nAI-8 — forums: a handle may not be someone else's name");
    {
      const forum = await prisma.forum.findFirst({ where: { securityLevel: 1, factionId: null, isHoneypot: false }, select: { id: true } });
      if (!forum) console.log("  [SKIP] no public forum");
      else {
        const access = getService<any>(TOKENS.FORUM_SERVICE).access;
        const err = async (p: Promise<unknown>) => { try { await p; return "OK"; } catch (e) { return `ERR ${(e as Error).message}`; } };
        const asAlias = await err(access.registerForumAccount(b.id, forum.id, aliasName));
        const asName = await err(access.registerForumAccount(b.id, forum.id, a.name));
        check("B may not register as A's alias or A's username", /another player's name/.test(asAlias) && /another player's name/.test(asName), `${asAlias} | ${asName}`);
        // …and the reverse (review 12): an alias may not be the handle
        // another player posts under.
        const handle = `h${process.pid}x${Date.now() % 100000}`;
        const reg = await err(access.registerForumAccount(c.id, forum.id, handle));
        const taken = await aliases.createAlias(b.id, handle.toUpperCase());
        check("B may not take C's forum handle as an alias (CONTROL: C registered it)", reg === "OK" && !taken.success && /already in use/.test(taken.message), `${reg} | ${taken.message}`);
      }
    }

    // Review 12: the NPC resolver matched an AI-invented handle to a PLAYER
    // by username, filed the NPC's posts under them and demoted them to npc.
    console.log("\nAI-8b — an NPC forum handle never takes a player's account, name or alias");
    {
      const { resolveNpcHandleUserId } = await import("../src/utils/aiUserIdentity");
      // Tracked like any fixture account: deleteRegisteredUsers in the
      // outer finally removes them, by id (never the player's own id).
      const keep = (id: string) => (id === a.id || id === b.id || id === c.id ? id : trackFixtureUser(id));
      {
        const asPlayer = keep(await resolveNpcHandleUserId(a.name.toLowerCase()));
        const asAlias = keep(await resolveNpcHandleUserId(aliasName.toLowerCase()));
        const rows = await prisma.user.findMany({ where: { id: { in: [a.id, asPlayer, asAlias] } }, select: { id: true, username: true, role: true } });
        const row = (id: string) => rows.find((r) => r.id === id);
        check("a handle equal to a player's name: a NEW npc account, and the player is untouched",
          a.name === a.name.toLowerCase() && asPlayer !== a.id && row(a.id)?.role === "player" && row(asPlayer)?.role === "npc" && row(asPlayer)?.username.toLowerCase() !== a.name.toLowerCase(),
          JSON.stringify(rows));
        check("a handle equal to an alias: the npc account does not take the alias's name either", row(asAlias)?.username.toLowerCase() !== aliasName.toLowerCase(), JSON.stringify(row(asAlias)));
        const again = await resolveNpcHandleUserId(a.name.toLowerCase());
        check("CONTROL: the same handle resolves to the same npc account next time", again === asPlayer, `${again} vs ${asPlayer}`);
        // Review 13: the fallback was the bare id `npc_forum_<handle>`, a legal
        // username for short handles — a player holding both names made that
        // handle fail for good.
        const h = `q${(Date.now() % 1e7).toString(36)}`;
        const p1 = await register(h), p2 = await register(`npc_forum_${h}`);
        let both = "";
        try { both = keep(await resolveNpcHandleUserId(h)); } catch (e) { both = `THREW ${(e as Error).message.slice(0, 80)}`; }
        const bothRow = await prisma.user.findUnique({ where: { id: both }, select: { username: true, role: true } }).catch(() => null);
        check("players holding the handle AND npc_forum_<handle>: the npc account still forms, under a name no player can hold",
          p1.status === 201 && p2.status === 201 && bothRow?.role === "npc" && bothRow.username.includes("#"), `${p1.status}/${p2.status} ${both} ${JSON.stringify(bothRow)}`);
      }
    }

    // Structural — these sites need a full hack or an NPC turn to reach. A
    // structural check proves the code names the shown identity, not that
    // the path runs; the live checks above cover the same helper.
    console.log("\nAI-9 — the sites not reached live name the shown identity (structural)");
    {
      const { readFileSync } = await import("node:fs");
      const { stripComments } = await import("./lib/strip-comments");
      const src = (f: string) => stripComments(readFileSync(`src/services/${f}`, "utf8"), f);
      const hs = src("hackService.ts"), cm = src("hackCountermeasureService.ts"), fc = src("forumContentService.ts");
      check("IDS level-3 report: the attacker as the owner sees them", /const shown = \(await shownAs\(attacker\.id, server\.ownerId\)\)\.name;[\s\S]{0,200}Attacker \$\{shown\}/.test(hs) && !/Attacker \$\{attacker\.username\}/.test(hs));
      check("bounty: stored, WANTED post and wanted notice use the public name; members' notices their own view",
        /targetUsername: publicName/.test(cm) && /`WANTED: \$\{publicName\}`/.test(cm) && /shownAs\(targetUserId, m\.userId\)/.test(cm) && !/\$\{target\.username\} is wanted/.test(cm));
      check("NPC forum memory records the handle, not the username", /username: playerHandle,/.test(fc) && !/username: player\.username/.test(fc));
    }
  } finally {
    for (const s of sockets) s.close();
    if (bountyIds.length) await prisma.bounty.deleteMany({ where: { id: { in: bountyIds } } }).catch((e) => { fail++; console.log(`  [FAIL] cleanup — bounty: ${e}`); });
    await deleteRegisteredUsers(prisma).catch((e) => { fail++; console.log(`  [FAIL] cleanup — ${e}`); });
  }
  console.log(`\n=== ${pass} PASS / ${fail} FAIL ===`);
  await prisma.$disconnect();
  process.stdout.write("", () => process.exit(fail > 0 ? 1 : 0));
}

main().catch((e) => { console.error("HARNESS ERROR:", e); process.exit(1); });
