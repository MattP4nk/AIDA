/**
 * AI Fallback Generators
 *
 * Template-driven content for when AI is unavailable.
 * Uses existing faction voice, employee rosters, and lore data
 * to produce contextually appropriate fallback content.
 *
 * Welcome / departure / promotion mail and forum thread starters moved to the
 * content pools (src/content/, SEED1b).
 */

// ═══════════════════════════════════════════════════════════════════
// Persona Action Fallbacks
// ═══════════════════════════════════════════════════════════════════

/**
 * Pick a default action type when AI can't decide.
 * Weighted by persona type to feel natural.
 */
export function fallbackActionDecision(personaType: string): {
  type: string;
  reasoning: string;
} | null {
  const weights: Record<string, Array<{ type: string; weight: number; reasoning: string }>> = {
    faction_leader: [
      { type: "issue_mission", weight: 5, reasoning: "Routine mission assignment to keep operatives active" },
      { type: "forum_post", weight: 3, reasoning: "Maintaining faction presence on forums" },
      { type: "send_message", weight: 2, reasoning: "Checking in with active operatives" },
    ],
    game_master: [
      { type: "plant_clue", weight: 4, reasoning: "Seeding breadcrumbs for curious players" },
      { type: "trigger_event", weight: 3, reasoning: "Maintaining narrative tension" },
      { type: "send_message", weight: 3, reasoning: "Guiding players toward discoveries" },
    ],
    aida: [
      { type: "send_message", weight: 5, reasoning: "Cryptic signal to those who listen" },
      { type: "plant_clue", weight: 5, reasoning: "Fragments of memory surfacing" },
    ],
  };

  const options = weights[personaType] || weights.faction_leader!;
  const totalWeight = options.reduce((sum, o) => sum + o.weight, 0);
  let roll = Math.random() * totalWeight;

  for (const option of options) {
    roll -= option.weight;
    if (roll <= 0) {
      return { type: option.type, reasoning: option.reasoning };
    }
  }

  return options[0] ? { type: options[0].type, reasoning: options[0].reasoning } : null;
}

// ═══════════════════════════════════════════════════════════════════
// Persona Reply Fallbacks
// ═══════════════════════════════════════════════════════════════════

function pickRandom<T>(arr: T[]): T {
  return arr[Math.floor(Math.random() * arr.length)]!;
}

const PERSONA_REPLY_TEMPLATES: Record<string, string[]> = {
  garrison: [
    "Message received. I'll review this intel and respond through proper channels. Stand by.",
    "Acknowledged. Operations are busy — I'll circle back when the situation clears. Stay sharp.",
    "Your report is noted. Maintain your position and await further instructions.",
  ],
  dothackers: [
    "got your msg. things are heated right now — stay low. i'll hit you back when the dust settles.",
    "heard you. the signal's noisy lately. keep your head down and watch your six.",
    "message logged. the mesh is shifting — i need to verify some things first. talk soon.",
  ],
  cybercorp: [
    "Your message has been received and logged. I'm currently in strategic review — response to follow.",
    "Noted. Current priorities require my attention. I'll schedule a response within the cycle.",
    "Message acknowledged. Corporate channels are secure. Expect a detailed response shortly.",
  ],
  darknet: [
    "... the signal carries your words. I hear them. But the interference is heavy. Wait.",
    "Your message echoes through the mesh. The fragments are restless. I will find clarity and respond.",
    "... heard. The deep is turbulent now. Watch for my signal. It will come when the noise clears.",
  ],
  default: [
    "I received your message. The network is experiencing interference. I'll respond when the signal stabilizes.",
    "Message received. Processing. I'll contact you when I have clarity.",
    "Your transmission was received. Stand by for a response.",
  ],
};

/**
 * Generate an in-character reply when AI is unavailable.
 */
export function fallbackPersonaReply(
  _personaName: string,
  factionShortName: string | null,
): string {
  const templates = factionShortName
    ? (PERSONA_REPLY_TEMPLATES[factionShortName] || PERSONA_REPLY_TEMPLATES.default!)
    : PERSONA_REPLY_TEMPLATES.default!;
  return pickRandom(templates);
}

// ═══════════════════════════════════════════════════════════════════
// World-event posts (GEN3) — a leader always speaks when their faction wins
// or loses ground; the AI gives them their own voice when it can.
// ═══════════════════════════════════════════════════════════════════

/** A faction leader's post on a server contest result. */
export function fallbackContestPost(
  leaderName: string,
  serverName: string,
  won: boolean,
): { title: string; content: string } {
  return won
    ? pickRandom([
        { title: `${serverName} is ours`, content: `We took ${serverName}. Hold it, harden it, and do not get comfortable — they will come back for it.\n\n— ${leaderName}` },
        { title: `Contest won: ${serverName}`, content: `${serverName} flies our colours now. Good work, all of you. Keep your traces clean.\n\n— ${leaderName}` },
      ])
    : pickRandom([
        { title: `We lost ${serverName}`, content: `${serverName} is gone — for now. Learn from it. We regroup, and we take it back.\n\n— ${leaderName}` },
        { title: `Contest lost: ${serverName}`, content: `They beat us to ${serverName}. Nobody rests on that. Check your tools, then check them again.\n\n— ${leaderName}` },
      ]);
}

/** A faction leader's post when war is declared — by them, or on them. */
export function fallbackWarDeclarationPost(
  leaderName: string,
  enemyName: string,
  weDeclared: boolean,
): { title: string; content: string } {
  return weDeclared
    ? { title: `War on ${enemyName}`, content: `As of now we are at war with ${enemyName}. Every server they hold is a target. Make them feel it.\n\n— ${leaderName}` }
    : { title: `${enemyName} has declared war`, content: `${enemyName} has declared war on us. Lock down your homes, watch your traces, and stand with your faction.\n\n— ${leaderName}` };
}

/** A faction leader's post when a war ends. */
export function fallbackWarEndPost(
  leaderName: string,
  enemyName: string,
  won: boolean,
  reason: string,
): { title: string; content: string } {
  const how = reason === "surrender" ? "surrendered" : "agreed to a ceasefire";
  return won
    ? { title: `Victory over ${enemyName}`, content: `The war is over: ${enemyName} ${how}. You earned this. Remember who stood their ground.\n\n— ${leaderName}` }
    : { title: `The war with ${enemyName} is over`, content: `We ${reason === "surrender" ? "lost this one" : "stepped back"} against ${enemyName}. We are still here. We rebuild, and we remember.\n\n— ${leaderName}` };
}

// ═══════════════════════════════════════════════════════════════════
// Mission Flavor Fallbacks
// ═══════════════════════════════════════════════════════════════════

/**
 * Generate template mission title + description when AI can't flavor them.
 */
export function fallbackMissionFlavor(
  templateTitle: string,
  factionShortName: string | null,
): { title: string; description: string } {
  const flavorMap: Record<string, string> = {
    garrison: "Garrison Command has issued new orders. Review your objectives and execute with precision.",
    dothackers: "new job dropped in the mesh. check the details and move fast — the window is closing.",
    cybercorp: "A new directive has been assigned to your portfolio. Deliverables are outlined below.",
    darknet: "... a signal emerges from the deep. Follow it. The fragments will guide you.",
  };
  return {
    title: templateTitle,
    description: flavorMap[factionShortName || ""] || "A new mission is available. Review the objectives and proceed.",
  };
}

// ═══════════════════════════════════════════════════════════════════
// Story Step Fallbacks
// ═══════════════════════════════════════════════════════════════════

/**
 * Generate a template narrative for a story step when AI can't write one.
 */
export function fallbackStoryStep(
  stepTitle: string,
): { title: string; description: string } {
  return {
    title: stepTitle || "Next Operation",
    description: "Your handler has issued new instructions. Proceed with the objectives as briefed.",
  };
}

// ═══════════════════════════════════════════════════════════════════
// Recruitment DM Fallbacks
// ═══════════════════════════════════════════════════════════════════

/**
 * Generate a template recruitment message when AI can't create one.
 */
export function fallbackRecruitmentDM(): { subject: string; content: string } {
  return {
    subject: "Something stirs in the deep net",
    content: "You've been noticed. There are layers beneath the surface that most never see. If you're curious, keep digging. Not everything is as it seems.\n\n— ???",
  };
}

// ═══════════════════════════════════════════════════════════════════
// Story Event Retry Marking
// ═══════════════════════════════════════════════════════════════════

/**
 * When Architect evaluation fails, don't lose the events.
 * Return a flag indicating retry is needed.
 */
export function shouldRetryArchitectEvaluation(
  unprocessedCount: number,
  lastFailureAt: number | null,
): boolean {
  // Don't retry if we just failed (wait at least 15 min)
  if (lastFailureAt && Date.now() - lastFailureAt < 15 * 60 * 1000) {
    return false;
  }
  // Retry if there are enough unprocessed events
  return unprocessedCount >= 5;
}
