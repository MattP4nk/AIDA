import { prisma } from "../database/client";
import { SYSTEM_USERNAME, systemUserCreateData } from "./systemUserData";

export { SYSTEM_USERNAME };

/**
 * The id of the SYSTEM user, creating it on first use.
 *
 * It authors system mail and files automated moderation reports. This was a
 * private find-then-create in messageService; `username` is `@unique`, so two
 * concurrent first calls both missed the find and the second create threw
 * P2002. An upsert keyed on the unique field is a single statement.
 *
 * The seed creates it too (2026-12-22), so this create is the fallback for a
 * world seeded before then.
 */
export async function getSystemUserId(): Promise<string> {
  const user = await prisma.user.upsert({
    where: { username: SYSTEM_USERNAME },
    // Not `{}`: a world seeded before 2026-12-22 holds SYSTEM as an ACTIVE
    // `player` (the old create), which player listings then returned. Every
    // resolution corrects it (end-of-Phase-7 review).
    update: { role: "npc", isActive: false },
    create: systemUserCreateData(),
    select: { id: true },
  });
  return user.id;
}
