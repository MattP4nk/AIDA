/**
 * NPC handle accounts a harness's fixture content brought into being.
 *
 * Stocking a fixture forum posts pool threads as NPC handles, and
 * resolveNpcHandleUserId CREATES the handle's account the first time it is
 * used — on a fresh DB, `q4_analyst` first exists because a harness stocked a
 * fixture CyberCorp forum. Deleting the fixture forum cascades its posts,
 * replies and memberships, but not the account: check-fixture-leaks caught
 * three such accounts after a fresh-DB suite (SEED2, 2026-12-23).
 *
 * Snapshot before, then delete the NPC accounts that are new AND idle — no
 * post, reply or forum membership left anywhere. A handle the running server
 * itself used meanwhile (a live forum stocked at boot) still has its post, so
 * it is kept: it is world content, not fixture residue.
 */
import type { PrismaClient } from "@prisma/client";
import { deleteFixtureUsers } from "./delete-fixture-user";

export async function snapshotNpcIds(prisma: PrismaClient): Promise<Set<string>> {
  return new Set((await prisma.user.findMany({ where: { role: "npc" }, select: { id: true } })).map((u) => u.id));
}

/** Returns the usernames deleted. */
export async function deleteNewIdleNpcs(prisma: PrismaClient, before: ReadonlySet<string>): Promise<string[]> {
  const fresh = (await prisma.user.findMany({ where: { role: "npc" }, select: { id: true, username: true } }))
    .filter((u) => !before.has(u.id));
  const idle: typeof fresh = [];
  for (const u of fresh) {
    const [posts, replies, members] = await Promise.all([
      prisma.post.count({ where: { authorId: u.id } }),
      prisma.postReply.count({ where: { authorId: u.id } }),
      prisma.forumMember.count({ where: { userId: u.id } }),
    ]);
    if (posts + replies + members === 0) idle.push(u);
  }
  await deleteFixtureUsers(prisma, idle.map((u) => u.id));
  return idle.map((u) => u.username);
}
