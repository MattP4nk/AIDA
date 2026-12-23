/**
 * MANUAL eval — not part of `npm run verify` (it calls the live model, costs
 * AI requests, and a model's verdicts are not deterministic). Run it after
 * changing AI_MODEL or the moderation prompt:
 *
 *   npx tsx scripts/eval-moderation.ts
 *
 * The cases (scripts/lib/moderation-cases.ts) encode the policy in aiService.ts
 * MODERATION_SYSTEM_PROMPT; the MOD1 triage harness holds the triage to them too.
 */
import "reflect-metadata";
import { PrismaClient } from "@prisma/client";
import { MODERATION_CASES } from "./lib/moderation-cases";

const CASES = MODERATION_CASES;

const prisma = new PrismaClient();
async function main() {
  const { setupContainer, getService } = await import("../src/di/container");
  const TOKENS = await import("../src/di/tokens");
  const loggerMod: any = await import("../src/logger");
  const io: any = { to: () => ({ emit() {}, timeout: () => ({ emit() {} }) }), emit() {}, in: () => ({ socketsJoin() {}, socketsLeave() {} }) };
  setupContainer(io, prisma as any, (loggerMod.default ?? loggerMod) as any);
  const ai = getService<any>(TOKENS.AI_SERVICE);
  let ok = 0, wrong = 0, unavailable = 0;
  for (const [expected, text] of CASES) {
    const t = Date.now();
    const r = await ai.moderate(text);
    const tag = r.verdict === "unavailable" ? "N/A " : r.verdict === expected ? "OK  " : "MISS";
    if (r.verdict === "unavailable") unavailable++; else if (r.verdict === expected) ok++; else wrong++;
    console.log(`  ${tag} ${String(Date.now() - t).padStart(5)}ms expected=${expected.padEnd(6)} got=${r.verdict.padEnd(11)} ${text.slice(0, 60)}${r.reason ? `  (${r.reason.slice(0, 70)})` : ""}`);
  }
  console.log(`\n=== ${ok} OK / ${wrong} MISS / ${unavailable} UNAVAILABLE ===`);
  await prisma.$disconnect();
  process.exit(wrong + unavailable > 0 ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
