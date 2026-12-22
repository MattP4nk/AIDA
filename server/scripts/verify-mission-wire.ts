/**
 * Mission wire format — ONE shape for an objective, on every path.
 *
 * Until 2026-12-22 "progress" meant two things on the wire:
 *   - the `missions` state slice sent `progress`/`required` as numbers, and
 *     ALSO leaked the raw stored `current`/`metadata` through `...o`, with
 *     `target` stringified;
 *   - `mission:objective:updated` sent `progress` = the raw stored `current`,
 *     a count, a flag or a text answer, and no description.
 * The shared `MissionReward` said `experience` where every writer and reader
 * uses `xp`.
 *
 * Now `utils/missionWire.ts` is the one conversion. This harness checks the
 * conversion itself, then drives BOTH event producers for real —
 * `creditObjective` (the relative SQL increment) and `updateObjective` (the
 * locked read-modify-write) — and asserts each emits exactly what the slice
 * builder produces for the same objective.
 */
import "reflect-metadata";
import { PrismaClient } from "@prisma/client";
import { readFileSync } from "node:fs";
import { stripComments } from "./lib/strip-comments";
import { deleteFixtureUsers } from "./lib/delete-fixture-user";
import { freeIp } from "./lib/free-ip";

const prisma = new PrismaClient();

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) { pass++; console.log(`  [PASS] ${name}${detail ? ` — ${detail}` : ""}`); }
  else { fail++; console.log(`  [FAIL] ${name}${detail ? ` — ${detail}` : ""}`); }
}
const read = (rel: string) =>
  stripComments(readFileSync(new URL(rel, import.meta.url).pathname, "utf8"), rel);
const keys = (o: object) => Object.keys(o).sort().join(",");

function fakeIo() {
  const sent: Array<{ room: string; event: string; payload: any }> = [];
  return {
    sent,
    to(room: string) {
      const emit = (event: string, payload: any) => { sent.push({ room, event, payload }); };
      return { emit, timeout: () => ({ emit }) };
    },
    emit() { /* global channel, not under test */ },
  };
}

async function main() {
  console.log("\n=== Mission wire format ===");
  const { toWireObjective, toWireReward, toWireMission } = await import("../src/utils/missionWire");

  // ── MW-1 the objective conversion ──────────────────────────────────
  console.log("\nMW-1 — every stored kind becomes a count");
  {
    const count = toWireObjective({ id: "a", type: "steal_count", description: "Steal 3", target: 3, current: 2, completed: false });
    check("a count keeps its numbers", count.progress === 2 && count.required === 3 && !count.completed,
      JSON.stringify(count));
    check("and carries ONLY the wire fields", keys(count) === "completed,description,id,progress,required,type",
      `${keys(count)} — current/target/metadata are storage, not wire`);

    const over = toWireObjective({ id: "b", type: "earn_credits", target: 5000, current: 6000, completed: true });
    check("an overshoot is reported as it is, not clamped", over.progress === 6000 && over.required === 5000);
    check("a missing description is an empty string, not undefined", over.description === "");

    const flagOpen = toWireObjective({ id: "c", type: "hack", target: true, current: false, completed: false });
    const flagDone = toWireObjective({ id: "c", type: "hack", target: true, current: true, completed: true });
    check("an open flag is 0 of 1", flagOpen.progress === 0 && flagOpen.required === 1, JSON.stringify(flagOpen));
    check("a done flag is 1 of 1", flagDone.progress === 1 && flagDone.required === 1, JSON.stringify(flagDone));

    const text = toWireObjective({ id: "d", type: "decode_content", target: "swordfish", current: "guess", completed: false });
    check("a text target is 0 of 1 and does not leak the answer",
      text.progress === 0 && text.required === 1 && !JSON.stringify(text).includes("swordfish"), JSON.stringify(text));

    const bonus = toWireObjective({ id: "e", type: "hack_stealth", target: 1, current: 0, completed: false, isBonus: true });
    check("a bonus objective says so", bonus.isBonus === true);
    check("and a required one omits the flag", !("isBonus" in count));
  }

  // ── MW-2 reward and mission ────────────────────────────────────────
  console.log("\nMW-2 — the reward is `xp`, and the mission shape is closed");
  {
    const r = toWireReward({ xp: 50, credits: 100, reputation: 5 });
    check("xp and credits pass through", r.xp === 50 && r.credits === 100, JSON.stringify(r));
    check("reputation is not on the wire", !("reputation" in r));
    check("a legacy `experience` key is still read as xp", toWireReward({ experience: 7 }).xp === 7);
    check("garbage becomes zeros, not NaN", JSON.stringify(toWireReward("junk")) === '{"xp":0,"credits":0}');

    const m = toWireMission({
      missionId: "m1", status: "active", objectives: [], title: "T", description: "D",
      type: "recon", difficulty: 2, reward: { xp: 1, credits: 2 }, timeLimit: null,
    });
    check("a null timeLimit is omitted, not sent as null", !("timeLimit" in m));
    check("the mission carries exactly the MissionInfo fields",
      keys(m) === "description,difficulty,id,objectives,reward,status,title,type", keys(m));
  }

  // ── MW-3 both producers, for real ──────────────────────────────────
  console.log("\nMW-3 — both event producers emit the slice's shape");
  const { setupContainer, getService } = await import("../src/di/container");
  const TOKENS = await import("../src/di/tokens");
  const loggerMod: any = await import("../src/logger");
  const io = fakeIo();
  setupContainer(io as any, prisma as any, (loggerMod.default ?? loggerMod) as any);
  const missionService = getService<any>(TOKENS.MISSION_SERVICE);
  const repo = getService<any>(TOKENS.PLAYER_MISSION_REPOSITORY);

  const tag = `__mwire_${process.pid}`;
  let userId: string | null = null;
  let missionId: string | null = null;
  try {
    const user = await prisma.user.create({
      data: {
        username: tag, email: `${tag}@probe.local`, password: "p",
        homeIp: await freeIp(prisma), progress: { create: {} },
      },
      select: { id: true },
    });
    userId = user.id;
    const mission = await prisma.mission.create({
      data: {
        title: "wire fixture", description: "fixture", type: "recon", difficulty: 2,
        reward: { xp: 40, credits: 90 } as never, objectives: [] as never, status: "available",
      },
      select: { id: true },
    });
    missionId = mission.id;
    // A bonus objective that stays open keeps the mission from completing, so
    // no payout side effects run inside the harness.
    await repo.put(userId, missionId, {
      missionId, userId, status: "active", startedAt: new Date(),
      objectives: [
        { id: "count", type: "steal_count", description: "Steal three files", target: 3, current: 0, completed: false },
        { id: "flag", type: "hack", description: "Breach the gateway", target: true, current: false, completed: false },
        { id: "extra", type: "hack_stealth", description: "Stay hidden", target: 1, current: 0, completed: false, isBonus: true },
      ],
    });

    const events = () => io.sent.filter((s) => s.event === "mission:objective:updated" && s.room === `player:${userId}`);

    io.sent.length = 0;
    await missionService.creditObjective(userId, missionId, "count", 2);
    const inc = events();
    check("creditObjective emits once", inc.length === 1, `${inc.length} emitted`);
    const incP = inc[0]?.payload;
    check("with exactly {missionId, objective}", !!incP && keys(incP) === "missionId,objective", incP ? keys(incP) : "none");
    check("and the objective is 2 of 3 with its description",
      incP?.objective?.progress === 2 && incP?.objective?.required === 3 &&
        incP?.objective?.description === "Steal three files" && incP?.objective?.completed === false,
      JSON.stringify(incP?.objective));

    io.sent.length = 0;
    await missionService.updateObjective(userId, missionId, "flag", true);
    const upd = events();
    check("updateObjective emits once", upd.length === 1, `${upd.length} emitted`);
    const updP = upd[0]?.payload;
    check("with exactly {missionId, objective}", !!updP && keys(updP) === "missionId,objective", updP ? keys(updP) : "none");
    check("and the flag is 1 of 1, complete",
      updP?.objective?.progress === 1 && updP?.objective?.required === 1 && updP?.objective?.completed === true,
      JSON.stringify(updP?.objective));

    // What the slice would carry for the same objectives, built the way
    // gameStateManager builds it.
    const rows = await missionService.getPlayerMissions(userId);
    const slice = rows.map(toWireMission).find((m: any) => m.id === missionId);
    const sliceObj = (id: string) => slice?.objectives.find((o: any) => o.id === id);
    check("the event's count objective EQUALS the slice's",
      JSON.stringify(incP?.objective) === JSON.stringify(sliceObj("count")),
      `event=${JSON.stringify(incP?.objective)} slice=${JSON.stringify(sliceObj("count"))}`);
    check("the event's flag objective EQUALS the slice's",
      JSON.stringify(updP?.objective) === JSON.stringify(sliceObj("flag")),
      `event=${JSON.stringify(updP?.objective)} slice=${JSON.stringify(sliceObj("flag"))}`);
    check("the slice marks the bonus objective", sliceObj("extra")?.isBonus === true);
    check("the slice's reward is the authored one", slice?.reward?.xp === 40 && slice?.reward?.credits === 90,
      JSON.stringify(slice?.reward));
    check("CONTROL: the mission is still active (no payout ran)", slice?.status === "active", String(slice?.status));
  } finally {
    if (userId && missionId) {
      await prisma.playerMission.deleteMany({ where: { userId, missionId } })
        .catch((e: unknown) => { fail++; console.log(`  [FAIL] cleanup — player mission: ${(e as Error).message}`); });
    }
    if (missionId) {
      await prisma.mission.delete({ where: { id: missionId } })
        .catch((e: unknown) => { fail++; console.log(`  [FAIL] cleanup — fixture mission: ${(e as Error).message}`); });
    }
    if (userId) await deleteFixtureUsers(prisma, [userId]);
  }

  // ── MW-4 there is one producer ─────────────────────────────────────
  console.log("\nMW-4 — no second conversion");
  {
    const gsm = read("../src/services/gameStateManager.ts");
    const ms = read("../src/services/missionService.ts");
    check("gameStateManager builds both slice paths with toWireMission",
      (gsm.match(/\.map\(toWireMission\)/g) ?? []).length === 2 && !/toStateMissions/.test(gsm));
    check("no hand-built `progress:` left in gameStateManager", !/progress:\s*typeof/.test(gsm));
    const emits = ms.match(/emit\("mission:objective:updated",[\s\S]{0,160}?\}\)/g) ?? [];
    check("missionService has two objective emits", emits.length === 2, `${emits.length} found`);
    check("and each sends a wire objective, not a raw value",
      emits.length === 2 && emits.every((e) => /objective:/.test(e) && !/progress:/.test(e)),
      emits.map((e) => e.replace(/\s+/g, " ")).join(" | "));
  }

  console.log(`\n=== ${pass} PASS / ${fail} FAIL ===`);
  await prisma.$disconnect();
  process.stdout.write("", () => process.exit(fail > 0 ? 1 : 0));
}

main().catch(async (e) => {
  console.error(e);
  await prisma.$disconnect();
  process.exit(1);
});
