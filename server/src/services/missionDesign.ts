/**
 * GEN3 (2026-12-23) — the parameters an AI-designed mission must stay inside.
 *
 * The AI chooses and mixes a mission's objectives itself (maintainer
 * direction: "Ai should also choose and mix the objectives (always between the
 * parameters of our system)"). The parameters are DERIVED from the system, not
 * kept by hand: the objective types the authored template pool uses at the
 * player's level, each type's target range in that pool, and the metadata
 * values the pool gives it. Servers, files and transmissions are bound by
 * provisioning, never chosen by the model.
 */
import { OBJECTIVE_TYPES } from "./missionObjectiveTypes";

export interface ObjectiveRule {
  type: string;
  description: string;
  progressType: "count" | "boolean";
  /** count types: the range the pool uses. */
  min?: number;
  max?: number;
  /** metadata keys the designer chooses, and the values the pool allows. */
  values: Record<string, unknown[]>;
}

/** Mission types the pool uses. */
export const DESIGNABLE_MISSION_TYPES = ["hack", "steal", "explore", "social", "mixed"] as const;
/** How many objectives a designed mission may have (the pool uses 2-5). */
export const DESIGNED_OBJECTIVES_MIN = 1;
export const DESIGNED_OBJECTIVES_MAX = 5;

const isPlaceholder = (v: unknown) => typeof v === "string" && /^\{.*\}$/.test(v);

interface TemplateLike {
  minLevel: number;
  objectives: Array<{ type: string; target: unknown; metadata?: Record<string, unknown> }>;
}

/** The objective types (and their ranges and values) a player at this level may be given. */
export function deriveObjectiveRules(playerLevel: number, templates: Iterable<TemplateLike>): Map<string, ObjectiveRule> {
  const rules = new Map<string, ObjectiveRule>();
  for (const t of templates) {
    if (t.minLevel > playerLevel) continue;
    for (const o of t.objectives) {
      const def = OBJECTIVE_TYPES.get(o.type);
      if (!def) continue;
      let rule = rules.get(o.type);
      if (!rule) {
        rule = { type: o.type, description: def.description, progressType: def.progressType as "count" | "boolean", values: {} };
        rules.set(o.type, rule);
      }
      if (rule.progressType === "count" && typeof o.target === "number") {
        rule.min = Math.min(rule.min ?? o.target, o.target);
        rule.max = Math.max(rule.max ?? o.target, o.target);
      }
      for (const [k, v] of Object.entries(o.metadata ?? {})) {
        if (isPlaceholder(v)) continue;
        const list = (rule.values[k] ??= []);
        if (!list.some((x) => JSON.stringify(x) === JSON.stringify(v))) list.push(v);
      }
    }
  }
  // A count type the pool never gave a number cannot be ranged: leave it out.
  for (const [type, rule] of rules) {
    if (rule.progressType === "count" && (rule.min === undefined || rule.max === undefined)) rules.delete(type);
  }
  return rules;
}

/** A designer-supplied file name, made safe for a path segment, or null. */
export function sanitizeObjectiveFileName(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const name = raw.trim().replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "").slice(0, 48);
  return name.length >= 3 ? name : null;
}

/** Roles a designed mission's own target may have (content is keyed by role). */
export const DESIGNABLE_TARGET_ROLES = ["database", "workstation", "email", "router", "firewall", "dns"] as const;
/** Objective types that are about one specific file on the target. */
export const FILE_OBJECTIVE_TYPES = new Set(["steal", "delete_file", "download_file", "exfiltrate_data"]);

/** A designer-supplied target, held to the system: a plain name and a known role. */
export function sanitizeDesignedTarget(raw: unknown): { name: string; role: string } | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as { name?: unknown; role?: unknown };
  if (typeof r.name !== "string") return null;
  const name = r.name.replace(/[^A-Za-z0-9 ._'-]/g, "").replace(/\s+/g, " ").trim().slice(0, 40);
  if (name.length < 3) return null;
  const role = (DESIGNABLE_TARGET_ROLES as readonly string[]).includes(r.role as string) ? (r.role as string) : "workstation";
  return { name, role };
}

/** What the model returned for one objective. */
export interface RawObjective {
  type?: unknown;
  description?: unknown;
  target?: unknown;
  metadata?: unknown;
}

/**
 * The model's objectives, held to the rules: unknown types mapped to a
 * canonical one or dropped, counts clamped into the pool's range, booleans
 * true, metadata only from the allowed values, one objective per type, at most
 * DESIGNED_OBJECTIVES_MAX. Ids, progress and completion are the system's.
 */
export function buildDesignedObjectives(raw: unknown, rules: Map<string, ObjectiveRule>): Array<Record<string, unknown>> {
  if (!Array.isArray(raw)) return [];
  const out: Array<Record<string, unknown>> = [];
  const seen = new Set<string>();
  for (const [i, r] of (raw as RawObjective[]).entries()) {
    if (out.length >= DESIGNED_OBJECTIVES_MAX) break;
    if (!r || typeof r !== "object" || typeof r.type !== "string") continue;
    const type = rules.has(r.type) ? r.type : normalizeObjectiveType(r.type);
    const rule = type ? rules.get(type) : undefined;
    if (!rule || seen.has(rule.type)) continue;
    seen.add(rule.type);
    let target: number | boolean = true;
    if (rule.progressType === "count") {
      const n = Math.round(Number(r.target));
      target = Number.isFinite(n) ? Math.min(rule.max!, Math.max(rule.min!, n)) : rule.min!;
    }
    const given = r.metadata && typeof r.metadata === "object" ? (r.metadata as Record<string, unknown>) : {};
    const metadata: Record<string, unknown> = {};
    for (const [k, allowed] of Object.entries(rule.values)) {
      const pick = allowed.find((v) => JSON.stringify(v) === JSON.stringify(given[k]));
      metadata[k] = pick !== undefined ? pick : allowed[0];
    }
    // SEED1a: a file objective may name its file — provisioning plants it.
    if (FILE_OBJECTIVE_TYPES.has(rule.type)) {
      const fileName = sanitizeObjectiveFileName((given as { fileName?: unknown }).fileName);
      if (fileName) metadata.fileName = fileName;
    }
    const description = typeof r.description === "string" && r.description.trim() ? r.description.trim().slice(0, 160) : rule.description;
    out.push({
      id: `obj_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 8)}`,
      type: rule.type,
      description,
      target,
      current: typeof target === "number" ? 0 : false,
      completed: false,
      ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
    });
  }
  return out;
}

/**
 * Map a non-canonical objective type to the closest canonical one, or null.
 * (Was MissionGeneratorService.mapToCanonicalType, for the AI path that never
 * ran; the designed path uses it.)
 */
export function normalizeObjectiveType(aiType: string): string | null {
  const normalized = aiType.toLowerCase().replace(/[\s-]/g, "_");

  // Direct match after normalization
  if (OBJECTIVE_TYPES.has(normalized)) return normalized;

  // Common AI-generated type → canonical type mappings
  const mappings: Record<string, string> = {
    infiltrate: "hack",
    breach: "hack",
    crack: "hack",
    intrude: "hack",
    penetrate: "hack",
    access: "gain_access",
    gain_access_to: "gain_access",
    download: "steal_count",
    extract: "steal_count",
    exfiltrate: "steal_count",
    steal_data: "steal_count",
    steal_files: "steal_count",
    upload: "upload_file",
    delete: "delete_file",
    remove: "delete_file",
    erase: "delete_file",
    send_message: "message",
    communicate: "message",
    contact: "contact_player",
    reach_out: "contact_player",
    post: "forum_post",
    reply: "forum_reply",
    discover: "explore",
    find: "explore",
    scan: "explore",
    map: "explore",
    connect: "connect_server",
    level_up: "skill_level",
    train: "gain_xp",
    earn: "earn_credits",
    collect_credits: "earn_credits",
    spend: "spend_credits",
    join: "join_faction",
  };

  if (mappings[normalized]) return mappings[normalized];

  // Prefix matching: e.g. "hack_something" → "hack"
  for (const [key] of OBJECTIVE_TYPES) {
    if (normalized.startsWith(key)) return key;
  }

  return null;

}
