/**
 * MD8 (maintainer decisions 2026-08-31 and 2026-12-23) — the skill economy.
 *
 *   SE-1  one rule: what an activity teaches depends on how hard it was FOR
 *         YOU — 0 routine / 1 / 2 hard, capped at 2 after any multiplier; a
 *         failure teaches 1 only on a hard target, and only where the caller
 *         allows it (hacks)
 *   SE-2  hacks: easy pays less than hard (it paid DOUBLE — `successRate`
 *         arrived as `difficulty`), a hard failure still teaches, and stealth
 *         grows only when the attempt went unnoticed
 *   SE-3  missions: the mission's type names the skill (hack→hacking …),
 *         `difficulty × 10` against the player's level picks the band; the
 *         free `skillPoints` the toast always announced are actually granted
 *   SE-4  level-ups grant free points, once per level even under a race
 *   SE-5  `skills allocate`: all or nothing, never overdraws the pool, never
 *         spends into a skill at 100
 *   SE-6  "reach <skill> N" objectives complete (they could not: their only
 *         feed sent skill "general" and the player's LEVEL)
 *   SE-7  no flat minigame award is left (+25/+15 storm, +20 fragment.crack,
 *         5+2d crack, 5+d sweep/breach, 3+d whois.extract, min(2,lvl) decrypt)
 *   SE-8  `skills` shows the pool and `skills allocate` spends it (dev server)
 *
 * In-process on private fixtures deleted by id in `finally`; SE-8 registers a
 * fixture account over the API. Run: npx tsx scripts/verify-md8-skill-economy.ts
 */
import "reflect-metadata";
import { PrismaClient } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { deleteFixtureUsers } from "./lib/delete-fixture-user";
import { freeIp } from "./lib/free-ip";
import { deleteRegisteredUsers, trackFixtureUser } from "./lib/fixture-users";
import { stripComments } from "./lib/strip-comments";
import { runSocketCommand } from "./lib/socket-command";
// @ts-ignore — the client's copy of socket.io-client (the server has none)
import { io as ioClient } from "../../client/node_modules/socket.io-client/build/esm/index.js";

const prisma = new PrismaClient();
const BASE = "http://localhost:3001";
let pass = 0, fail = 0;
function check(n: string, ok: boolean, d = "") {
  if (ok) { pass++; console.log(`  [PASS] ${n}${d ? ` — ${d}` : ""}`); }
  else { fail++; console.log(`  [FAIL] ${n}${d ? ` — ${d}` : ""}`); }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  console.log("\n=== MD8 — skill economy ===");
  const { bandForChance, bandForDifficulty, skillAward, MISSION_SKILL } = await import("../src/utils/skillAward");

  console.log("\nSE-1 — the rule");
  check("routine at ≥85% → 0; 1 down to 50%; 2 below",
    bandForChance(0.85) === 0 && bandForChance(0.849) === 1 && bandForChance(0.5) === 1 && bandForChance(0.499) === 2);
  check("difficulty × 10 vs skill: equal footing is the middle band, 35+ ahead is routine, behind is hard",
    bandForDifficulty(3, 30) === 1 && bandForDifficulty(3, 65) === 0 && bandForDifficulty(3, 64) === 1 && bandForDifficulty(3, 29) === 2);
  check("a hard win pays 2, capped after a ×1.5 multiplier",
    skillAward(2, { success: true }) === 2 && skillAward(2, { success: true, multiplier: 1.5 }) === 2);
  check("a reduced multiplier still pays at least 1 in a paying band, never in the routine one",
    skillAward(1, { success: true, multiplier: 0.25 }) === 1 && skillAward(0, { success: true, multiplier: 1.5 }) === 0);
  check("failure: hard + allowed → 1; hard not allowed → 0; easy → 0",
    skillAward(2, { success: false, failureTeaches: true }) === 1 &&
    skillAward(2, { success: false }) === 0 &&
    skillAward(1, { success: false, failureTeaches: true }) === 0);

  const { setupContainer, getService } = await import("../src/di/container");
  const TOKENS = await import("../src/di/tokens");
  const { Server: SocketIOServer } = await import("socket.io");
  const loggerMod: any = await import("../src/logger");
  setupContainer(new SocketIOServer() as any, prisma as any, (loggerMod.default ?? loggerMod) as any);
  const progress = getService<any>(TOKENS.PLAYER_PROGRESS_REPOSITORY);
  const hack = getService<any>(TOKENS.HACK_SERVICE);
  const missions = getService<any>(TOKENS.MISSION_SERVICE);
  const missionRepo = getService<any>(TOKENS.PLAYER_MISSION_REPOSITORY);
  getService<any>(TOKENS.MISSION_INTEGRATION_SERVICE); // its constructor subscribes

  const tag = `md8${Date.now().toString(36)}`;
  const userIds: string[] = [];
  const missionIds: string[] = [];
  const mk = async (t: string, data: Record<string, unknown> = {}) => {
    const u = await prisma.user.create({
      data: { username: `${tag}${t}`, email: `${tag}${t}@md8.test`, password: "x", homeIp: await freeIp(prisma), progress: { create: data } },
    });
    userIds.push(u.id);
    return u;
  };
  const row = (id: string) => prisma.playerProgress.findUniqueOrThrow({ where: { userId: id } });

  try {
    console.log("\nSE-2 — hacks");
    const award = async (o: { successRate: number; detectionRate: number; success: boolean; detected: boolean; multiplier?: number }) => {
      const u = await mk(`h${randomUUID().slice(0, 6)}`, { hacking: 40, stealth: 40 });
      await hack.awardExperience(u.id, o);
      const r = await row(u.id);
      return { hacking: r.hacking - 40, stealth: r.stealth - 40 };
    };
    const easy = await award({ successRate: 0.9, detectionRate: 0.05, success: true, detected: false });
    const hard = await award({ successRate: 0.3, detectionRate: 0.6, success: true, detected: false });
    check("an easy hack teaches no hacking", easy.hacking === 0, JSON.stringify(easy));
    check("a hard hack teaches the most (it paid HALF of the easy one)", hard.hacking === 2, JSON.stringify(hard));
    check("going unnoticed where you were likely to be noticed teaches stealth", hard.stealth === 2);
    check("going unnoticed where nobody was looking teaches none", easy.stealth === 0);
    const hardFail = await award({ successRate: 0.3, detectionRate: 0.3, success: false, detected: true });
    const easyFail = await award({ successRate: 0.7, detectionRate: 0.3, success: false, detected: false });
    check("a hard failure still teaches 1 hacking", hardFail.hacking === 1, JSON.stringify(hardFail));
    check("an easy failure teaches none", easyFail.hacking === 0, JSON.stringify(easyFail));
    check("getting caught teaches no stealth", hardFail.stealth === 0);
    const breach = await award({ successRate: 0.3, detectionRate: 0.1, success: true, detected: false, multiplier: 1.5 });
    check("a full-breach ×1.5 is still capped at 2", breach.hacking === 2, JSON.stringify(breach));

    console.log("\nSE-3 — missions");
    check("PRECONDITION: the type → skill map", MISSION_SKILL.hack === "hacking" && MISSION_SKILL.explore === "networking" &&
      MISSION_SKILL.steal === "stealth" && MISSION_SKILL.social === "socialEng" && MISSION_SKILL.mixed === "hacking" && !MISSION_SKILL.story);
    const m1 = await mk("m1", { hacking: 10, networking: 80 });
    await missions.grantRewards(m1.id, { xp: 0, credits: 0, skillPoints: 3 }, { type: "hack", difficulty: 5 });
    let r = await row(m1.id);
    check("a hard hack mission: +2 hacking", r.hacking === 12, `hacking ${r.hacking}`);
    check("and its 3 announced free points are granted", r.skillPoints === 3, `pool ${r.skillPoints}`);
    await missions.grantRewards(m1.id, { xp: 0, credits: 0 }, { type: "explore", difficulty: 2 });
    r = await row(m1.id);
    check("a routine explore mission: no networking", r.networking === 80, `networking ${r.networking}`);
    await missions.grantRewards(m1.id, { xp: 0, credits: 0 }, { type: "story", difficulty: 9 });
    r = await row(m1.id);
    check("a story mission trains no skill", r.hacking === 12 && r.networking === 80 && r.stealth === 10);

    console.log("\nSE-4 — level-ups");
    const l1 = await mk("l1");
    await progress.addExperience(l1.id, 400); // level 1 → 3
    r = await row(l1.id);
    check("levels 1 → 3 grant 2 free points", r.level === 3 && r.skillPoints === 2, `level ${r.level}, pool ${r.skillPoints}`);
    const l2 = await mk("l2");
    await Promise.all(Array.from({ length: 6 }, () => progress.addExperience(l2.id, 300)));
    r = await row(l2.id);
    const { levelForExperience } = await import("../src/repositories/playerProgressRepository");
    check("six racing grants credit each level once", r.skillPoints === r.level - 1 && r.level === levelForExperience(1800),
      `level ${r.level}, pool ${r.skillPoints}`);

    console.log("\nSE-5 — allocate");
    const a1 = await mk("a1", { skillPoints: 3, hacking: 10, cryptography: 99 });
    const ok = await progress.allocateSkillPoints(a1.id, "hacking", 2);
    r = await row(a1.id);
    check("2 points into hacking", ok.ok && r.hacking === 12 && r.skillPoints === 1, JSON.stringify(ok));
    const over = await progress.allocateSkillPoints(a1.id, "hacking", 2);
    r = await row(a1.id);
    check("more than the pool: refused, nothing moves", !over.ok && r.hacking === 12 && r.skillPoints === 1);
    const capped = await progress.allocateSkillPoints(a1.id, "cryptography", 1);
    const cap2 = await progress.allocateSkillPoints(a1.id, "cryptography", 2);
    r = await row(a1.id);
    check("into a skill at 99: 1 fits, 2 would not", capped.ok && !cap2.ok && r.cryptography === 100 && r.skillPoints === 0, JSON.stringify(cap2));
    const a2 = await mk("a2", { skillPoints: 3 });
    const race = await Promise.all(Array.from({ length: 6 }, () => progress.allocateSkillPoints(a2.id, "stealth", 1)));
    r = await row(a2.id);
    check("six racing spends of a 3-point pool: exactly 3 land", race.filter((x: any) => x.ok).length === 3 && r.skillPoints === 0 && r.stealth === 13,
      `${race.filter((x: any) => x.ok).length} ok, pool ${r.skillPoints}, stealth ${r.stealth}`);

    console.log("\nSE-6 — \"reach <skill> N\" objectives");
    const o1 = await mk("o1", { hacking: 10 });
    const objectives = [
      { id: "reach", type: "skill_level", description: "Reach Hacking 15", target: 15, current: 0, completed: false, metadata: { skill: "Hacking" } },
      { id: "other", type: "gain_xp", description: "keeps the mission open", target: 999999, current: 0, completed: false },
    ];
    const mission = await prisma.mission.create({
      data: { title: `${tag}_reach`, description: "fixture", type: "hack", difficulty: 1, reward: { xp: 1, credits: 1 },
        status: "assigned", objectives: objectives as any, createdBy: o1.id, assignedTo: o1.id },
    });
    missionIds.push(mission.id);
    await missionRepo.mutate(o1.id, mission.id, () => ({
      missionId: mission.id, userId: o1.id, status: "active", objectives, startedAt: new Date(), completedAt: null, expiresAt: null,
    }));
    const reach = async () =>
      ((await missions.getPlayerMissions(o1.id)) as any[]).find((m) => m.missionId === mission.id)?.objectives?.find((o: any) => o.id === "reach");
    check("PRECONDITION: the objective starts open", (await reach())?.completed === false);
    await progress.addSkill(o1.id, "hacking", 3);
    await sleep(300);
    check("hacking 13 does not complete it", (await reach())?.completed === false);
    await progress.addSkill(o1.id, "hacking", 3);
    for (let i = 0; i < 20 && !(await reach())?.completed; i++) await sleep(150);
    check("hacking 16 completes it (\"Hacking\" matches the skill)", (await reach())?.completed === true, JSON.stringify(await reach()));

    console.log("\nSE-7 — no flat award left at the minigame sites");
    const src = (rel: string) => stripComments(readFileSync(new URL(`../${rel}`, import.meta.url), "utf8"));
    const hackCmd = src("src/services/commandModules/hackCommands.ts");
    const fileCmd = src("src/services/commandModules/fileAccessCommands.ts");
    const infoCmd = src("src/services/commandModules/playerInfoCommands.ts");
    const fragCmd = src("src/services/commandModules/fragmentCommands.ts");
    const enc = src("src/services/messageEncryptionService.ts");
    const dungeon = src("src/services/darknetDungeonService.ts");
    const all = [hackCmd, fileCmd, infoCmd, fragCmd, enc].join("\n");
    const literal = [...all.matchAll(/addSkills?\([^;]*?(?:,\s*\d+\s*\)|:\s*\d+)/g)].map((m) => m[0].replace(/\s+/g, " "));
    check("no addSkill call with a literal amount", literal.length === 0, literal.join(" | ") || "none");
    check("no '5 + … difficulty' / '3 + … difficulty' awards", !/[35]\s*\+\s*\(?\s*\w+(\.\w+)*\.difficulty/.test(all));
    check("no min(2, encryptionLevel)", !/Math\.min\(2,\s*message\.encryptionLevel/.test(enc));
    check("crack strategy and fragment.crack use their own chance",
      /bandForChance\(finalChance\)/.test(hackCmd) && /bandForChance\(successChance\)/.test(fragCmd) && /bandForChance\(successChance \/ 100\)/.test(enc));
    check("storm, sweep, breach, whois.extract train by difficulty",
      (hackCmd.match(/trainForDifficulty\(/g) ?? []).length === 2 && (fileCmd.match(/trainForDifficulty\(/g) ?? []).length === 2 &&
      (infoCmd.match(/trainForDifficulty\(/g) ?? []).length === 1);
    check("the dungeon's free points go through the repository",
      /addSkillPoints\(/.test(dungeon) && !/skillPoints:\s*\{\s*increment/.test(dungeon));
  } finally {
    await prisma.mission.deleteMany({ where: { id: { in: missionIds } } })
      .catch((e) => { fail++; console.log(`  [FAIL] cleanup — missions: ${e}`); });
    await deleteFixtureUsers(prisma, userIds)
      .catch((e) => { fail++; console.log(`  [FAIL] cleanup — users: ${e}`); });
  }

  console.log("\nSE-8 — `skills` and `skills allocate` (dev server)");
  try {
    const name = `md8s${Date.now().toString(36)}`;
    const reg = await fetch(`${BASE}/api/auth/register`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: name, email: `${name}@fixture.invalid`, password: randomUUID() + "Aa1!" }),
    });
    const body: any = await reg.json();
    if (!reg.ok) throw new Error(`register ${reg.status}: ${JSON.stringify(body).slice(0, 160)}`);
    trackFixtureUser(body.user.id);
    await prisma.playerProgress.update({ where: { userId: body.user.id }, data: { skillPoints: 2 } });
    const before = await row(body.user.id);
    const s = ioClient(BASE, { auth: { token: body.token }, transports: ["websocket"], reconnection: false });
    try {
      await new Promise<void>((res, rej) => { s.once("connect", () => s.emit("authenticate:request", () => res())); s.once("connect_error", rej); });
      const text = (x: any) => (Array.isArray(x.output) ? x.output.join("\n") : String(x.output ?? ""));
      const panel = await runSocketCommand(s, "skills");
      const lines = text(panel).split("\n");
      const freeRow = lines.find((l: string) => /Free points:/.test(l)) ?? "";
      const width = (l: string) => [...l].length;
      check("the panel shows the pool and how to spend it",
        /Free points:\s+2\s+║/.test(freeRow) && /Spend free points: skills allocate <skill> <points>/.test(text(panel)), freeRow);
      check("  and the row fits the panel (it overflowed once)",
        width(freeRow) === width(lines.find((l: string) => /Hacking:/.test(l)) ?? ""), `${width(freeRow)} cols`);
      const spend = await runSocketCommand(s, "skills", { args: ["allocate", "crypto", "2"] });
      const after = await row(body.user.id);
      check("`skills allocate crypto 2` spends both", spend.success === true && after.cryptography === before.cryptography + 2 && after.skillPoints === 0, text(spend));
      const again = await runSocketCommand(s, "skills", { args: ["allocate", "crypto", "1"] });
      check("and an empty pool refuses with the reason", again.success === false && /0 free points/.test(text(again)), text(again));
      const bad = await runSocketCommand(s, "skills", { args: ["allocate", "magic", "1"] });
      check("an unknown skill gets the usage", bad.success === false && /Usage: skills allocate/.test(text(bad)));
      // Code review 2026-12-26: a prototype name read Object's member and
      // reached the repository as an unknown skill — an internal error.
      const proto = [];
      for (const name of ["constructor", "__proto__", "toString"]) proto.push(text(await runSocketCommand(s, "skills", { args: ["allocate", name, "1"] })));
      check("`constructor`, `__proto__`, `toString` get the usage, like any unknown skill", proto.every((t) => /Usage: skills allocate/.test(t)), JSON.stringify(proto));
    } finally {
      s.close();
    }
  } catch (e) {
    fail++;
    console.log(`  [FAIL] SE-8 could not run — ${(e as Error).message}`);
  } finally {
    await deleteRegisteredUsers(prisma).catch((e: unknown) => { fail++; console.log(`  [FAIL] cleanup — fixture users: ${(e as Error).message}`); });
  }

  console.log(`\n=== ${pass} PASS / ${fail} FAIL ===`);
  await prisma.$disconnect();
  process.stdout.write("", () => process.exit(fail > 0 ? 1 : 0));
}

main().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });
