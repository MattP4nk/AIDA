/**
 * SEED4 (2026-12-24) — empty every table the schema defines, before the seed
 * builds the world.
 *
 * The seed used to clear with a hand-written list of 57 `deleteMany()` calls.
 * The schema has 70 models, and the 13 the list had fallen behind on
 * (NarrativeEpoch, StoryLedger, ContentDraft, PlayerMission, MessageReport, …)
 * survived a bare `npm run db:seed` whenever cascades did not reach them —
 * so a reseeded world inherited the old world's epoch and story ledger, and
 * was not the world `db:reset` builds. `db:reset` never noticed: it drops the
 * schema first, so the list only ever ran against empty tables.
 *
 * The list is now Prisma's own model list, so a model added tomorrow is
 * cleared without anyone remembering to. One TRUNCATE, no CASCADE: every
 * foreign key is between tables in this list, so a table outside it that
 * referenced one of ours would be a surprise worth an error, not a silent
 * wipe. Transactional in Postgres, which is how scripts/verify-seed4-world-clear
 * tests it without destroying anything.
 */
import { Prisma } from "@prisma/client";

/** Every table the schema defines, by its database name. */
export function worldTables(): string[] {
  return Prisma.dmmf.datamodel.models.map((m) => m.dbName ?? m.name);
}

/** TRUNCATE every world table. Returns how many tables were emptied. */
export async function clearWorld(db: { $executeRawUnsafe: (sql: string) => Promise<unknown> }): Promise<number> {
  const tables = worldTables();
  const list = tables.map((t) => `"${t.replace(/"/g, '""')}"`).join(", ");
  await db.$executeRawUnsafe(`TRUNCATE TABLE ${list} RESTART IDENTITY`);
  return tables.length;
}
