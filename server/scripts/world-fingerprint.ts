/**
 * SEED4 (2026-12-24) — print the STRUCTURE of the world in the database, so
 * two worlds can be compared: `db:reset` (seed on an empty schema) against a
 * bare `db:seed` on a populated one. They must match — that is what "the seed
 * is idempotent" means here.
 *
 * Structure, not bytes: ids, timestamps and the values the seed draws at
 * random (access keys, NPC passwords, view counts) are left out, and file
 * contents with them (keys are planted in files).
 *
 *   npx tsx scripts/world-fingerprint.ts [out.json]
 *
 * Prints one line per section (rows + a hash); writes the full fingerprint
 * to out.json when given, for a diff. Read-only. Not a harness: comparing two
 * worlds means building both, and the seed empties every table.
 */
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { Prisma, PrismaClient } from "@prisma/client";

const prisma = new PrismaClient();

async function main() {
  const sections: Record<string, unknown> = {};

  // Every table's row count.
  const counts: Record<string, number> = {};
  for (const m of Prisma.dmmf.datamodel.models) {
    const delegate = (prisma as any)[m.name.charAt(0).toLowerCase() + m.name.slice(1)];
    counts[m.name] = await delegate.count();
  }
  sections.counts = counts;

  const servers = await prisma.gameServer.findMany({
    select: { ipAddress: true, name: true, type: true, role: true, securityLevel: true, isPublic: true, accessMethod: true, accessRules: true, isPlayerHome: true, owner: { select: { username: true } }, network: { select: { name: true } }, faction: { select: { name: true } } },
  });
  sections.servers = servers.map((s) => JSON.stringify({ ...s, owner: s.owner?.username ?? null, network: s.network?.name ?? null, faction: s.faction?.name ?? null })).sort();

  const links = await prisma.serverLink.findMany({ select: { source: { select: { ipAddress: true } }, target: { select: { ipAddress: true } }, linkType: true } });
  sections.links = links.map((l) => `${l.source.ipAddress}>${l.target.ipAddress}:${l.linkType}`).sort();

  sections.users = (await prisma.user.findMany({ select: { username: true, role: true, isActive: true } })).map((u) => `${u.username}|${u.role}|${u.isActive}`).sort();
  sections.personas = (await prisma.aIPersona.findMany({ select: { name: true, type: true } })).map((p) => `${p.name}|${p.type}`).sort();
  sections.factions = (await prisma.faction.findMany({ select: { name: true, isHidden: true } })).map((f) => `${f.name}|${f.isHidden}`).sort();
  sections.forums = (await prisma.forum.findMany({ select: { url: true, name: true, category: true, securityLevel: true, isHoneypot: true } })).map((f) => JSON.stringify(f)).sort();

  const files = await prisma.fileSystemNode.findMany({ select: { name: true, type: true, isHidden: true, server: { select: { ipAddress: true } } } });
  sections.files = files.map((f) => `${f.server?.ipAddress ?? "-"}:${f.type}:${f.name}:${f.isHidden}`).sort();

  const posts = await prisma.post.findMany({ select: { title: true, isSticky: true, forum: { select: { url: true } }, author: { select: { username: true } } } });
  sections.posts = posts.map((p) => `${p.forum.url}|${p.author.username}|${p.title}|${p.isSticky}`).sort();

  for (const [name, value] of Object.entries(sections)) {
    const json = JSON.stringify(value);
    const rows = Array.isArray(value) ? value.length : Object.keys(value as object).length;
    console.log(`${name.padEnd(9)} ${String(rows).padStart(5)}  ${createHash("sha256").update(json).digest("hex").slice(0, 16)}`);
  }
  const out = process.argv[2];
  if (out) writeFileSync(out, JSON.stringify(sections, null, 1));
  await prisma.$disconnect();
}

main().catch(async (e) => {
  console.error(e);
  await prisma.$disconnect();
  process.exit(1);
});
