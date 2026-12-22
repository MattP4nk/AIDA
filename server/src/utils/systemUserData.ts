import crypto from "crypto";

export const SYSTEM_USERNAME = "SYSTEM";

/**
 * The SYSTEM account's row — ONE definition for the runtime upsert
 * (`systemUser.ts`) and the seed. Kept free of a database import so the seed
 * can use it with its own client.
 *
 * It is an `npc`, inactive account: it authors system mail and files automated
 * moderation reports, and must not appear where players are listed
 * (`role: { not: "npc" }` filters — admin players, the AI's `get_players`).
 * Until 2026-12-22 it was created lazily with the defaults (`player`, active),
 * and the seed did not create it at all, so a fresh world minted it mid-game.
 */
export function systemUserCreateData() {
  return {
    username: SYSTEM_USERNAME,
    email: "system@aida.internal",
    password: crypto.randomBytes(32).toString("hex"),
    homeIp: "0.0.0.0",
    role: "npc",
    isActive: false,
  };
}
