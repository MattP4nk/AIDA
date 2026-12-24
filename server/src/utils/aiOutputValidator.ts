/**
 * AI Output Validator
 *
 * Validates and sanitizes JSON output from AI responses.
 * Each validator returns a typed result or null if invalid.
 * Logs validation failures for debugging.
 *
 * When validation fails AND an AIService + retry callback are provided,
 * the original request is automatically queued for retry.
 */

import logger from "../logger";
import { isPathSafe } from "./pathSanitizer";
import type { AIService } from "../services/aiService";

// ═══════════════════════════════════════════════════════════════════
// Validate-or-Retry Helper
// ═══════════════════════════════════════════════════════════════════

/**
 * Validate AI output and automatically queue for retry if validation fails.
 * Returns the validated result or null (caller uses fallback).
 *
 * @param response - Raw AI response string
 * @param validator - The validation function to apply
 * @param aiService - AIService instance (for queueing retry)
 * @param retryContext - Original prompt + systemPrompt + onSuccess callback + expected JSON format
 * @param jsonType - "object" or "array" for JSON extraction
 */
export function validateOrRetry<T>(
  response: string,
  validator: (parsed: any) => T | null,
  aiService?: AIService | null,
  retryContext?: {
    prompt: string;
    systemPrompt?: string;
    onSuccess: (response: string) => void;
    expectedFormat?: string; // JSON schema hint appended on retry, e.g. '{ "title": "string (3-80 chars)", "description": "string (10-500 chars)" }'
  },
  jsonType: "object" | "array" = "object",
): T | null {
  const parsed = extractJSON(response, jsonType);
  const validated = validator(parsed);

  if (!validated && aiService && retryContext) {
    // AI responded but output was invalid — queue for retry with format hint
    aiService.queueForRetry(
      retryContext.prompt,
      retryContext.systemPrompt,
      retryContext.onSuccess,
      retryContext.expectedFormat,
    );
    logger.debug("AI output failed validation — queued for retry with format hint");
  }

  return validated;
}

// ═══════════════════════════════════════════════════════════════════
// Common Helpers
// ═══════════════════════════════════════════════════════════════════

/**
 * Extract and parse JSON from an AI response string.
 * Handles both object `{...}` and array `[...]` patterns.
 */
export function extractJSON(response: string, type: "object" | "array" = "object"): any | null {
  const startChar = type === "array" ? "[" : "{";
  const endChar = type === "array" ? "]" : "}";

  let startIdx = response.indexOf(startChar);
  while (startIdx !== -1) {
    // Try parsing from this position by tracking bracket depth
    let depth = 0;
    for (let i = startIdx; i < response.length; i++) {
      if (response[i] === startChar) depth++;
      else if (response[i] === endChar) depth--;

      if (depth === 0) {
        try {
          return JSON.parse(response.substring(startIdx, i + 1));
        } catch {
          break; // This balanced block wasn't valid JSON, try next start position
        }
      }
    }
    startIdx = response.indexOf(startChar, startIdx + 1);
  }
  return null;
}

function isNonEmptyString(val: unknown, minLen: number = 1, maxLen: number = Infinity): val is string {
  return typeof val === "string" && val.trim().length >= minLen && val.length <= maxLen;
}

function logInvalid(schema: string, reason: string, data?: unknown): void {
  logger.debug({ schema, reason, sample: typeof data === "string" ? data.slice(0, 100) : data }, "AI output validation failed");
}

// ═══════════════════════════════════════════════════════════════════
// Message Output — { subject, content }
// ═══════════════════════════════════════════════════════════════════

export interface ValidatedMessage {
  subject: string;
  content: string;
}

export function validateMessageOutput(parsed: any): ValidatedMessage | null {
  if (!parsed || typeof parsed !== "object") {
    logInvalid("Message", "not an object", parsed);
    return null;
  }

  const subject = typeof parsed.subject === "string" ? parsed.subject.trim() : "";
  const content = typeof parsed.content === "string" ? parsed.content.trim() : "";

  if (!content || content.length < 5) {
    logInvalid("Message", "content too short or empty", { subject, contentLen: content.length });
    return null;
  }

  return {
    subject: subject.slice(0, 120) || "Message",
    content: content.slice(0, 3000),
  };
}

// ═══════════════════════════════════════════════════════════════════
// Mission Output — { title, description }
// ═══════════════════════════════════════════════════════════════════

export interface ValidatedMission {
  title: string;
  description: string;
}

export function validateMissionOutput(parsed: any): ValidatedMission | null {
  if (!parsed || typeof parsed !== "object") {
    logInvalid("Mission", "not an object", parsed);
    return null;
  }

  if (!isNonEmptyString(parsed.title, 3, 80)) {
    logInvalid("Mission", "title invalid (need 3-80 non-empty chars)", { title: parsed.title });
    return null;
  }

  if (!isNonEmptyString(parsed.description, 10, 500)) {
    logInvalid("Mission", "description invalid (need 10-500 non-empty chars)", { descLen: parsed.description?.length });
    return null;
  }

  return {
    title: parsed.title.trim(),
    description: parsed.description.trim(),
  };
}

// ═══════════════════════════════════════════════════════════════════
// Decision Output — { action, reason, details?, target? }
// ═══════════════════════════════════════════════════════════════════

const VALID_ACTION_TYPES = new Set([
  "issue_mission", "create_story_arc", "send_message",
  "forum_post", "trigger_event", "none",
]);

export interface ValidatedDecision {
  action: string;
  reason: string;
  details?: any;
  target?: string;
}

export function validateDecisionOutput(parsed: any): ValidatedDecision | null {
  if (!parsed || typeof parsed !== "object") {
    logInvalid("Decision", "not an object", parsed);
    return null;
  }

  if (!VALID_ACTION_TYPES.has(parsed.action)) {
    logInvalid("Decision", `invalid action type: ${parsed.action}`, { action: parsed.action });
    return null;
  }

  return {
    action: parsed.action,
    reason: typeof parsed.reason === "string" ? parsed.reason.trim() : "AI decision",
    details: parsed.details,
    target: typeof parsed.target === "string" ? parsed.target : undefined,
  };
}

// ═══════════════════════════════════════════════════════════════════
// Content Plan — { directories[], files[] }
// ═══════════════════════════════════════════════════════════════════

export interface ValidatedContentPlan {
  directories: Array<{ path: string; isHidden?: boolean; isProtected?: boolean }>;
  files: Array<{ path: string; content: string; isHidden?: boolean; isEncrypted?: boolean; isProtected?: boolean }>;
}

/**
 * R14b bounds for AI-authored content plans.
 *
 * Deepest path in the seeded world is 3 segments, so 8 is generous. The point
 * of a depth cap is not to match content but to stop a model emitting a
 * thousand-segment path that `ensureDir` would walk one `upsert` at a time.
 */
const MAX_PLAN_DIRECTORIES = 100;
const MAX_PLAN_FILES = 100;
const MAX_PLAN_PATH_LENGTH = 512;
const MAX_PLAN_PATH_DEPTH = 8;

/**
 * A path an AI proposed is acceptable to write.
 *
 * R14b: the whole check used to be `typeof d.path === "string" &&
 * d.path.startsWith("/")`. No length bound, no depth bound, and no `..`
 * rejection — despite `utils/pathSanitizer.ts` existing and being used by
 * `fileService` (9x `isPathSafe`) and `commandModules/helpers.ts`. It simply
 * was not applied on the AI path.
 *
 * `..` was mitigated only by accident: the filesystem is parentId-keyed, so a
 * literal `..` becomes a directory NAMED `..` rather than escaping anywhere.
 * That is a property of the storage layer, not a validation, and it would stop
 * being true the moment anything resolved these paths against a real tree.
 */
function isAcceptablePlanPath(path: unknown): path is string {
  if (typeof path !== "string") return false;
  if (!path.startsWith("/")) return false;
  if (path.length > MAX_PLAN_PATH_LENGTH) return false;

  // Reject doubled separators outright. Stripping the leading slash below
  // would otherwise turn "//evil" into "evil" and defeat isPathSafe's own
  // `startsWith("//")` rule — the sanitizer would have caught it, but only if
  // handed the path intact.
  if (path.includes("//")) return false;

  const segments = path.split("/").filter(Boolean);
  if (segments.length === 0) return false;
  if (segments.length > MAX_PLAN_PATH_DEPTH) return false;

  // Reuse the existing checker rather than write a second traversal test.
  // It rejects `..`, null bytes, `//` and drive letters; it expects a relative
  // path, so the leading slash is stripped first.
  return isPathSafe(path.slice(1));
}

export function validateContentPlan(parsed: any): ValidatedContentPlan | null {
  if (!parsed || typeof parsed !== "object") {
    logInvalid("ContentPlan", "not an object", parsed);
    return null;
  }

  if (!Array.isArray(parsed.directories) || !Array.isArray(parsed.files)) {
    logInvalid("ContentPlan", "missing directories or files array");
    return null;
  }

  // R14b: `d &&` / `f &&` guard the element itself. Without it a null entry
  // threw a TypeError OUT of the validator instead of returning null cleanly —
  // so a malformed plan crashed its caller rather than being rejected.
  const directories = parsed.directories
    .filter((d: any) => d && isAcceptablePlanPath(d.path))
    .slice(0, MAX_PLAN_DIRECTORIES)
    .map((d: any) => ({
      path: d.path,
      isHidden: Boolean(d.isHidden),
      isProtected: Boolean(d.isProtected),
    }));

  const files = parsed.files
    .filter((f: any) =>
      f &&
      isAcceptablePlanPath(f.path) &&
      typeof f.content === "string" &&
      f.content.trim().length > 0,
    )
    .slice(0, MAX_PLAN_FILES)
    .map((f: any) => ({
      path: f.path,
      content: String(f.content).slice(0, 3000),
      isHidden: Boolean(f.isHidden),
      isEncrypted: Boolean(f.isEncrypted),
      isProtected: Boolean(f.isProtected),
    }));

  // Report truncation rather than silently dropping content: a plan arriving
  // with 10k entries is a signal about the model, not routine.
  if (parsed.directories.length > MAX_PLAN_DIRECTORIES || parsed.files.length > MAX_PLAN_FILES) {
    logInvalid(
      "ContentPlan",
      `oversized plan truncated: ${parsed.directories.length} dirs / ${parsed.files.length} files ` +
        `capped to ${MAX_PLAN_DIRECTORIES}/${MAX_PLAN_FILES}`,
    );
  }

  if (files.length === 0 && directories.length === 0) {
    logInvalid("ContentPlan", "all entries filtered out (empty paths or content)");
    return null;
  }

  return { directories, files };
}

// ═══════════════════════════════════════════════════════════════════
// Architect Evaluation — { narrativeSummary, interventions[], epochTransition? }
// ═══════════════════════════════════════════════════════════════════

const VALID_INTERVENTION_TYPES = new Set([
  "send_message", "plant_clue", "trigger_event",
  "adjust_tension", "create_mission", "grant_token", "reveal_faction",
  "declare_war",
]);

export interface ValidatedIntervention {
  type: string;
  target?: string;
  data?: any;
  reasoning?: string;
}

export interface ValidatedArchitectEvaluation {
  narrativeSummary: string;
  interventions: ValidatedIntervention[];
  epochTransition?: { title: string; summary: string } | undefined;
}

export function validateArchitectEvaluation(parsed: any): ValidatedArchitectEvaluation | null {
  if (!parsed || typeof parsed !== "object") {
    logInvalid("ArchitectEval", "not an object", parsed);
    return null;
  }

  if (!isNonEmptyString(parsed.narrativeSummary, 5)) {
    logInvalid("ArchitectEval", "narrativeSummary too short or missing");
    return null;
  }

  if (!Array.isArray(parsed.interventions)) {
    logInvalid("ArchitectEval", "interventions not an array");
    return null;
  }

  const interventions = parsed.interventions
    .filter((i: any) => i && typeof i.type === "string" && VALID_INTERVENTION_TYPES.has(i.type))
    .map((i: any) => ({
      type: i.type,
      target: typeof i.target === "string" ? i.target : undefined,
      data: i.data,
      reasoning: typeof i.reasoning === "string" ? i.reasoning : undefined,
    }));

  const result: ValidatedArchitectEvaluation = {
    narrativeSummary: parsed.narrativeSummary.trim().slice(0, 1000),
    interventions,
  };

  if (parsed.epochTransition && typeof parsed.epochTransition === "object") {
    if (isNonEmptyString(parsed.epochTransition.title) && isNonEmptyString(parsed.epochTransition.summary)) {
      result.epochTransition = {
        title: parsed.epochTransition.title.trim(),
        summary: parsed.epochTransition.summary.trim(),
      };
    }
  }

  return result;
}

// ═══════════════════════════════════════════════════════════════════
// Story Arc Plan — { steps[], premise }
// ═══════════════════════════════════════════════════════════════════

export interface ValidatedStoryArcPlan {
  premise: string;
  steps: Array<{
    title: string;
    description: string;
    objectiveType?: string;
    successBranch?: string;
    failureBranch?: string;
  }>;
}

export function validateStoryArcPlan(parsed: any): ValidatedStoryArcPlan | null {
  if (!parsed || typeof parsed !== "object") {
    logInvalid("StoryArc", "not an object", parsed);
    return null;
  }

  if (!isNonEmptyString(parsed.premise, 10)) {
    logInvalid("StoryArc", "premise too short or missing");
    return null;
  }

  if (!Array.isArray(parsed.steps) || parsed.steps.length < 2) {
    logInvalid("StoryArc", "steps array missing or too short (need >= 2)");
    return null;
  }

  // The prompt (storyMissionService.ts) asks the model for `narrativeBrief`,
  // but this filtered on `description` — a field the model was never asked to
  // produce. Every step was therefore dropped, `steps.length < 2` tripped, and
  // arc creation returned null with "AI failed to generate story arc"
  // REGARDLESS of how good the response was. Accept either spelling: field-name
  // contracts between prompt and validator are untyped, and models drift.
  const stepBody = (s: any): string | null => {
    for (const key of ["description", "narrativeBrief", "brief", "summary"]) {
      if (isNonEmptyString(s?.[key], 10)) return s[key];
    }
    return null;
  };

  // Branches are legitimately either a step number (jump to step N) or a
  // keyword ("complete" / "adapt" / "fail"). Requiring `typeof === "string"`
  // silently discarded every numeric branch, so all branching degraded to a
  // fixed linear chain.
  const branch = (v: unknown): string | undefined => {
    if (typeof v === "string" && v.trim().length > 0) return v.trim();
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
    return undefined;
  };

  const steps = parsed.steps
    .filter((s: any) => isNonEmptyString(s?.title, 3) && stepBody(s) !== null)
    .map((s: any) => ({
      title: s.title.trim().slice(0, 80),
      description: stepBody(s)!.trim().slice(0, 500),
      objectiveType: typeof s.objectiveType === "string" ? s.objectiveType : undefined,
      successBranch: branch(s.successBranch),
      failureBranch: branch(s.failureBranch),
    }));

  if (steps.length < 2) {
    logInvalid("StoryArc", "after filtering, fewer than 2 valid steps remain");
    return null;
  }

  return {
    premise: parsed.premise.trim().slice(0, 500),
    steps,
  };
}

// ═══════════════════════════════════════════════════════════════════
// Forum Posts — [{ authorHandle, title, content }]
// ═══════════════════════════════════════════════════════════════════

export interface ValidatedForumPost {
  authorHandle: string;
  authorPersonality: string;
  title: string;
  content: string;
  isSticky?: boolean;
  storyRelevant?: boolean;
}

export function validateForumPosts(parsed: any): ValidatedForumPost[] | null {
  if (!Array.isArray(parsed)) {
    logInvalid("ForumPosts", "not an array", parsed);
    return null;
  }

  const valid = parsed
    .filter((p: any) =>
      // R14b: `p &&` — a null element threw out of the validator.
      p &&
      isNonEmptyString(p.authorHandle, 1) &&
      isNonEmptyString(p.title, 3) &&
      isNonEmptyString(p.content, 10),
    )
    .map((p: any) => ({
      authorHandle: p.authorHandle.trim(),
      authorPersonality: typeof p.authorPersonality === "string" ? p.authorPersonality.trim() : "",
      title: p.title.trim().slice(0, 200),
      content: p.content.trim().slice(0, 3000),
      isSticky: Boolean(p.isSticky),
      storyRelevant: Boolean(p.storyRelevant),
    }));

  if (valid.length === 0) {
    logInvalid("ForumPosts", "all entries filtered out (missing required fields)");
    return null;
  }

  return valid;
}

// ═══════════════════════════════════════════════════════════════════
// Forum Reply — { reply, memoryEntry? }
// ═══════════════════════════════════════════════════════════════════

export interface ValidatedForumReply {
  reply: string;
  memoryEntry?: { summary: string; topic: string } | null;
}

export function validateForumReply(parsed: any): ValidatedForumReply | null {
  if (!parsed || typeof parsed !== "object") {
    logInvalid("ForumReply", "not an object", parsed);
    return null;
  }

  // "PASS" is the prompt's own way to decline, and four characters: the
  // 5-character minimum rejected it as malformed, so every decline was
  // retried until the budget ran out and the fallback was served (SEED3).
  const passed = typeof parsed.reply === "string" && parsed.reply.trim().toUpperCase() === "PASS";
  if (!passed && !isNonEmptyString(parsed.reply, 5)) {
    logInvalid("ForumReply", "reply too short or missing");
    return null;
  }

  return {
    reply: parsed.reply.trim().slice(0, 3000),
    memoryEntry: parsed.memoryEntry && typeof parsed.memoryEntry === "object"
      ? {
          summary: typeof parsed.memoryEntry.summary === "string" ? parsed.memoryEntry.summary.trim() : "",
          topic: typeof parsed.memoryEntry.topic === "string" ? parsed.memoryEntry.topic.trim() : "",
        }
      : null,
  };
}
