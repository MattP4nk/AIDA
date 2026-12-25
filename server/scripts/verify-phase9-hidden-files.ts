/**
 * Phase 9 code review, decision "strict A" (maintainer, 2026-12-24): hidden
 * files are seen only after a sweep reveals them — and the sweep that reveals
 * them had to become solvable first.
 *
 *   H1  the anomaly scan (sweep, security 1-5): every missing name is in the
 *       journal residue, in pieces, tagged with its inode; pieces / decoys by
 *       security, order / no decoys by forensics; the tutorial's case.
 *       Before: hidden entries showed as [MISSING] and nothing else, while
 *       sweep.reveal demanded exact names.
 *   H2  listing modes against a real fixture: plain `ls` never lists a hidden
 *       file; `ls -a`, `find`, `grep -r` and Tab completion list it only once
 *       a sweep revealed it; reading it by exact name still works. Driven
 *       through the real modules and a real sweep + sweep.reveal. A reveal is
 *       stored (RevealedFile), so it outlives the session — it lived on the
 *       session, which a page reload destroys — and is the revealer's alone. A
 *       second sweep asks only for what is still hidden from this player. A
 *       file deleted between sweep and reveal does not sink the sweep.
 *   H3  wiring and content: analyze's exact lookup sees everything; the
 *       tutorial teaches sweep → sweep.reveal → ls -a; the forum post agrees.
 *
 * Fixture: two registered players; nodes in the first one's home, deleted by
 * id in `finally` (their RevealedFile rows go with them), the accounts by
 * deleteRegisteredUsers.
 *
 * Needs the dev server (registration). Run: npx tsx scripts/verify-phase9-hidden-files.ts
 */
import "reflect-metadata";
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { stripComments } from "./lib/strip-comments";
import { deleteRegisteredUsers } from "./lib/fixture-users";
import { parseScan, permutations } from "./lib/sweep-scan";

const prisma = new PrismaClient();
const BASE = "http://localhost:3001";
let pass = 0, fail = 0;
function check(n: string, ok: boolean, d = "") {
  if (ok) { pass++; console.log(`  [PASS] ${n}${d ? ` — ${d}` : ""}`); }
  else { fail++; console.log(`  [FAIL] ${n}${d ? ` — ${d}` : ""}`); }
}
const root = `${__dirname}/../../`;
const src = (p: string) => stripComments(readFileSync(`${root}${p}`, "utf8"), p);

async function main() {
  console.log("\n=== Phase 9 — hidden files: a solvable sweep, then strict A ===");
  const gen = await import("../src/services/fileAccessMinigameGenerator");

  // ── H1 ──
  console.log("\nH1 — the anomaly scan");
  const mkHidden = (name: string, i: number) => ({ id: `h${i}`, name, type: "file" as const, size: 300, createdAt: new Date("2026-08-01") });
  const mkVisible = (name: string) => ({ name, type: "file" as const, size: 200, createdAt: new Date("2026-08-01") });
  const NAMES = [".fw_maintenance.key", ".a", ".ssh", ".bash_history", ".x9", ".vault_index.db"];
  const VISIBLE = ["motd", "hosts", "passwd", "firewall.conf", "x"];
  const bad: Record<string, string[]> = { missing: [], pieces: [], order: [], decoys: [], limits: [], solution: [] };
  let trials = 0;
  for (let difficulty = 1; difficulty <= 5; difficulty++) {
    for (const forensics of [5, 30, 50, 70]) {
      for (let t = 0; t < 60; t++) {
        trials++;
        const hiddenNames = NAMES.filter(() => Math.random() < 0.5);
        if (hiddenNames.length === 0) hiddenNames.push(NAMES[t % NAMES.length]!);
        const hidden = hiddenNames.map(mkHidden);
        const visibleFiles = VISIBLE.slice(0, 1 + (t % VISIBLE.length)).map(mkVisible);
        const c = gen.generateAnomalyScanChallenge(difficulty, hidden, visibleFiles, { forensics });
        const p = parseScan(c.displayText);
        const tag = `d${difficulty} f${forensics} [${hiddenNames.join(",")}]`;
        if (p.missing.length !== hidden.length) bad.missing!.push(`${tag}: ${p.missing.length} missing rows`);
        if (c.solution !== [...hiddenNames].sort().join(" ")) bad.solution!.push(tag);
        // Each missing inode's own pieces rebuild exactly one of the hidden names.
        const want = new Set(hiddenNames);
        const rebuilt: string[] = [];
        for (const inode of p.missing) {
          const own = p.fragments.filter((f) => f.inode === inode).map((f) => f.text);
          const expectPieces = (name: string) => Math.min(gen.anomalyPiecesFor(difficulty), name.length);
          // Every ordering, at any forensics: which name the pieces make is
          // one question, whether forensics 30+ showed them in order another.
          // (Trying only the shown order at 30+ filed an out-of-order name as
          // "not rebuildable", so the order check below could never fail.)
          const candidates = permutations(own).map((x) => x.join(""));
          const hit = candidates.find((n) => want.has(n));
          if (!hit) { bad.pieces!.push(`${tag}: #${inode} ${JSON.stringify(own)}`); continue; }
          if (own.length !== expectPieces(hit)) bad.pieces!.push(`${tag}: #${inode} ${own.length} pieces for ${hit}`);
          if (forensics >= 30 && own.join("") !== hit) bad.order!.push(`${tag}: ${JSON.stringify(own)}`);
          rebuilt.push(hit);
        }
        if (rebuilt.sort().join(" ") !== c.solution) bad.pieces!.push(`${tag}: rebuilt ${rebuilt.join(" ")}`);
        // Decoys: only on inodes that are NOT missing, each a piece of that entry's name.
        const decoys = p.fragments.filter((f) => !p.missing.includes(f.inode));
        const wantDecoys = forensics >= 50 ? 0 : gen.anomalyDecoysFor(difficulty);
        if (decoys.length !== wantDecoys) bad.decoys!.push(`${tag}: ${decoys.length} decoys, want ${wantDecoys}`);
        for (const d of decoys) if (!(p.visible.get(d.inode) ?? "\u0000").includes(d.text)) bad.decoys!.push(`${tag}: decoy #${d.inode} "${d.text}" is not from that entry`);
        const clamped = Math.max(1, Math.min(5, difficulty));
        if (c.timeLimit !== (clamped <= 3 ? 90 : 60) || c.maxAttempts !== (clamped <= 3 ? 3 : 2)) bad.limits!.push(`${tag}: ${c.timeLimit}s ${c.maxAttempts}x`);
      }
    }
  }
  check(`every missing name is rebuildable from its own residue pieces (${trials} random scans, security 1-5 × forensics 5/30/50/70)`, bad.missing!.length === 0 && bad.pieces!.length === 0 && bad.solution!.length === 0, [...bad.missing!, ...bad.pieces!, ...bad.solution!].slice(0, 4).join(" | "));
  check("pieces per name follow security: 2 (1-2), 3 (3-4), 4 (5) — fewer only for a shorter name", [1, 2, 3, 4, 5].map(gen.anomalyPiecesFor).join(",") === "2,2,3,3,4");
  check("forensics 30+: a name's pieces are shown in order", bad.order!.length === 0, bad.order!.slice(0, 3).join(" | "));
  check("decoys: 0 / 0 / 1 / 2 / 3 by security, none at forensics 50+, each tagged with a visible entry and cut from its name",
    bad.decoys!.length === 0 && [1, 2, 3, 4, 5].map(gen.anomalyDecoysFor).join(",") === "0,0,1,2,3", bad.decoys!.slice(0, 3).join(" | "));
  check("time limit 90s (security ≤3) / 60s, attempts 3 / 2", bad.limits!.length === 0, bad.limits!.slice(0, 3).join(" | "));
  // The tutorial's case, exactly: the Training Gateway's /etc for a new player.
  const tut = gen.generateAnomalyScanChallenge(1, [mkHidden(".fw_maintenance.key", 0)], ["motd", "hosts", "passwd"].map(mkVisible), { forensics: 5 });
  const tp = parseScan(tut.displayText);
  const tutOwn = tp.fragments.map((f) => f.text);
  check("the tutorial's case (security 1, forensics 5): two pieces, no decoys, and one of their two orders is .fw_maintenance.key",
    tp.missing.length === 1 && tp.fragments.length === 2 && tp.fragments.every((f) => f.inode === tp.missing[0])
      && permutations(tutOwn).some((x) => x.join("") === ".fw_maintenance.key") && !tutOwn.includes(".fw_maintenance.key"),
    tut.displayText.slice(-3).join(" ⏎ "));
  check("the scan's hints say what the residue is and how to answer", tut.hints.some((h) => /journal/.test(h) && /sweep\.reveal/.test(h)), tut.hints.join(" | "));

  // ── H2 ──
  console.log("\nH2 — what lists a hidden file, before and after a sweep");
  const tag = `p9h${Date.now().toString(36)}`;
  const reg = await fetch(`${BASE}/api/auth/register`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: tag, email: `${tag}@fixture.invalid`, password: randomUUID() + "Aa1!" }),
  });
  const regBody: any = await reg.json();
  const me: string | undefined = regBody?.user?.id;
  const otherReg = await fetch(`${BASE}/api/auth/register`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: `${tag}o`, email: `${tag}o@fixture.invalid`, password: randomUUID() + "Aa1!" }),
  });
  const other: string | undefined = ((await otherReg.json()) as any)?.user?.id;
  check("PRECONDITION: fixture players registered", !!me && !!other, `${reg.status} ${otherReg.status}`);
  const nodeIds: string[] = [];
  try {
    if (!me || !other) throw new Error("no fixture player");
    const { homeServerId } = await prisma.user.findUniqueOrThrow({ where: { id: me }, select: { homeServerId: true } });
    const home = homeServerId!;
    const myDir = await prisma.fileSystemNode.findFirstOrThrow({ where: { serverId: home, name: tag, type: "directory" } });
    const base = `/home/${tag}`;
    const SECRET = `tok_${randomUUID().slice(0, 8)}`;
    // A hidden fixture is world content (createdBy null, readable by all), as
    // the files a sweep is for are: since decision A (fourth review) a player
    // always sees hidden entries THEY created, so one of theirs proves nothing.
    const mk = async (name: string, isHidden: boolean, content: string) => {
      const n = await prisma.fileSystemNode.create({
        data: { serverId: home, parentId: myDir.id, name, type: "file", content, size: content.length,
          permissions: isHidden ? { owner: 15, faction: 0, others: 5 } : { owner: 15, faction: 0, others: 0 },
          createdBy: isHidden ? null : me, isHidden },
      });
      nodeIds.push(n.id);
      return n;
    };
    const hiddenNode = await mk(".stash_notes", true, `pin ${SECRET}\n`);
    await mk("plain_notes.txt", false, "nothing here\n");

    const { setupContainer, getService } = await import("../src/di/container");
    const TOKENS = await import("../src/di/tokens");
    const { Server: SocketIOServer } = await import("socket.io");
    const loggerMod: any = await import("../src/logger");
    setupContainer(new SocketIOServer() as any, prisma as any, (loggerMod.default ?? loggerMod) as any);
    const fs = getService<any>(TOKENS.FILE_SERVICE);
    const progress = getService<any>(TOKENS.PLAYER_PROGRESS_REPOSITORY);
    const emitted: any[] = [];
    // A fresh object is what a page reload gives: the last socket closing
    // destroys the session and the next login builds a new one.
    const newSession = (): any => ({ userId: me, currentServerId: home, currentDirectory: base, homeServerId: home, terminals: [] });
    let session: any = newSession();
    const ctx: any = {
      userId: me, fileService: fs, playerProgress: progress, terminalWidth: 120,
      gameStateManager: { getSession: () => session },
      io: { to: () => ({ emit: (_e: string, p: any) => emitted.push(p) }) },
    };
    const sys: any = new (await import("../src/services/commandModules/systemCommands")).SystemCommandsModule();
    const text: any = new (await import("../src/services/commandModules/textCommands")).TextCommandsModule();
    const files: any = new (await import("../src/services/commandModules/fileAccessCommands")).FileAccessCommandsModule();
    const { completeLine } = await import("../src/services/shellCompletion");
    const exec = async (mod: any, command: string, args: string[]) => {
      const r = await mod.execute({ command, args }, ctx);
      return { ...r, text: Array.isArray(r.output) ? r.output.join("\n") : String(r.output ?? "") };
    };
    const deps: any = {
      gameStateManager: ctx.gameStateManager, fileService: fs,
      topology: { knownServerIps: async () => [] }, memory: { getGameProcesses: () => [] },
      shop: { getAllItems: async () => [], getPlayerInventory: async () => [] },
    };
    const complete = async (line: string) => (await completeLine(deps, me, line, line.length)).candidates.map((c: any) => c.value ?? c.text ?? String(c));

    const look = async () => ({
      ls: (await exec(sys, "ls", [base])).text,
      lsA: (await exec(sys, "ls", ["-a", base])).text,
      find: (await exec(text, "find", [base])).text,
      grepR: (await exec(text, "grep", ["-rl", SECRET, base])).text,
      tab: (await complete(`cat ${base}/.st`)).join(" "),
    });
    const before = await look();
    check("before a sweep: ls, ls -a, find and grep -r list no hidden file, and Tab does not complete it",
      before.ls.includes("plain_notes.txt") && !before.ls.includes(".stash_notes") && !before.lsA.includes(".stash_notes")
        && before.find.includes("plain_notes.txt") && !before.find.includes(".stash_notes") && !before.grepR.includes(".stash_notes") && before.tab === "",
      JSON.stringify(before));
    const byName = await exec(sys, "cat", [`${base}/.stash_notes`]);
    check("…but its exact name still opens it: knowing the name is the reward", byName.success && byName.text.includes(SECRET), byName.text.slice(0, 80));

    // A real sweep, read and answered the way a player does.
    await files.executeSweep(ctx, home, base, 5);
    const sent = emitted.filter((p) => p?.data?.challenge).pop()?.data?.challenge;
    check("PRECONDITION: the sweep sent a challenge", !!sent && Array.isArray(sent.displayText), JSON.stringify(emitted.at(-1)?.output ?? "").slice(0, 120));
    const scan = parseScan(sent?.displayText ?? []);
    const realHidden = (await prisma.fileSystemNode.findMany({ where: { parentId: myDir.id, isHidden: true }, select: { name: true } })).map((r) => r.name);
    const answers: string[] = [];
    for (const inode of scan.missing) {
      const own = scan.fragments.filter((f) => f.inode === inode).map((f) => f.text);
      const hit = permutations(own).map((x) => x.join("")).find((n) => realHidden.includes(n));
      if (hit) answers.push(hit);
    }
    check("the residue rebuilds every hidden name in the directory", answers.length === realHidden.length && realHidden.length >= 1, `${answers.join(" ")} / ${realHidden.join(" ")}`);
    const reveal = await exec(files, "sweep.reveal", answers);
    const stored = await prisma.revealedFile.findMany({ where: { userId: me }, select: { nodeId: true } });
    check("sweep.reveal accepts the rebuilt names, points at ls -a, and stores the reveal for this player",
      reveal.success && /ls -a/.test(reveal.text) && stored.length === 1 && stored[0]!.nodeId === hiddenNode.id, `${reveal.text.split("\n")[0]} / ${JSON.stringify(stored)}`);

    session = newSession();
    const after = await look();
    check("after the sweep — in a NEW session, as after a page reload: ls -a, find, grep -r and Tab see it; plain ls still does not",
      after.lsA.includes(".stash_notes") && after.find.includes(`${base}/.stash_notes`) && after.grepR.includes(".stash_notes")
        && after.tab.includes(".stash_notes") && !after.ls.includes(".stash_notes"),
      JSON.stringify(after));
    const names = async (mode: string) => (await fs.listDirectory(home, me, base, mode)).data.entries.map((e: any) => e.name as string);
    check("listDirectory modes: none hides even a revealed file, revealed shows it, all shows (analyze's exact lookup)",
      !(await names("none")).includes(".stash_notes") && (await names("revealed")).includes(".stash_notes") && (await names("all")).includes(".stash_notes"));
    // Another player's reveal is theirs: a row for `other` must not list it for me.
    const theirs = await mk(".their_find", true, "not yours\n");
    await prisma.revealedFile.create({ data: { userId: other, nodeId: theirs.id } });
    check("a reveal is the revealer's alone: another player's reveal does not list the file for me",
      !(await names("revealed")).includes(".their_find") && (await names("all")).includes(".their_find"));
    const parentLs = await fs.listDirectory(home, me, "/home", "none");
    const parentLsRevealed = await fs.listDirectory(home, me, "/home", "revealed");
    const countOf = (r: any) => r.data.entries.find((e: any) => e.name === tag)?.childCount;
    check("a directory's child count follows the same rule (the hidden file counts only once revealed)",
      typeof countOf(parentLs) === "number" && countOf(parentLsRevealed) === countOf(parentLs) + 1, `${countOf(parentLs)} → ${countOf(parentLsRevealed)}`);

    // A second sweep: only what is still hidden from ME. .their_find is still
    // hidden from me, so first reveal it by a sweep of its own.
    emitted.length = 0;
    await files.executeSweep(ctx, home, base, 5);
    const second = parseScan(emitted.filter((p) => p?.data?.challenge).pop()?.data?.challenge?.displayText ?? []);
    const secondRebuilt = second.missing.map((inode) => {
      const own = second.fragments.filter((f) => f.inode === inode).map((f) => f.text);
      return permutations(own).map((x) => x.join("")).find((n) => n === ".their_find" || n === ".stash_notes");
    });
    check("a second sweep asks only for what is still hidden from this player, and lists the revealed file as a visible row",
      second.missing.length === 1 && secondRebuilt[0] === ".their_find" && [...second.visible.values()].includes(".stash_notes"),
      `${JSON.stringify(secondRebuilt)} visible=${JSON.stringify([...second.visible.values()])}`);
    const secondReveal = await exec(files, "sweep.reveal", [".their_find"]);
    check("…and accepts the new name alone", secondReveal.success, secondReveal.text.split("\n")[0]);
    emitted.length = 0;
    await files.executeSweep(ctx, home, base, 5);
    const third = emitted.at(-1);
    check("once everything is revealed, a sweep reports a clean directory",
      third?.success === true && /No hidden anomalies/.test(String(third?.output)) && !third?.data?.challenge, String(third?.output).slice(0, 100));

    // A file deleted between sweep and sweep.reveal (a dungeon collapse, a
    // purge): the insert failed on its foreign key, and every retry with it,
    // so the solved sweep was lost (code review, 2026-12-24).
    const solve = async () => {
      emitted.length = 0;
      await files.executeSweep(ctx, home, base, 5);
      const sc = parseScan(emitted.filter((p) => p?.data?.challenge).pop()?.data?.challenge?.displayText ?? []);
      const hiddenNow = (await prisma.fileSystemNode.findMany({ where: { parentId: myDir.id, isHidden: true }, select: { name: true } })).map((r) => r.name);
      return sc.missing.map((inode) => permutations(sc.fragments.filter((f) => f.inode === inode).map((f) => f.text)).map((x) => x.join("")).find((n) => hiddenNow.includes(n)) ?? "?");
    };
    const dropNode = async (id: string) => {
      await prisma.fileSystemNode.delete({ where: { id } });
      nodeIds.splice(nodeIds.indexOf(id), 1);
    };
    const doomed = await mk(".doomed", true, "x\n");
    await mk(".survivor", true, "y\n");
    const pair = await solve();
    await dropNode(doomed.id);
    const partial = await exec(files, "sweep.reveal", pair);
    check("a file deleted mid-sweep: the solved sweep still reveals the survivor and says one is gone",
      partial.success && /1 hidden entry revealed/.test(partial.text) && /1 was deleted since the scan/.test(partial.text)
        && (await names("revealed")).includes(".survivor") && pair.sort().join(" ") === ".doomed .survivor",
      `${pair.join(" ")} → ${partial.text.replace(/\n/g, " ⏎ ")}`);
    const last = await mk(".last", true, "z\n");
    const lone = await solve();
    await dropNode(last.id);
    const none = await exec(files, "sweep.reveal", lone);
    const retry = await exec(files, "sweep.reveal", lone);
    check("…and when every file is gone: solved, nothing to reveal, the sweep ends (no endless retry)",
      none.success && /nothing left to reveal/.test(none.text) && !retry.success && /No active sweep session/.test(retry.text),
      `${none.text.split("\n")[0]} | ${retry.text}`);

    // Fourth review (2026-12-24). Two submissions at once: nothing serializes
    // one player's commands, and the session was deleted only after the
    // reveal write and the skill award, so both passed and both trained.
    const twin = await mk(".twin", true, "t\n");
    const twinAnswer = await solve();
    const [r1, r2] = await Promise.all([exec(files, "sweep.reveal", twinAnswer), exec(files, "sweep.reveal", twinAnswer)]);
    const twinRows = await prisma.revealedFile.count({ where: { userId: me, nodeId: twin.id } });
    check("two sweep.reveal submissions at once: exactly one is accepted (forensics trained once), the other finds no session",
      [r1, r2].filter((r) => r.success).length === 1 && [r1, r2].some((r) => !r.success && /No active sweep session/.test(r.text)) && twinRows === 1,
      `${r1.success}:${r1.text.split("\n")[0]} | ${r2.success}:${r2.text.split("\n")[0]}`);
    // The session is consumed up front, so a failed write must put it back,
    // or the "run it again" the message asks for finds nothing.
    const flaky = await mk(".flaky", true, "f\n");
    const flakyAnswer = await solve();
    const failingFs = Object.create(fs);
    failingFs.markRevealed = async () => { throw new Error("simulated write failure"); };
    const failed = await files.execute({ command: "sweep.reveal", args: flakyAnswer }, { ...ctx, fileService: failingFs });
    const flakyRetry = await exec(files, "sweep.reveal", flakyAnswer);
    check("a failed reveal write keeps the sweep: it says so, and the retry it asks for succeeds",
      flakyAnswer.join(" ") === ".flaky" && !failed.success && /could not be recorded/.test(String(failed.output))
        && flakyRetry.success && (await prisma.revealedFile.count({ where: { userId: me, nodeId: flaky.id } })) === 1,
      `${flakyAnswer.join(" ")} → ${String(failed.output)} → ${flakyRetry.text.split("\n")[0]}`);

    // The scan printed every child's name, size and date with no read check:
    // a file `ls` hid showed in its table, and an unreadable hidden one was
    // offered for reveal (fourth review, 2026-12-24).
    const mkTheirs = async (name: string, type: "file" | "directory", isHidden: boolean, permissions: object) => {
      const n = await prisma.fileSystemNode.create({
        data: { serverId: home, parentId: myDir.id, name, type, content: type === "file" ? "theirs\n" : null, size: 7,
          permissions, createdBy: other, isHidden },
      });
      nodeIds.push(n.id);
      return n;
    };
    await mkTheirs("locked_visible.txt", "file", false, { owner: 15, faction: 0, others: 0 });
    await mkTheirs(".locked_hidden", "file", true, { owner: 15, faction: 0, others: 0 });
    check("PRECONDITION: plain ls hides the unreadable visible file", !(await exec(sys, "ls", [base])).text.includes("locked_visible.txt"));
    emitted.length = 0;
    await files.executeSweep(ctx, home, base, 5);
    const onlyLocked = emitted.at(-1);
    check("a sweep whose only hidden entry is unreadable finds nothing to reveal",
      onlyLocked?.success === true && /No hidden anomalies/.test(String(onlyLocked?.output)), String(onlyLocked?.output).slice(0, 120));
    const openHidden = await mk(".open_hidden", true, "o\n");
    emitted.length = 0;
    await files.executeSweep(ctx, home, base, 5);
    const permScan = parseScan(emitted.filter((p) => p?.data?.challenge).pop()?.data?.challenge?.displayText ?? []);
    const permVisible = [...permScan.visible.values()];
    const permAnswer = permScan.missing.map((inode) => permutations(permScan.fragments.filter((f) => f.inode === inode).map((f) => f.text)).map((x) => x.join("")).find((n) => n === ".open_hidden" || n === ".locked_hidden") ?? "?");
    check("the scan lists only what the player may read: no unreadable row in its table, no unreadable hidden entry to rebuild",
      permScan.missing.length === 1 && permAnswer[0] === ".open_hidden" && !permVisible.includes("locked_visible.txt") && permVisible.includes("plain_notes.txt"),
      `missing=${JSON.stringify(permAnswer)} visible=${JSON.stringify(permVisible)}`);
    const permReveal = await exec(files, "sweep.reveal", permAnswer);
    check("…and its answer reveals the readable one", permReveal.success && (await names("revealed")).includes(".open_hidden") && !!openHidden, permReveal.text.split("\n")[0]);
    const vault = await mkTheirs("vault_dir", "directory", false, { owner: 15, faction: 0, others: 0, requiredAccessLevel: 99 });
    await prisma.fileSystemNode.create({ data: { serverId: home, parentId: vault.id, name: ".inner", type: "file", content: "i\n", size: 2,
      permissions: { owner: 15, faction: 15, others: 15 }, createdBy: other, isHidden: true } }).then((n) => nodeIds.unshift(n.id));
    emitted.length = 0;
    await files.executeSweep(ctx, home, `${base}/vault_dir`, 5);
    const vaultOut = emitted.at(-1);
    check("a sweep of a directory the player may not open is refused (ls refuses it too)",
      vaultOut?.success === false && /Permission denied/.test(String(vaultOut?.output)) && !(await fs.listDirectory(home, me, `${base}/vault_dir`, "none")).success,
      String(vaultOut?.output));

    // Tab: hidden is a flag here, not a dot name. Revealed entries were listed
    // only when the word began with ".", so a revealed trace_0.dat never
    // completed (fourth review, decision A, 2026-12-24).
    const trace = await mk("trace_0.dat", true, "trace\n");
    await mk("secret_0.dat", true, "unrevealed\n");
    await prisma.revealedFile.create({ data: { userId: me, nodeId: trace.id } });
    const tabs = { tr: await complete(`cat ${base}/tr`), blank: await complete(`cat ${base}/`), dot: await complete(`cat ${base}/.`), se: await complete(`cat ${base}/se`) };
    check("Tab completes a revealed hidden file without a dot, with or without a prefix; never an unrevealed one",
      tabs.tr.includes(`${base}/trace_0.dat`) && tabs.blank.includes(`${base}/trace_0.dat`) && !tabs.blank.includes(`${base}/secret_0.dat`) && tabs.se.length === 0,
      JSON.stringify(tabs));
    check("…while a revealed dot entry still waits for the dot, as dotfiles do in every shell",
      !tabs.blank.includes(`${base}/.stash_notes`) && tabs.dot.includes(`${base}/.stash_notes`) && tabs.blank.includes(`${base}/plain_notes.txt`),
      JSON.stringify({ blank: tabs.blank, dot: tabs.dot }));

    // Decision A (fifth review, 2026-12-24): a player always sees the hidden
    // entries THEY made. `touch .notes` (createFile hides every dot name) and
    // `safevault move` (moveNodeSystem, isHidden) made the player's own files
    // vanish from `ls -a` until they swept their own home.
    const own = await fs.createFile(home, me, `${base}/.mine_notes`, "mine\n");
    const ownNode = await prisma.fileSystemNode.findFirstOrThrow({ where: { parentId: myDir.id, name: ".mine_notes" } });
    nodeIds.unshift(ownNode.id);
    await fs.createDirectory(home, me, `${base}/.vault`);
    const vaultNode = await prisma.fileSystemNode.findFirstOrThrow({ where: { parentId: myDir.id, name: ".vault" } });
    nodeIds.push(vaultNode.id);
    await fs.setNodeFlags(vaultNode.id, { isHidden: true, isProtected: true });
    await fs.createFile(home, me, `${base}/loot.txt`, "loot\n");
    const lootNode = await prisma.fileSystemNode.findFirstOrThrow({ where: { parentId: myDir.id, name: "loot.txt" } });
    nodeIds.unshift(lootNode.id);
    const movedLoot = await fs.moveNodeSystem(lootNode.id, vaultNode.id, { isProtected: true, isHidden: true });
    const planted = await prisma.fileSystemNode.create({
      data: { serverId: home, parentId: myDir.id, name: ".planted", type: "file", content: "x\n", size: 2,
        permissions: { owner: 15, faction: 0, others: 5 }, createdBy: other, isHidden: true },
    });
    nodeIds.unshift(planted.id);
    const ownLook = {
      ls: (await exec(sys, "ls", [base])).text,
      lsA: (await exec(sys, "ls", ["-a", base])).text,
      lsVault: (await exec(sys, "ls", ["-a", `${base}/.vault`])).text,
      find: (await exec(text, "find", [base])).text,
      tabDot: (await complete(`cat ${base}/.`)).join(" "),
    };
    check("PRECONDITION: createFile hid the dot file, safevault's move hid the loot",
      own.success && ownNode.isHidden && movedLoot.ok && (await prisma.fileSystemNode.findUniqueOrThrow({ where: { id: lootNode.id } })).isHidden, JSON.stringify({ own: own.success, moved: movedLoot }));
    check("the player's own hidden files: ls -a, find and Tab list them (the dotfile, the vault, what is in it); plain ls does not",
      ownLook.lsA.includes(".mine_notes") && ownLook.lsA.includes(".vault") && ownLook.lsVault.includes("loot.txt") && ownLook.find.includes(`${base}/.mine_notes`)
        && ownLook.find.includes(`${base}/.vault/loot.txt`) && ownLook.tabDot.includes(".mine_notes") && !ownLook.ls.includes(".mine_notes") && !ownLook.ls.includes(".vault"),
      JSON.stringify(ownLook));
    check("…while a file another player hid — on my own home — still needs a sweep",
      !ownLook.lsA.includes(".planted") && !ownLook.find.includes(".planted") && !ownLook.tabDot.includes(".planted"), JSON.stringify(ownLook));
    emitted.length = 0;
    await files.executeSweep(ctx, home, base, 5);
    const ownScan = parseScan(emitted.filter((p) => p?.data?.challenge).pop()?.data?.challenge?.displayText ?? []);
    const ownMissing = ownScan.missing.map((inode) => permutations(ownScan.fragments.filter((f) => f.inode === inode).map((f) => f.text)).map((x) => x.join("")).find((n) => [".planted", "secret_0.dat", ".mine_notes", ".vault"].includes(n)) ?? "?");
    check("a sweep asks only for what others hid: the player's own hidden files are visible rows, not reveal targets",
      ownMissing.sort().join(" ") === ".planted secret_0.dat" && [...ownScan.visible.values()].includes(".mine_notes") && [...ownScan.visible.values()].includes(".vault"),
      `missing=${JSON.stringify(ownMissing)} visible=${JSON.stringify([...ownScan.visible.values()])}`);
    const ownReveal = await exec(files, "sweep.reveal", ownMissing);
    check("PRECONDITION: that sweep is answered and closed", ownReveal.success, ownReveal.text.split("\n")[0]);

    // Two sweeps at once (fifth review): the session is stored only when the
    // scan finishes, so a second `sweep` replaced the first under its panel.
    const dueling = await mk(".duel", true, "d\n");
    emitted.length = 0;
    await Promise.all([files.executeSweep(ctx, home, base, 5), files.executeSweep(ctx, home, base, 5)]);
    const challenges = emitted.filter((p) => p?.data?.challenge);
    const discarded = emitted.filter((p) => /Sweep discarded/.test(String(p?.output)));
    check("two scans finishing together: one challenge is kept, the other is discarded and says so",
      challenges.length === 1 && discarded.length === 1, JSON.stringify(emitted.map((p) => String(p?.output).split("\n")[0])));
    const duelAnswer = parseScan(challenges[0]?.data?.challenge?.displayText ?? []);
    const duelName = duelAnswer.missing.map((inode) => permutations(duelAnswer.fragments.filter((f) => f.inode === inode).map((f) => f.text)).map((x) => x.join("")).find((n) => n === ".duel") ?? "?");
    const duelReveal = await exec(files, "sweep.reveal", duelName);
    check("…and the kept one is the one its answer solves", duelReveal.success && !!dueling, duelReveal.text.split("\n")[0]);
    const { memory } = await import("../src/services/commandModules/deps");
    const firstSweep = await exec(files, "sweep", []);
    const secondSweep = await exec(files, "sweep", []);
    const running = memory().getGameProcesses(me).filter((p: any) => p.type === "sweep");
    for (const p of running) memory().cancelGameProcess(me, p.pid);
    check("`sweep` while one is still scanning is refused (the process table, so `kill` frees it)",
      firstSweep.success && !secondSweep.success && /already scanning/.test(secondSweep.text) && running.length === 1,
      `${firstSweep.text.split("\n")[0]} | ${secondSweep.text} | ${running.length} running`);
    const afterKill = await exec(files, "sweep", []);
    for (const p of memory().getGameProcesses(me).filter((p: any) => p.type === "sweep")) memory().cancelGameProcess(me, p.pid);
    check("…and once killed, `sweep` runs again", afterKill.success, afterKill.text.split("\n")[0]);

    // The clock, for expiry: a session past its time must not block a new
    // sweep, and a failed save near the limit must leave time to retry.
    const realNow = Date.now;
    let offset = 0;
    Date.now = () => realNow() + offset;
    try {
      const late = await mk(".late", true, "l\n");
      emitted.length = 0;
      await files.executeSweep(ctx, home, base, 5);
      const lateSent = emitted.filter((p) => p?.data?.challenge).pop()?.data?.challenge;
      const lateScan = parseScan(lateSent?.displayText ?? []);
      const lateName = lateScan.missing.map((inode) => permutations(lateScan.fragments.filter((f) => f.inode === inode).map((f) => f.text)).map((x) => x.join("")).find((n) => n === ".late") ?? "?");
      const limitMs = Number(lateSent?.timeLimit ?? 0) * 1000;
      offset = limitMs + 4000; // 1 s before the session expires (limit + 5 s grace)
      const lateFail = await files.execute({ command: "sweep.reveal", args: lateName }, { ...ctx, fileService: failingFs });
      offset = limitMs + 20_000; // past the original expiry
      const lateRetry = await exec(files, "sweep.reveal", lateName);
      check("a failed save just before the limit still leaves time to retry it",
        limitMs > 0 && !lateFail.success && /could not be recorded/.test(String(lateFail.output)) && lateRetry.success
          && (await prisma.revealedFile.count({ where: { userId: me, nodeId: late.id } })) === 1,
        `${String(lateFail.output)} → ${lateRetry.text.split("\n")[0]}`);
      const stale = await mk(".stale", true, "s\n");
      emitted.length = 0;
      await files.executeSweep(ctx, home, base, 5);
      offset += Number(emitted.filter((p) => p?.data?.challenge).pop()?.data?.challenge?.timeLimit ?? 0) * 1000 + 10_000;
      emitted.length = 0;
      await files.executeSweep(ctx, home, base, 5);
      const fresh = emitted.at(-1);
      check("an expired sweep does not block the next one (it is not 'already waiting')",
        !!fresh?.data?.challenge && !/discarded/.test(String(fresh?.output)) && !!stale, String(fresh?.output).split("\n")[0]);
    } finally {
      Date.now = realNow;
    }
  } catch (err) {
    check("H2 ran without throwing", false, String(err instanceof Error ? err.stack : err).slice(0, 400));
  } finally {
    for (const id of nodeIds) {
      try { await prisma.fileSystemNode.delete({ where: { id } }); }
      catch (err) { check(`cleanup: delete fixture node ${id}`, false, String(err)); }
    }
  }

  // ── H3 ──
  console.log("\nH3 — wiring and content");
  const fileCmds = src("server/src/services/commandModules/fileCommands.ts");
  check("analyze finds its target by exact name with every entry, hidden included (\"all\")", /listDirectory\(\s*serverId,\s*context\.userId,\s*dir,\s*"all",?\s*\)/.test(fileCmds));
  const sysCmds = src("server/src/services/commandModules/systemCommands.ts");
  check("ls: -a lists what a sweep revealed, plain ls never lists hidden entries", /showHidden \? "revealed" : "none"/.test(sysCmds));
  const view = src("server/src/services/commandModules/fileView.ts");
  check("find / grep -r list through listDirectory as ls -a does (revealed only)", /listDirectory\(serverId, context\.userId, path, "revealed"\)/.test(view));
  // Through src(): comments stripped, so a comment mentioning 'sweep' cannot pass these (code review, 2026-12-24).
  const tutorial = src("server/src/services/tutorialService.ts");
  check("the tutorial teaches sweep → sweep.reveal → ls -a for the gateway's hidden key",
    /'sweep'/.test(tutorial) && /'sweep\.reveal/.test(tutorial) && /'ls -a'/.test(tutorial) && !/try 'ls -a' inside \/etc to see everything/.test(tutorial));
  const forum = src("server/src/content/forumThreads.ts");
  check("the forum tip about hidden .ssh directories says to sweep first", /sweep/.test(forum.split("\n").find((l) => l.includes("hidden .ssh")) ?? ""));

  console.log(`\n=== ${pass} PASS / ${fail} FAIL ===`);
}

main()
  .catch((err) => { console.error(err); fail++; console.log(`\n=== ${pass} PASS / ${fail} FAIL ===`); })
  .finally(async () => {
    try { await deleteRegisteredUsers(prisma); }
    catch (err) { console.error("cleanup: deleteRegisteredUsers failed", err); process.exitCode = 1; }
    await prisma.$disconnect();
    process.exit(fail > 0 ? 1 : (process.exitCode ?? 0));
  });
