/**
 * SEED4 (2026-12-24) — the seed empties EVERY table before it builds.
 *
 * It used a hand list of 57 deleteMany() calls; the schema has 70 models.
 * The 13 it missed survived a bare `npm run db:seed`, so a reseeded world kept
 * the old world's NarrativeEpoch, StoryLedger and ContentDrafts (measured: 11
 * rows) and was not the world `db:reset` builds. prisma/clearWorld.ts now
 * truncates every model Prisma knows.
 *
 *   W1  clearWorld's list is every model in schema.prisma (a stale generated
 *       client would drop the newest ones)
 *   W2  clearWorld really empties every table — run inside a transaction that
 *       is ALWAYS rolled back, so the dev DB is untouched (asserted)
 *   W3  the seed clears through clearWorld, first, and nowhere else by hand;
 *       no upsert carries an `update` branch (they cannot run — see seed.ts)
 *
 * The other half of SEED4 — a reseed equals a reset — needs two worlds built,
 * which destroys the DB, so it is not a suite check: scripts/world-fingerprint.ts
 * is the tool (PLAN.md SEED4 has the run).
 */
import "reflect-metadata";
import { readFileSync } from "node:fs";
import { Prisma, PrismaClient } from "@prisma/client";
import { stripComments } from "./lib/strip-comments";

const prisma = new PrismaClient();
let pass = 0, fail = 0;
function check(n: string, ok: boolean, d = "") {
  if (ok) { pass++; console.log(`  [PASS] ${n}${d ? ` — ${d}` : ""}`); }
  else { fail++; console.log(`  [FAIL] ${n}${d ? ` — ${d}` : ""}`); }
}

/** Rows the seed builds, which nothing at runtime removes — the "untouched" probe. */
async function worldShape(db: any) {
  return {
    servers: await db.gameServer.count({ where: { isPlayerHome: false } }),
    links: await db.serverLink.count(),
    forums: await db.forum.count(),
    personas: await db.aIPersona.count(),
    factions: await db.faction.count(),
    networks: await db.network.count(),
  };
}

async function main() {
  console.log("\n=== SEED4: the seed empties every table ===");
  const { worldTables, clearWorld } = await import("../prisma/clearWorld");

  // ── W1 ──
  console.log("\nW1 — the list is the schema");
  const schema = readFileSync(new URL("../prisma/schema.prisma", import.meta.url).pathname, "utf8");
  const declared = [...schema.matchAll(/^model\s+(\w+)\s*\{([\s\S]*?)^\}/gm)].map((m) => {
    const mapped = /@@map\("([^"]+)"\)/.exec(m[2]!);
    return mapped ? mapped[1]! : m[1]!;
  }).sort();
  const listed = [...worldTables()].sort();
  const missing = declared.filter((t) => !listed.includes(t));
  check("clearWorld lists every model schema.prisma declares (by table name)",
    declared.length > 60 && missing.length === 0 && listed.length === declared.length, `${listed.length} of ${declared.length}${missing.length ? ` — missing ${missing.join(", ")}` : ""}`);

  // ── W2 ──
  console.log("\nW2 — it empties them (in a transaction that is rolled back)");
  const before = await worldShape(prisma);
  const ROLLBACK = new Error("verify-seed4: roll back");
  let inside: { nonEmptyBefore: number; leftAfter: string[]; tables: number } | null = null;
  try {
    await prisma.$transaction(async (tx) => {
      // Fail rather than wait if the dev server holds a lock.
      await tx.$executeRawUnsafe("SET LOCAL lock_timeout = '5s'");
      let nonEmptyBefore = 0;
      for (const m of Prisma.dmmf.datamodel.models) if ((await (tx as any)[m.name.charAt(0).toLowerCase() + m.name.slice(1)].count()) > 0) nonEmptyBefore++;
      const tables = await clearWorld(tx);
      const leftAfter: string[] = [];
      for (const m of Prisma.dmmf.datamodel.models) {
        const n = await (tx as any)[m.name.charAt(0).toLowerCase() + m.name.slice(1)].count();
        if (n > 0) leftAfter.push(`${m.name}=${n}`);
      }
      inside = { nonEmptyBefore, leftAfter, tables };
      throw ROLLBACK;
    }, { timeout: 60_000 });
  } catch (e) {
    if (e !== ROLLBACK) { fail++; console.log(`  [FAIL] the clear could not run — ${e instanceof Error ? e.message : e}`); }
  }
  const seen = inside as { nonEmptyBefore: number; leftAfter: string[]; tables: number } | null;
  check("the clear empties every table (the probe had data in many first)",
    !!seen && seen.nonEmptyBefore >= 10 && seen.leftAfter.length === 0, seen ? `${seen.nonEmptyBefore} non-empty before · ${seen.leftAfter.length ? `left: ${seen.leftAfter.join(", ")}` : "0 rows left"} · ${seen.tables} tables` : "did not run");
  const after = await worldShape(prisma);
  check("…and the rollback left the dev DB as it was", JSON.stringify(after) === JSON.stringify(before) && before.servers > 0, JSON.stringify(after));

  // ── W3 ──
  console.log("\nW3 — the seed uses it");
  const seed = stripComments(readFileSync(new URL("../prisma/seed.ts", import.meta.url).pathname, "utf8"));
  const clearAt = seed.indexOf("await clearWorld(prisma)");
  const firstWrite = seed.search(/prisma\.\w+\.(create|createMany|upsert|update|updateMany)\(/);
  check("the seed clears through clearWorld, before its first write",
    clearAt > 0 && firstWrite > clearAt, `clear @${clearAt}, first write @${firstWrite}`);
  const handClears = seed.match(/prisma\.\w+\.deleteMany\(\s*\)/g) ?? [];
  check("…and keeps no hand-written clear list", handClears.length === 0, `${handClears.length} bare deleteMany()`);
  const liveUpdates = [...seed.matchAll(/\.upsert\(\{[\s\S]*?\bupdate:\s*\{\s*(\S)/g)].filter((m) => m[1] !== "}");
  check("no upsert has an update branch (the table is always empty when it runs)", liveUpdates.length === 0, `${liveUpdates.length} found`);

  console.log(`\n=== ${pass} PASS / ${fail} FAIL ===`);
  await prisma.$disconnect();
  process.stdout.write("", () => process.exit(fail > 0 ? 1 : 0));
}

main().catch(async (e) => {
  console.error(e);
  await prisma.$disconnect();
  process.exit(1);
});
