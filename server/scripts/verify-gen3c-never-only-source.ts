/**
 * GEN3c (2026-12-23) — the AI is never the only source, and when it designs a
 * mission it designs inside the system's parameters.
 *
 *   G3-1  the template pool binds no literal "{placeholder}" (nothing ever
 *         substituted them: 2 download_file and 1 decode_content objective
 *         could never be won)
 *   G3-2  the design parameters are DERIVED from the pool, per level
 *   G3-3  the model's objectives are held to them (types, ranges, values)
 *   G3-4  designWithAI: a good design becomes a mission (system rewards and
 *         time); an AI failure, a spent budget or an empty design gives null
 *   G3-5  a batch never gives fewer offers: the designed slot falls back to a
 *         template whenever the design cannot be saved
 *   G3-6  a designed mission whose objectives provisioning could not bind is
 *         not saved, and what was provisioned for it is discarded
 *   G3-7  download_file and decode_content are provisioned for real: a
 *         planted file, and a planted transmission that the REAL `decode`
 *         command decodes to the bound plaintext — and only that credits
 *   G3-8  faction objectives that bind no faction can be credited (they never
 *         could: strict `metadata.factionId === factionId` on all 8 of them)
 *   G3-9  story arcs: a static plan and a static contingency step exist, and
 *         every templateId they use is real
 *   G3-10 the five world-event forum posts have static versions, and no retry
 *         that would post a second time
 *
 * In-process. The AI, the Game Master persona and (G3-5/6) the mission insert
 * are stubs; G3-7 provisions on the dev DB for a private fixture player,
 * discards it, and deletes the player in `finally`.
 * Run: npx tsx scripts/verify-gen3c-never-only-source.ts
 */
import "reflect-metadata";
import { PrismaClient } from "@prisma/client";
import { readFileSync } from "node:fs";
import { deleteFixtureUsers } from "./lib/delete-fixture-user";
import { freeIp } from "./lib/free-ip";
import { stripComments } from "./lib/strip-comments";

const prisma = new PrismaClient();
let pass = 0, fail = 0;
function check(n: string, ok: boolean, d = "") {
  if (ok) { pass++; console.log(`  [PASS] ${n}${d ? ` — ${d}` : ""}`); }
  else { fail++; console.log(`  [FAIL] ${n}${d ? ` — ${d}` : ""}`); }
}
const tick = () => new Promise((r) => setTimeout(r, 50));
const isPlaceholder = (v: unknown) => typeof v === "string" && /^\{.*\}$/.test(v);

async function main() {
  console.log("\n=== GEN3c: never the only source; designed inside the system ===");
  const { templates } = await import("../src/services/missionTemplateData");
  const { MISSION_TEMPLATES } = await import("../src/services/missionTemplatePool");
  const { OBJECTIVE_TYPES } = await import("../src/services/missionObjectiveTypes");
  const design = await import("../src/services/missionDesign");
  const { currentAiKind } = await import("../src/utils/generationBudget");

  console.log("\nG3-1 — the template pool");
  const placeholders = templates.flatMap((t) => t.objectives
    .filter((o) => Object.values(o.metadata ?? {}).some(isPlaceholder))
    .map((o) => `${t.id}:${o.type}`));
  check("no template objective binds a literal {placeholder}", placeholders.length === 0, placeholders.join(", "));
  const unknownTypes = templates.flatMap((t) => t.objectives.filter((o) => !OBJECTIVE_TYPES.has(o.type)).map((o) => `${t.id}:${o.type}`));
  check("every template objective type is canonical", unknownTypes.length === 0, unknownTypes.join(", "));

  console.log("\nG3-2 — parameters derived from the pool");
  const r1 = design.deriveObjectiveRules(1, templates);
  const r99 = design.deriveObjectiveRules(99, templates);
  const level1Types = new Set(templates.filter((t) => t.minLevel <= 1).flatMap((t) => t.objectives.map((o) => o.type)));
  check("level 1 offers some types", r1.size > 0, [...r1.keys()].join(","));
  check("level 1 offers ONLY types its templates use", [...r1.keys()].every((k) => level1Types.has(k)));
  check("a higher level offers more", r99.size > r1.size, `${r1.size} -> ${r99.size}`);
  const badRange = [...r99.values()].filter((r) => r.progressType === "count" && !(r.min! >= 1 && r.min! <= r.max!));
  check("every count type has a sane range", badRange.length === 0, badRange.map((r) => r.type).join(","));
  const poolMax = (type: string) => Math.max(...templates.flatMap((t) => t.objectives.filter((o) => o.type === type && typeof o.target === "number").map((o) => o.target as number)));
  check("ranges come from the pool (hack's max is the pool's max)", r99.get("hack")?.max === poolMax("hack"), `${r99.get("hack")?.max} vs ${poolMax("hack")}`);
  check("no rule offers a placeholder value", [...r99.values()].every((r) => Object.values(r.values).every((vs) => !vs.some(isPlaceholder))));

  console.log("\nG3-3 — the model's objectives are held to the rules");
  const hack = r99.get("hack")!;
  const build = (raw: unknown, rules = r99) => design.buildDesignedObjectives(raw, rules);
  const [hi] = build([{ type: "hack", target: 9999 }]);
  check("a count above the range is clamped to its max", hi?.target === hack.max, String(hi?.target));
  const [lo] = build([{ type: "hack", target: -3 }]);
  check("a count below the range is clamped to its min", lo?.target === hack.min, String(lo?.target));
  const [nan] = build([{ type: "hack", target: "lots" }]);
  check("a non-number count becomes the min", nan?.target === hack.min, String(nan?.target));
  check("an unknown type is dropped", build([{ type: "make_coffee", target: 1 }]).length === 0);
  const [mapped] = build([{ type: "discover", target: 3 }]);
  check("a non-canonical synonym is mapped (discover -> explore)", mapped?.type === "explore", String(mapped?.type));
  const boolType = [...r99.values()].find((r) => r.progressType === "boolean")!;
  const [b] = build([{ type: boolType.type, target: "yes" }]);
  check("a boolean type's target is true", b?.target === true, `${boolType.type}: ${String(b?.target)}`);
  const method = r99.get("hack_method");
  if (!method) { fail++; console.log("  [FAIL] PRECONDITION: hack_method is designable at level 99"); }
  else {
    const [bad] = build([{ type: "hack_method", target: 1, metadata: { method: "nuke_from_orbit" } }]);
    check("a metadata value outside the pool's is replaced by an allowed one",
      method.values.method!.includes((bad?.metadata as any)?.method), JSON.stringify(bad?.metadata));
    const allowed = method.values.method!.at(-1);
    const [ok] = build([{ type: "hack_method", target: 1, metadata: { method: allowed } }]);
    check("an allowed metadata value is kept", (ok?.metadata as any)?.method === allowed, JSON.stringify(ok?.metadata));
  }
  check("one objective per type", build([{ type: "hack", target: 1 }, { type: "hack", target: 2 }]).length === 1);
  const many = [...r99.keys()].slice(0, 9).map((type) => ({ type, target: 1 }));
  check(`at most ${design.DESIGNED_OBJECTIVES_MAX} objectives`, build(many).length === design.DESIGNED_OBJECTIVES_MAX, String(build(many).length));
  check("a non-array design gives nothing", build({ type: "hack" }).length === 0 && build(null).length === 0);
  const above = [...r99.keys()].find((k) => !r1.has(k))!;
  check("a type above the player's level is dropped", build([{ type: above, target: 1 }], r1).length === 0, above);
  const fresh = build([{ type: "hack", target: 2 }])[0]!;
  check("ids and progress are the system's", typeof fresh.id === "string" && fresh.current === 0 && fresh.completed === false);

  const { setupContainer, getService } = await import("../src/di/container");
  const TOKENS = await import("../src/di/tokens");
  const { Server: SocketIOServer } = await import("socket.io");
  const loggerMod: any = await import("../src/logger");
  setupContainer(new SocketIOServer() as any, prisma as any, (loggerMod.default ?? loggerMod) as any);
  const gen: any = getService<any>(TOKENS.MISSION_GENERATOR_SERVICE);
  gen.stopMidnightScheduler?.();

  console.log("\nG3-4 — designWithAI");
  const gm = { id: "gm-fixture", systemPrompt: "You are the Game Master." };
  gen.personaService = { getPersonaByType: async () => gm };
  let reply: () => string = () => "{}";
  let prompts: string[] = [];
  let kinds: Array<string | undefined> = [];
  gen.aiService = {
    generateOrThrow: async (prompt: string) => { prompts.push(prompt); kinds.push(currentAiKind()); return { response: reply() }; },
    queueForRetry: () => { throw new Error("designWithAI must not queue a retry"); },
  };
  reply = () => JSON.stringify({
    title: "Lights Out at Halvard Freight",
    description: "A shipping broker wants proof their rival's books are cooked, and a door left open behind you.",
    type: "heist-ish",
    objectives: [
      { type: "hack", description: "Break into the freight servers", target: 500 },
      { type: "install_backdoor", description: "Leave a way back in", target: 1 },
      { type: "make_coffee", target: 1 },
    ],
  });
  const designed = await gen.designWithAI(20);
  check("a valid design becomes a mission", !!designed, designed?.title);
  check("the call is charged to the `missions` budget", kinds.length === 1 && kinds[0] === "missions", JSON.stringify(kinds));
  check("its objectives were held to the rules (clamped, unknown dropped)",
    designed?.objectives.length === 2 && designed.objectives[0].target === design.deriveObjectiveRules(20, templates).get("hack")?.max,
    JSON.stringify(designed?.objectives.map((o: any) => [o.type, o.target])));
  check("an unknown mission type becomes `mixed`", designed?.type === "mixed", designed?.type);
  check("issued by the Game Master", designed?.issuedBy === gm.id);
  check("rewards and time are the system's (seconds)",
    designed?.reward.xp === 100 + 50 * 20 && designed?.reward.credits === 500 + 200 * 20 && designed?.timeLimit === 4 * 3600,
    JSON.stringify({ reward: designed?.reward, timeLimit: designed?.timeLimit }));
  const listed = (prompts[0] ?? "").split("\n").filter((l) => l.startsWith("- ")).map((l) => l.slice(2).split(" ")[0]);
  const r20 = design.deriveObjectiveRules(20, templates);
  check("the prompt offers exactly the derived types", listed.length === r20.size && listed.every((t) => r20.has(t!)), `${listed.length} listed, ${r20.size} rules`);
  reply = () => { throw new Error("AI budget for missions is spent for this hour"); };
  check("a spent budget / AI failure gives null", (await gen.designWithAI(20)) === null);
  reply = () => JSON.stringify({ title: "Nothing to do here", description: "A mission with no real objectives in it at all.", type: "hack", objectives: [{ type: "make_coffee" }] });
  check("a design with no valid objective gives null", (await gen.designWithAI(20)) === null);
  reply = () => "not json at all";
  check("unparseable output gives null", (await gen.designWithAI(20)) === null);
  gen.personaService = { getPersonaByType: async () => null };
  check("no Game Master gives null (no AI call)", (await gen.designWithAI(20)) === null);

  const tag = `g3c${Date.now().toString(36)}`;
  const userIds: string[] = [];
  const realCreate = gen.createMission.bind(gen);
  const realDesign = gen.designWithAI.bind(gen);
  try {
    const u = await prisma.user.create({
      data: { username: `${tag}a`, email: `${tag}a@g3c.test`, password: "x", homeIp: await freeIp(prisma), progress: { create: {} } },
    });
    userIds.push(u.id);

    console.log("\nG3-5 — a batch never gives fewer offers");
    let calls: Array<{ title: string; strict: boolean }> = [];
    let designedSaves = true;
    gen.createMission = async (m: any, _user: string, opts: any = {}) => {
      calls.push({ title: m.title, strict: !!opts.requireProvisioned });
      // A fake id stands for "saved"; the batch's follow-up lookup finds no
      // such row and registers nothing.
      return opts.requireProvisioned && !designedSaves ? null : `fake-${calls.length}`;
    };
    gen.designWithAI = async () => ({ title: "DESIGNED", description: "d", type: "mixed", difficulty: 1, objectives: [{ id: "x", type: "hack", target: 1, current: 0, completed: false }], reward: { xp: 1, credits: 1, reputation: 0 }, timeLimit: 3600, issuedBy: gm.id });
    await gen.generateMissionsForPlayer(u.id, 5);
    check("the designed mission takes the first slot, saved strictly",
      calls.length === 5 && calls[0]!.title === "DESIGNED" && calls[0]!.strict && calls.slice(1).every((c) => !c.strict),
      JSON.stringify(calls.map((c) => c.strict ? "D" : "t")));
    calls = []; designedSaves = false;
    await gen.generateMissionsForPlayer(u.id, 5);
    check("a designed mission that cannot be saved: the slot is a template (5 offers, not 4)",
      calls.filter((c) => !c.strict).length === 5 && calls.filter((c) => c.strict).length === 1, JSON.stringify(calls.map((c) => c.strict ? "D" : "t")));
    calls = []; gen.designWithAI = async () => null;
    await gen.generateMissionsForPlayer(u.id, 3);
    check("no design at all: every slot is a template", calls.length === 3 && calls.every((c) => !c.strict));
    gen.createMission = realCreate;
    gen.designWithAI = realDesign;

    console.log("\nG3-6 — a designed mission must be provisionable");
    const realContent = gen.serverContent;
    const realMissionService = gen.missionService;
    const discarded: unknown[] = [];
    const saved: unknown[] = [];
    gen.serverContent = {
      provisionMissionInfrastructure: async () => ({ targetServerId: "srv", objectives: [], plantedFileIds: [] }),
      discardProvision: async (p: unknown) => { discarded.push(p); },
    };
    gen.missionService = { createMission: async (d: unknown) => { saved.push(d); return { id: "fake-saved" }; } };
    const mk = (types: string[]) => ({ title: "t", description: "d", type: "mixed", difficulty: 1, reward: { xp: 1, credits: 1, reputation: 0 },
      objectives: types.map((type, i) => ({ id: `o${i}`, type, target: true, current: false, completed: false })) });
    try {
      const unbound = await gen.createMission(mk(["earn_credits", "steal"]), u.id, { requireProvisioned: true });
      check("an unbound `steal` keeps a designed mission from being saved", unbound === null && saved.length === 0, String(unbound));
      check("and its provisioning is discarded", discarded.length === 1);
      const free = await gen.createMission(mk(["earn_credits", "explore"].slice(0, 1)), u.id, { requireProvisioned: true });
      check("POSITIVE: objectives that need no binding are saved", free === "fake-saved" && saved.length === 1, String(free));
      const template = await gen.createMission(mk(["steal"]), u.id);
      check("POSITIVE: a template mission is not held to it (its unbound objective matches any target)", template === "fake-saved", String(template));
    } finally {
      gen.serverContent = realContent;
      gen.missionService = realMissionService;
    }

    console.log("\nG3-7 — download_file and decode_content are provisioned for real");
    const content: any = getService<any>(TOKENS.SERVER_CONTENT_SERVICE);
    content.generateMissionFilesWithAI = async () => [];
    content.generatePlanFromAI = async () => null;
    content.provisionAIContent = async () => undefined;
    const prov = await content.provisionMissionInfrastructure({
      title: `${tag} job`, description: "fixture", type: "steal", difficulty: 3,
      objectives: [
        { id: "d0", type: "download_file", target: true },
        { id: "d1", type: "decode_content", target: true },
      ],
    }, u.id);
    try {
      check("PRECONDITION: the mission was provisioned", !!prov?.targetServerId, JSON.stringify(prov)?.slice(0, 100));
      const patch = (i: number) => (prov?.objectives ?? []).find((o: any) => o.index === i)?.metadata ?? {};
      const planted = await prisma.fileSystemNode.findMany({ where: { id: { in: prov?.plantedFileIds ?? [] } }, select: { id: true, content: true, name: true } });
      check("download_file is bound to a planted file (was: the literal \"{targetFileId}\")",
        !!patch(0).fileId && planted.some((f) => f.id === patch(0).fileId), JSON.stringify(patch(0)).slice(0, 120));
      const dmeta = patch(1);
      const transmission = planted.find((f) => f.id === dmeta.fileId);
      check("decode_content is bound to a planted transmission, its method and plaintext",
        !!transmission && typeof dmeta.encoding === "string" && /^[0-9a-f]{64}$/.test(dmeta.decodedHash ?? ""), JSON.stringify(dmeta).slice(0, 140));
      const payload = transmission?.content?.match(/^payload: (\S+)$/m)?.[1];
      check("the transmission names its encoding and carries a payload",
        !!payload && transmission!.content!.includes(`encoding: ${dmeta.encoding}`), payload);

      const integration: any = getService<any>(TOKENS.MISSION_INTEGRATION_SERVICE);
      const realIntegrationMissions = integration.missionService;
      const credited: string[] = [];
      const objectives = [{ id: "dec", type: "decode_content", target: true, current: false, completed: false, metadata: dmeta }];
      integration.missionService = {
        getPlayerMissions: async () => [{ missionId: "m-fixture", status: "active", objectives }],
        updateObjective: async (_u: string, _m: string, id: string) => { credited.push(id); },
        creditObjective: async (_u: string, _m: string, id: string) => { credited.push(id); },
      };
      try {
        const { MathCommandsModule } = await import("../src/services/commandModules/mathCommands");
        const math = new MathCommandsModule();
        const decode = async (args: string[]) => {
          const res: any = await math.execute({ command: "decode", args } as any, { userId: u.id } as any);
          await tick();
          return res;
        };
        const others = ["base64", "hex", "rot13", "reverse"].filter((m) => m !== dmeta.encoding);
        await decode([others[0]!, payload ?? "x"]);
        check("decoding the payload with the WRONG method does not credit", credited.length === 0, credited.join(","));
        await decode([dmeta.encoding, "SOMETHINGELSE"]);
        check("decoding OTHER text with the right method does not credit (was: any decode counted)", credited.length === 0, credited.join(","));
        const res = await decode([dmeta.encoding, payload ?? "x"]);
        check("the real `decode` command on the payload credits the objective", credited.length === 1 && credited[0] === "dec",
          `${res?.output?.join?.(" ")?.slice(0, 80) ?? JSON.stringify(res).slice(0, 80)}`);
        credited.length = 0;
        objectives[0]!.metadata = {};
        await decode(["rot13", "anything"]);
        check("POSITIVE: an unbound decode objective (nothing planted) accepts any decode", credited.length === 1);
      } finally {
        integration.missionService = realIntegrationMissions;
      }

      console.log("\nG3-8 — faction objectives that bind no faction");
      const factionCredits: Array<[string, number]> = [];
      const fObjectives = [
        { id: "rep-any", type: "faction_reputation", target: 10, current: 0, completed: false },
        { id: "rep-A", type: "faction_reputation", target: 10, current: 0, completed: false, metadata: { factionId: "faction-A" } },
        { id: "mis-any", type: "faction_mission", target: 1, current: 0, completed: false },
      ];
      integration.missionService = {
        getPlayerMissions: async () => [{ missionId: "m-f", status: "active", objectives: fObjectives }],
        updateObjective: async () => undefined,
        creditObjective: async (_u: string, _m: string, id: string, delta: number) => { factionCredits.push([id, delta]); },
      };
      try {
        await integration.onFactionEvent(u.id, "reputation_gain", "faction-B", { amount: 5 });
        check("reputation with any faction credits an unbound objective (was: never)",
          JSON.stringify(factionCredits) === JSON.stringify([["rep-any", 5]]), JSON.stringify(factionCredits));
        factionCredits.length = 0;
        await integration.onFactionEvent(u.id, "reputation_gain", "faction-A", { amount: 3 });
        check("POSITIVE: a bound objective is credited by its own faction", factionCredits.some(([id]) => id === "rep-A"), JSON.stringify(factionCredits));
        factionCredits.length = 0;
        await integration.onFactionEvent(u.id, "mission_complete", "faction-B");
        check("a faction mission completed credits an unbound faction_mission (was: never)",
          JSON.stringify(factionCredits) === JSON.stringify([["mis-any", 1]]), JSON.stringify(factionCredits));
      } finally {
        integration.missionService = realIntegrationMissions;
      }
    } finally {
      if (prov) await content.discardProvision(prov, u.id).catch((e: unknown) => { fail++; console.log(`  [FAIL] cleanup — discardProvision: ${e}`); });
    }

    console.log("\nG3-9 — story arcs without the AI");
    const story = await import("../src/services/storyMissionService");
    const bad: string[] = [];
    for (const level of [1, 5, 15, 30, 60]) {
      for (let d = 1; d <= 10; d++) {
        const plan = story.staticArcPlan({ name: "Leader" }, { name: "Faction" }, level, d, MISSION_TEMPLATES);
        const steps = plan.steps;
        if (steps.length < 3) bad.push(`L${level}D${d}: ${steps.length} steps`);
        for (const s of steps) if (!MISSION_TEMPLATES.has(s.templateId)) bad.push(`L${level}D${d}: ${s.templateId}`);
        const last = steps.at(-1)!;
        if (last.successBranch !== "complete" || last.failureBranch !== "fail") bad.push(`L${level}D${d}: last step branches`);
        if (steps.slice(0, -1).some((s) => s.failureBranch !== "adapt")) bad.push(`L${level}D${d}: a non-final step fails the arc`);
        for (const s of steps) {
          if ((MISSION_TEMPLATES.get(s.templateId)?.minLevel ?? 99) > level) bad.push(`L${level}D${d}: ${s.templateId} is above the player`);
        }
      }
      for (let d = 1; d <= 10; d++) {
        const step = story.staticAdaptedStep(2, d, { leaderName: "Leader", playerLevel: level }, MISSION_TEMPLATES);
        if ((MISSION_TEMPLATES.get(step.templateId)?.minLevel ?? 99) > level) bad.push(`adapt L${level}D${d}: ${step.templateId}`);
      }
    }
    check("every static arc and contingency step is well-formed, real and within level", bad.length === 0, bad.slice(0, 4).join("; "));
    const storySvc: any = getService<any>(TOKENS.STORY_MISSION_SERVICE);
    const realStoryAi = storySvc.aiService;
    const ctx = { premise: "p", completedSteps: [{ step: 0, outcome: "failure", summary: "s" }], playerLevel: 1, factionName: "F", leaderName: "Leader" };
    storySvc.aiService = { generateOrThrow: async () => { throw new Error("AI down"); } };
    try {
      const plan = await storySvc.generateArcPlan({ name: "Leader", personality: "p", systemPrompt: "s" }, { name: "F", description: "d" }, 10, 4);
      check("an arc plan with the AI down is the static one (was: \"Try again\")", !!plan && plan.steps.length >= 3, plan?.title);
      const step = await storySvc.generateAdaptedStep({ issuedBy: "00000000-0000-0000-0000-000000000000", difficulty: 8 }, 1, ctx);
      check("a contingency step with no persona is the static one, at the player's level (was: the arc failed)",
        (MISSION_TEMPLATES.get(step?.templateId)?.minLevel ?? 99) <= 1, step?.templateId);
      storySvc.aiService = { generateOrThrow: async () => ({ response: JSON.stringify({ title: "Siege", description: "An ambitious plan for a beginner to try.", steps: [
        { stepNumber: 0, templateId: "network_siege", title: "Siege the grid", narrativeBrief: "Go big.", successBranch: 1, failureBranch: "adapt" },
        { stepNumber: 1, templateId: "ghost_protocol", title: "Vanish", narrativeBrief: "Go quiet.", successBranch: 2, failureBranch: "adapt" },
        { stepNumber: 2, templateId: "no_such_template", title: "Finish", narrativeBrief: "End it.", successBranch: "complete", failureBranch: "fail" },
      ] }) }) };
      const aiPlan = await storySvc.generateArcPlan({ name: "Leader", personality: "p", systemPrompt: "s" }, { name: "F", description: "d" }, 1, 3);
      const over = (aiPlan?.steps ?? []).filter((st: any) => (MISSION_TEMPLATES.get(st.templateId)?.minLevel ?? 99) > 1).map((st: any) => st.templateId);
      check("an AI arc's over-level and unknown templates are pulled to the player's level",
        (aiPlan?.steps?.length ?? 0) > 0 && over.length === 0, JSON.stringify(aiPlan?.steps?.map((st: any) => st.templateId)));
    } finally {
      storySvc.aiService = realStoryAi;
    }
  } finally {
    gen.createMission = realCreate;
    gen.designWithAI = realDesign;
    await deleteFixtureUsers(prisma, userIds).catch((e) => { fail++; console.log(`  [FAIL] cleanup — users: ${e}`); });
  }

  console.log("\nG3-10 — world-event posts");
  const fb = await import("../src/utils/aiFallbacks");
  const posts = [
    fb.fallbackContestPost("Vex", "corp-gw-01", true), fb.fallbackContestPost("Vex", "corp-gw-01", false),
    fb.fallbackWarDeclarationPost("Vex", "Ironclad", true), fb.fallbackWarDeclarationPost("Vex", "Ironclad", false),
    fb.fallbackWarEndPost("Vex", "Ironclad", true, "surrender"), fb.fallbackWarEndPost("Vex", "Ironclad", false, "ceasefire"),
  ];
  check("every static event post has a title and a signed body",
    posts.every((p) => p.title.length > 3 && p.content.includes("— Vex")), JSON.stringify(posts[0]));
  const persona = stripComments(readFileSync("src/services/personaService.ts", "utf8"));
  const contexts = ["Server contest reaction forum post", "War declaration forum post (attacker)", "War declaration forum post (defender)",
    "War victory forum post", "War defeat regrouping forum post"];
  for (const c of contexts) {
    const at = persona.indexOf(`context: "${c}"`);
    const start = persona.lastIndexOf("safeAI", at);
    const end = persona.indexOf("});", at);
    const call = at >= 0 && start >= 0 ? persona.slice(start, end) : "";
    check(`"${c}": a static fallback, no retry`,
      !!call && /fallback: \(\) => fallback\w+Post\(/.test(call) && !/retry:\s*true/.test(call) && !/onRetrySuccess/.test(call),
      call ? "" : "call not found");
  }

  console.log(`\n=== ${pass} PASS / ${fail} FAIL ===`);
  await prisma.$disconnect();
  process.stdout.write("", () => process.exit(fail > 0 ? 1 : 0));
}

main().catch(async (e) => { console.error(e); await prisma.$disconnect(); process.exit(1); });
