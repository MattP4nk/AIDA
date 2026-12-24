/**
 * SEED3 (2026-12-24) — the "crew" access rule: a server that only a crew can
 * crack. Stored in GameServer.accessRules as `{ type: "crew", value: N }`
 * (N >= 2). HackService.crewCheck enforces it; this only reads it.
 */
export function crewSize(accessRules: unknown): number | null {
  if (!Array.isArray(accessRules)) return null;
  for (const rule of accessRules) {
    if (rule && typeof rule === "object" && (rule as { type?: unknown }).type === "crew") {
      const n = Number((rule as { value?: unknown }).value);
      if (Number.isInteger(n) && n >= 2) return n;
    }
  }
  return null;
}
