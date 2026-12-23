/**
 * Can a player read another player's credit balance through `whois`? (MD6)
 *
 * The maintainer's rule (2026-12-22): "Gate it behind a skill, we could use
 * some kind of defense and a minigame in some cases (when the task is extra
 * hard); this could become easier in the case of holding evidence or tracks
 * of said player hacking."
 *
 *   attack  = the viewer's social engineering
 *   defence = the target's cryptography + their wallet app's security
 *             (WALLET_SECURITY_BY_LEVEL: +15 stock … +60 at level 4)
 *   bonus   = evidence the viewer HOLDS on the target: the best evidence left
 *             by the target's detected hacks on the viewer's servers (/2), and
 *             a trace the viewer is running on them (+15) — capped at 50
 *   margin  = attack + bonus - defence
 *
 *   margin >= 0                 -> "clear": the balance is shown
 *   -25 <= margin < 0           -> "crackable": [ENCRYPTED], `whois.crack` offers
 *                                  a memory-trace minigame, harder the wider the gap
 *   margin < -25                -> "sealed": [ENCRYPTED]; evidence is the way in
 *
 * Pure, so a harness can drive every band without a database.
 */
import {
  WALLET_MAX_LEVEL,
  WALLET_SECURITY_BY_LEVEL,
  WHOIS_CRACKABLE_MARGIN,
  WHOIS_EVIDENCE_BONUS_CAP,
  WHOIS_EVIDENCE_DIVISOR,
  WHOIS_TRACE_BONUS,
} from "../config/gameBalance";

export type CreditIntelBand = "clear" | "crackable" | "sealed";

export interface CreditIntel {
  band: CreditIntelBand;
  margin: number;
  evidenceBonus: number;
  /** Memory-trace difficulty for the crackable band (4..9); 0 otherwise. */
  minigameDifficulty: number;
}

/** The wallet's defence: the owner's cryptography plus the app's security. */
export function walletDefence(cryptography: number, walletLevel: number): number {
  const level = Math.max(1, Math.min(WALLET_MAX_LEVEL, Math.round(walletLevel)));
  return cryptography + WALLET_SECURITY_BY_LEVEL[level]!;
}

/** What the viewer's evidence on the target is worth. */
export function whoisEvidenceBonus(bestDetectedEvidence: number | null, tracing: boolean): number {
  const fromEvidence = bestDetectedEvidence && bestDetectedEvidence > 0
    ? Math.floor(bestDetectedEvidence / WHOIS_EVIDENCE_DIVISOR)
    : 0;
  return Math.min(WHOIS_EVIDENCE_BONUS_CAP, fromEvidence + (tracing ? WHOIS_TRACE_BONUS : 0));
}

export function creditIntel(attack: number, defence: number, evidenceBonus: number): CreditIntel {
  const margin = attack + evidenceBonus - defence;
  if (margin >= 0) return { band: "clear", margin, evidenceBonus, minigameDifficulty: 0 };
  if (margin >= -WHOIS_CRACKABLE_MARGIN) {
    // -1..-25 -> 4..9: the breach dump starts at 4, and a near miss should be
    // a near-breach, not a trivial one.
    return { band: "crackable", margin, evidenceBonus, minigameDifficulty: 4 + Math.ceil(-margin / 5) };
  }
  return { band: "sealed", margin, evidenceBonus, minigameDifficulty: 0 };
}
