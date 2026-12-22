/**
 * The SYSTEM account is world infrastructure: seeded, an `npc`, inactive.
 *
 * It authors system mail and files automated moderation reports. Until
 * 2026-12-22 it was created lazily with the defaults (`player`, active) and the
 * seed did not create it, so:
 *   - the first fresh-DB suite run caught a world minting it mid-game
 *     (check-fixture-leaks: "left behind: SYSTEM");
 *   - it was listed as a player wherever players are filtered by
 *     `role: { not: "npc" }` (admin players, the AI's `get_players` tool).
 *
 * SU-3: the AI personas' accounts, same defect shape (The Architect).
 *
 * Reads the dev DB. One write: SU-2 sets the SYSTEM row to the pre-2026-12-22
 * state (active `player`) to prove resolution corrects it, and puts the seeded
 * state back in a `finally` — by id, logging any failure.
 */
import "reflect-metadata";
import { PrismaClient } from "@prisma/client";
import { readFileSync } from "node:fs";
import { stripComments } from "./lib/strip-comments";

const prisma = new PrismaClient();
let pass = 0, fail = 0;
function check(n: string, ok: boolean, d = "") {
  if (ok) { pass++; console.log(`  [PASS] ${n}${d ? ` — ${d}` : ""}`); }
  else { fail++; console.log(`  [FAIL] ${n}${d ? ` — ${d}` : ""}`); }
}
const read = (rel: string) => stripComments(readFileSync(new URL(rel, import.meta.url).pathname, "utf8"), rel);

async function main() {
  console.log("\n=== SYSTEM user ===");
  const { SYSTEM_USERNAME, systemUserCreateData } = await import("../src/utils/systemUserData");

  console.log("\nSU-1 — one definition");
  const data = systemUserCreateData();
  check("it is an inactive npc", data.role === "npc" && data.isActive === false, JSON.stringify({ role: data.role, isActive: data.isActive }));
  const runtime = read("../src/utils/systemUser.ts");
  const seed = read("../prisma/seed.ts");
  check("the runtime upsert creates from it", /create:\s*systemUserCreateData\(\)/.test(runtime));
  check("the runtime upsert also CORRECTS an old row (was `update: {}` — a pre-2026-12-22 world kept SYSTEM an active player)",
    /update:\s*\{\s*role:\s*"npc",\s*isActive:\s*false\s*\}/.test(runtime));
  check("the seed creates from it",/prisma\.user\.create\(\{\s*data:\s*systemUserCreateData\(\)\s*\}\)/.test(seed));
  const { execSync } = await import("node:child_process");
  const literal = execSync(`grep -rln "system@aida.internal" src prisma || true`, { encoding: "utf8" }).trim().split("\n").filter(Boolean);
  check("the email literal lives in ONE file", literal.length === 1 && literal[0]!.endsWith("systemUserData.ts"), literal.join(", "));
  const tools = read("../src/services/aiAgentTools.ts");
  check("the AI forum-post author excludes SYSTEM",
    /role:\s*"npc",\s*username:\s*\{\s*not:\s*SYSTEM_USERNAME\s*\}/.test(tools));

  console.log("\nSU-2 — the row the world holds");
  const row = await prisma.user.findUnique({ where: { username: SYSTEM_USERNAME }, select: { id: true, role: true, isActive: true } });
  check("SYSTEM exists before anything needs it (seeded)", !!row);
  check("and is an inactive npc", row?.role === "npc" && row?.isActive === false, JSON.stringify(row));
  const asPlayer = await prisma.user.count({ where: { role: { not: "npc" }, username: SYSTEM_USERNAME } });
  check("a `role: { not: \"npc\" }` player query does not return it", asPlayer === 0, `${asPlayer} returned`);
  const { getSystemUserId } = await import("../src/utils/systemUser");
  check("getSystemUserId resolves to that row (no second account)", row ? (await getSystemUserId()) === row.id : false);
  if (row) {
    try {
      await prisma.user.update({ where: { id: row.id }, data: { role: "player", isActive: true } });
      await getSystemUserId();
      const fixed = await prisma.user.findUnique({ where: { id: row.id }, select: { role: true, isActive: true } });
      check("an OLD row (active player) is corrected when resolved", fixed?.role === "npc" && fixed?.isActive === false, JSON.stringify(fixed));
    } finally {
      await prisma.user.update({ where: { id: row.id }, data: { role: "npc", isActive: false } })
        .catch((e) => { fail++; console.log(`  [FAIL] cleanup — SYSTEM row not restored: ${e}`); });
    }
  }

  // ── SU-3 persona accounts ─────────────────────────────────────────
  // Same shape of defect: The Architect's account was minted mid-game the
  // first time it acted (fresh-DB suite, 2026-12-22). Read-only: look each
  // persona up the way resolveAiPersonaUserId does — id, email, name.
  console.log("\nSU-3 — every persona's account exists before it acts");
  check("the seed resolves persona accounts with the runtime resolver",
    /resolveAiPersonaUserId\(persona\.id\)/.test(seed));
  const personas = await prisma.aIPersona.findMany({ select: { id: true, name: true } });
  check("PRECONDITION: the world has personas", personas.length > 0, `${personas.length}`);
  const missing: string[] = [];
  for (const p of personas) {
    const u = await prisma.user.findFirst({
      where: { OR: [{ id: `ai_${p.id}` }, { email: `${p.id}@ai.aida.internal` }, { username: p.name }] },
      select: { role: true },
    });
    if (!u || u.role !== "npc") missing.push(`${p.name}${u ? ` (role ${u.role})` : ""}`);
  }
  check("each has an npc account", missing.length === 0, missing.join(", ") || `${personas.length} ok`);

  console.log(`\n=== ${pass} PASS / ${fail} FAIL ===`);
  await prisma.$disconnect();
  const { prisma: appPrisma } = await import("../src/database/client");
  await appPrisma.$disconnect();
  process.stdout.write("", () => process.exit(fail > 0 ? 1 : 0));
}

main().catch(async (e) => {
  console.error(e);
  await prisma.$disconnect();
  process.exit(1);
});
