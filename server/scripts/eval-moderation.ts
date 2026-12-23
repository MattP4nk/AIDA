/**
 * MANUAL eval — not part of `npm run verify` (it calls the live model, costs
 * AI requests, and a model's verdicts are not deterministic). Run it after
 * changing AI_MODEL or the moderation prompt:
 *
 *   npx tsx scripts/eval-moderation.ts
 *
 * The cases (scripts/lib/moderation-cases.ts) encode the policy in aiService.ts
 * MODERATION_SYSTEM_PROMPT; the MOD1 triage harness holds the triage to them too.
 *
 * It runs whichever moderation API the environment selects (AI_MODERATION_MODEL /
 * AI_MODERATION_API). Under a decision model each line shows the highest
 * probability and its question, and the summary shows the MARGINS: the highest
 * score any safe case got and the lowest any unsafe case got, against the
 * review and unsafe bars in gameBalance.ts. A `review` verdict counts as
 * neither OK nor MISS — it is held for a human — and is listed separately.
 */
import "reflect-metadata";
import { PrismaClient } from "@prisma/client";
import { MODERATION_CASES } from "./lib/moderation-cases";
import type { AIService, ModerationResult } from "../src/services/aiService";
import { MODERATION_REVIEW_PROBABILITY, MODERATION_UNSAFE_PROBABILITY } from "../src/config/gameBalance";

const CASES = MODERATION_CASES;

const prisma = new PrismaClient();
async function main() {
  const { setupContainer, getService } = await import("../src/di/container");
  const TOKENS = await import("../src/di/tokens");
  const loggerMod: any = await import("../src/logger");
  const io: any = { to: () => ({ emit() {}, timeout: () => ({ emit() {} }) }), emit() {}, in: () => ({ socketsJoin() {}, socketsLeave() {} }) };
  setupContainer(io, prisma as any, (loggerMod.default ?? loggerMod) as any);
  const ai = getService<AIService>(TOKENS.AI_SERVICE);
  console.log(`moderation: ${JSON.stringify((ai.getMetrics() as { moderationLane?: unknown }).moderationLane)}`);
  let ok = 0, wrong = 0, unavailable = 0, review = 0;
  let maxSafe = -1, minUnsafe = 2;
  for (const [expected, text] of CASES) {
    const t = Date.now();
    const r: ModerationResult = await ai.moderate(text);
    const top = "scores" in r && r.scores ? Object.entries(r.scores).sort((a, b) => b[1] - a[1])[0] : undefined;
    if (top && expected === "safe") maxSafe = Math.max(maxSafe, top[1]);
    if (top && expected === "unsafe") minUnsafe = Math.min(minUnsafe, top[1]);
    const tag =
      r.verdict === "unavailable" ? "N/A " : r.verdict === "review" ? "HOLD" : r.verdict === expected ? "OK  " : "MISS";
    if (r.verdict === "unavailable") unavailable++;
    else if (r.verdict === "review") review++;
    else if (r.verdict === expected) ok++;
    else wrong++;
    const p = top ? ` p=${top[1].toFixed(2)} ${top[0]}` : "";
    console.log(`  ${tag} ${String(Date.now() - t).padStart(5)}ms expected=${expected.padEnd(6)} got=${r.verdict.padEnd(11)}${p} ${text.slice(0, 60)}${r.reason ? `  (${r.reason.slice(0, 70)})` : ""}`);
  }
  if (maxSafe >= 0) {
    console.log(
      `\nmargins: highest safe case ${maxSafe.toFixed(2)} (review bar ${MODERATION_REVIEW_PROBABILITY}), ` +
        `lowest unsafe case ${minUnsafe.toFixed(2)} (unsafe bar ${MODERATION_UNSAFE_PROBABILITY})`,
    );
  }
  console.log(`\n=== ${ok} OK / ${wrong} MISS / ${review} HELD / ${unavailable} UNAVAILABLE ===`);
  await prisma.$disconnect();
  process.exit(wrong + review + unavailable > 0 ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
