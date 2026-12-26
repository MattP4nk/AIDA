/**
 * How a player appears to another — a username, or their alias
 * (aliasService.publicIdentities is the rule; this resolves it lazily, the
 * way services here break require cycles). For surfaces that name a player
 * to someone else: forums, chat and mail, hacking traces.
 */
import type AliasService from "../services/aliasService";
import type { PublicIdentity } from "../services/aliasService";
import { ALIAS_SERVICE } from "../di/tokens";

async function aliasService(): Promise<AliasService> {
  const { getService } = await import("../di/container");
  return getService<AliasService>(ALIAS_SERVICE);
}

/** `userId` as `observerId` sees them; `observerId` null for a public surface. */
export async function shownAs(userId: string, observerId: string | null): Promise<PublicIdentity> {
  return (await aliasService()).publicIdentity(userId, observerId);
}

/** Several players as `observerId` sees them, keyed by User.id. */
export async function shownAsMany(userIds: readonly string[], observerId: string | null): Promise<Map<string, PublicIdentity>> {
  return (await aliasService()).publicIdentities(userIds, observerId);
}
