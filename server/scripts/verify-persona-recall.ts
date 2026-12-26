/**
 * Personas ask for their own knowledge while they write (2026-12-26).
 *
 * `recall_knowledge` is an agent tool scoped to the persona a run acts for
 * (`AgentRunOptions.personaId`). Before it, a persona saw only the 5-10 newest
 * AIKnowledge rows pasted into its decision prompt, and nothing at all while
 * writing a mission briefing, designing a mission or writing faction lore.
 *
 *   PR-1  the tool returns ONLY the acting persona's live knowledge (not
 *         another persona's, not expired), plus the kinds it holds
 *   PR-2  `about` finds a name inside the intel, case-insensitively; a miss says so
 *   PR-3  `type` filters; `limit` is clamped to 25
 *   PR-4  with no persona the tool is not offered, and refuses if called anyway
 *   PR-5  onlyTools offers just recall_knowledge, and the prompt carries no
 *         create_* rules
 *   PR-6  recall counts as reading player text: create_server is refused after it
 *   PR-7  writeWithKnowledge: a persona recalls, then its answer is validated;
 *         an invalid answer gives null (the caller's one-shot call takes over)
 *   PR-8  the six writers pass the persona (structural — the wiring only)
 *
 * Needs the dev DB (fixture personas, deleted by id). No dev server.
 * Run: npx tsx scripts/verify-persona-recall.ts
 */
import "reflect-metadata";
import { PrismaClient } from "@prisma/client";
import { readFileSync } from "node:fs";
import { stripComments } from "./lib/strip-comments";

const prisma = new PrismaClient();
let pass = 0, fail = 0;
function check(n: string, ok: boolean, d = "") {
  if (ok) pass++; else fail++;
  console.log(`  [${ok ? "PASS" : "FAIL"}] ${n}${d ? ` — ${d}` : ""}`);
}
const silent = { warn: () => {}, info: () => {}, debug: () => {}, error: () => {}, child: () => silent } as any;
const tag = `pr${process.pid}`;
const personas: string[] = [];

/** A stub model: replies in order; records every (prompt, system) it was sent. */
function stubAI(replies: object[]) {
  const queue = replies.map((r) => JSON.stringify(r));
  const sent: Array<{ prompt: string; system: string }> = [];
  return {
    sent,
    ai: { generateOrThrow: async (prompt: string, system: string) => { sent.push({ prompt, system }); return { response: queue.shift() ?? '{"final": true, "result": "done"}' } as any; } },
  };
}

async function main() {
  const tools = await import("../src/services/aiAgentTools");
  const recall = tools.TOOLS.find((t) => t.name === "recall_knowledge")!;
  check("CONTROL: the tool exists", !!recall);

  const mk = async (name: string) => {
    const p = await prisma.aIPersona.create({ data: { type: "fixture", name: `${tag}-${name}`, personality: "{}", systemPrompt: "fixture" } });
    personas.push(p.id);
    return p;
  };
  const a = await mk("a");
  const b = await mk("b");
  const day = 86_400_000;
  await prisma.aIKnowledge.createMany({ data: [
    { personaId: a.id, source: "server_hack", type: "server_location", content: { serverName: "Kestrel-Vault", ip: "172.16.9.9" } },
    { personaId: a.id, source: "game_event", type: "faction_activity", content: { note: "Garrison moved assets" } },
    { personaId: a.id, source: "game_event", type: "faction_activity", content: { note: "old news" }, expiresAt: new Date(Date.now() - day) },
    { personaId: a.id, source: "mission_completion", type: "mission_feedback", content: { note: "too easy" } },
    { personaId: b.id, source: "server_hack", type: "server_location", content: { serverName: "B-Secret-Node" } },
  ] });
  for (let i = 0; i < 30; i++) await prisma.aIKnowledge.create({ data: { personaId: a.id, source: "game_event", type: "player_skill", content: { n: i } } });

  console.log("\nPR-1 — only the acting persona's live knowledge");
  {
    const r = await recall.execute(prisma, { limit: 25 }, { personaId: a.id });
    const text = JSON.stringify(r.knowledge);
    check("a full page of A's intel, none of B's", r.knowledge.length === 25 && !text.includes("B-Secret-Node"), `${r.knowledge.length} entries`);
    const all = await recall.execute(prisma, { type: "server_location" }, { personaId: a.id });
    check("B's intel is not (same type asked)", !JSON.stringify(all).includes("B-Secret-Node") && JSON.stringify(all).includes("Kestrel-Vault"), JSON.stringify(all.knowledge));
    const fa = await recall.execute(prisma, { type: "faction_activity" }, { personaId: a.id });
    check("expired intel is not returned", fa.knowledge.length === 1 && !JSON.stringify(fa).includes("old news"), JSON.stringify(fa.knowledge));
    const kinds = Object.fromEntries((r.kindsYouHold as Array<{ type: string; count: number }>).map((k) => [k.type, k.count]));
    check("kindsYouHold counts A's live kinds (expired not counted)", kinds.server_location === 1 && kinds.faction_activity === 1 && kinds.mission_feedback === 1 && kinds.player_skill === 30, JSON.stringify(kinds));
  }

  console.log("\nPR-2 — about");
  {
    const r = await recall.execute(prisma, { about: "kestrel-VAULT" }, { personaId: a.id });
    check("finds a name inside the content, case-insensitively", r.knowledge.length === 1 && r.knowledge[0].content.includes("Kestrel-Vault"), JSON.stringify(r.knowledge));
    const miss = await recall.execute(prisma, { about: "B-Secret-Node" }, { personaId: a.id });
    check("another persona's name is a miss, and the miss says so", miss.knowledge.length === 0 && /Nothing in your newest/.test(miss.note ?? ""), JSON.stringify(miss));
  }

  console.log("\nPR-3 — type and limit");
  {
    const r = await recall.execute(prisma, { limit: 1000 }, { personaId: a.id });
    check("limit is clamped to 25", r.knowledge.length === 25, `${r.knowledge.length}`);
    const d = await recall.execute(prisma, {}, { personaId: a.id });
    check("the default is 10", d.knowledge.length === 10, `${d.knowledge.length}`);
    const t = await recall.execute(prisma, { type: "mission_feedback" }, { personaId: a.id });
    check("type filters", t.knowledge.length === 1 && t.knowledge[0].type === "mission_feedback", JSON.stringify(t.knowledge));
  }

  console.log("\nPR-4 — no persona, no tool");
  {
    const r = await recall.execute(prisma, {});
    check("called with no persona it refuses (no knowledge returned)", !!r.error && !r.knowledge, JSON.stringify(r));
    const none = stubAI([{ tool: "recall_knowledge", params: {} }]);
    await tools.runAgentLoop("persona", none.ai as any, prisma, "system", "task", silent, 2);
    check("a run with no persona is not offered it", !none.sent[0]!.system.includes("recall_knowledge:"));
    check("…and asking anyway is refused as not found", /Tool "recall_knowledge" not found/.test(none.sent[1]?.prompt ?? ""), (none.sent[1]?.prompt ?? "").slice(-200));
    const withP = stubAI([{ tool: "recall_knowledge", params: { about: "kestrel" } }]);
    await tools.runAgentLoop("persona", withP.ai as any, prisma, "system", "task", silent, 2, [], { personaId: a.id });
    check("CONTROL: a persona run is offered it, and the result reaches the next round", withP.sent[0]!.system.includes("recall_knowledge:") && (withP.sent[1]?.prompt ?? "").includes("Kestrel-Vault"));
  }

  console.log("\nPR-5 — onlyTools");
  {
    const s = stubAI([{ final: true, result: "x" }]);
    await tools.runAgentLoop("missions", s.ai as any, prisma, "system", "task", silent, 2, [], { personaId: a.id, onlyTools: ["recall_knowledge"] });
    const listed = [...s.sent[0]!.system.matchAll(/^ {2}- ([a-z_]+):/gm)].map((m) => m[1]);
    check("only recall_knowledge is listed", JSON.stringify(listed) === JSON.stringify(["recall_knowledge"]), JSON.stringify(listed));
    check("no create_* rules for a run that cannot create", !/creation tools|CREATE IT/.test(s.sent[0]!.system));
    const full = stubAI([{ final: true, result: "x" }]);
    await tools.runAgentLoop("persona", full.ai as any, prisma, "system", "task", silent, 2, tools.WORLD_BUILDER_TOOLS, { personaId: a.id });
    check("CONTROL: a builder run still gets the create rules and the lookups", /creation tools/.test(full.sent[0]!.system) && full.sent[0]!.system.includes("get_servers:"));
  }

  console.log("\nPR-6 — recall taints the run: no building after it");
  {
    const builder = tools.TOOLS.find((t) => t.name === "create_server")!;
    const saved = builder.execute;
    let built = 0;
    builder.execute = async () => { built++; return { created: true }; };
    try {
      const s = stubAI([{ tool: "recall_knowledge", params: {} }, { tool: "create_server", params: { name: "X", ipAddress: "203.0.113.77", type: "underground", role: "router", securityLevel: 3 } }]);
      await tools.runAgentLoop("persona", s.ai as any, prisma, "system", "task", silent, 4, tools.WORLD_BUILDER_TOOLS, { personaId: a.id });
      check("create_server is refused after recall_knowledge", built === 0 && /refused: this run has read text players wrote/.test(s.sent.map((x) => x.prompt).join("\n")), `built ${built}`);
      const c = stubAI([{ tool: "create_server", params: { name: "X", ipAddress: "203.0.113.77", type: "underground", role: "router", securityLevel: 3 } }]);
      await tools.runAgentLoop("persona", c.ai as any, prisma, "system", "task", silent, 3, tools.WORLD_BUILDER_TOOLS, { personaId: a.id });
      check("CONTROL: without the recall it builds", built === 1, `built ${built}`);
    } finally {
      builder.execute = saved;
    }
  }

  console.log("\nPR-7 — writeWithKnowledge");
  {
    const validate = (p: any) => (p && typeof p.title === "string" && typeof p.description === "string" ? { title: p.title, description: p.description } : null);
    const s = stubAI([{ tool: "recall_knowledge", params: { about: "kestrel" } }, { final: true, result: { title: "Crack Kestrel", description: "Into the vault." } }]);
    const out = await tools.writeWithKnowledge({ kind: "missions", aiService: s.ai as any, prisma, logger: silent, personaId: a.id, systemPrompt: "sys", prompt: "write", expectedFormat: "{}", validate });
    check("it recalled (the intel reached round 2) and returned the validated answer", (s.sent[1]?.prompt ?? "").includes("Kestrel-Vault") && out?.title === "Crack Kestrel", JSON.stringify(out));
    check("only recall_knowledge was offered", [...s.sent[0]!.system.matchAll(/^ {2}- ([a-z_]+):/gm)].map((m) => m[1]).join() === "recall_knowledge");
    const direct = stubAI([{ title: "Plain", description: "No recall." }]);
    const d = await tools.writeWithKnowledge({ kind: "missions", aiService: direct.ai as any, prisma, logger: silent, personaId: a.id, systemPrompt: "sys", prompt: "write", expectedFormat: "{}", validate });
    check("answering without asking costs one call", d?.title === "Plain" && direct.sent.length === 1, `${direct.sent.length} call(s)`);
    const bad = stubAI([{ final: true, result: { nope: 1 } }]);
    const n = await tools.writeWithKnowledge({ kind: "missions", aiService: bad.ai as any, prisma, logger: silent, personaId: a.id, systemPrompt: "sys", prompt: "write", expectedFormat: "{}", validate });
    check("an invalid answer gives null", n === null);
  }

  console.log("\nPR-8 — the six writers pass the persona (wiring, structural)");
  {
    const src = (rel: string) => stripComments(readFileSync(new URL(rel, import.meta.url).pathname, "utf8"));
    const pa = src("../src/services/personaActionService.ts");
    check("persona decisions (director and leaders): both loops pass { personaId }", (pa.match(/runAgentLoop\([^;]*\{ personaId \}\);/g) ?? []).length === 2);
    check("persona issue_mission briefing goes through writeWithKnowledge", /writeWithKnowledge\(\{[\s\S]{0,300}personaId,/.test(pa));
    check("dynamic faction mission briefing: the leader", /writeWithKnowledge\(\{[\s\S]{0,300}personaId: leader\.id/.test(src("../src/services/personaMissionGenService.ts")));
    check("Game Master mission design: the Game Master", /writeWithKnowledge\(\{[\s\S]{0,300}personaId: gameMaster\.id/.test(src("../src/services/missionGenerator.ts")));
    check("faction lore: the faction's persona", /aiPersona\?\.id/.test(src("../src/services/serverContentService.ts")) && /personaId \? \{ personaId \} : \{\}/.test(src("../src/services/serverContentService.ts")));
    check("the Architect: the game_master persona", /architect \? \{ personaId: architect\.id \} : \{\}/.test(src("../src/services/storyProgressionService.ts")));
  }
}

main()
  .catch((e) => { fail++; console.error("HARNESS ERROR:", e); })
  .finally(async () => {
    // Knowledge cascades with its persona; delete by id only.
    try {
      if (personas.length) await prisma.aIPersona.deleteMany({ where: { id: { in: personas } } });
      const left = await prisma.aIKnowledge.count({ where: { personaId: { in: personas } } });
      check("cleanup: fixture personas and their knowledge are gone", left === 0 && (await prisma.aIPersona.count({ where: { id: { in: personas } } })) === 0, `${left} knowledge row(s) left`);
    } catch (e) {
      fail++; console.log(`  [FAIL] cleanup — ${(e as Error).message}`);
    }
    await prisma.$disconnect();
    console.log(`\n=== ${pass} PASS / ${fail} FAIL ===`);
    process.exit(fail ? 1 : 0);
  });
