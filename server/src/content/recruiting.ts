/**
 * SEED3 (2026-12-23) — The Recruiting Floor: the one level-1 board where
 * every recruiting faction is present. A faction's own board is members-only
 * (FA), so before this a new player had nowhere to meet a faction before
 * joining it.
 *
 * Each visible faction's leader pins a pitch (ForumContentService.stockForum),
 * and answers a player who replies to it or names the faction
 * (answerPlayer). These are the leaders' words when the AI cannot speak;
 * every answer ends with the command that joins. Keys are Faction.shortName.
 */

export const LEADER_PITCHES: Record<string, { title: string; content: string }> = {
  garrison: {
    title: "The Garrison is recruiting — read before you apply",
    content: "We keep the network standing while everyone else tries to knock it over. You will get structure, cover, and work that matters. You will not get to freelance.\n\nAsk your questions here. When you are ready: faction join garrison\n\n— Commander Steele",
  },
  dothackers: {
    title: "dotHackers: no masters, no badges, no NDAs",
    content: "We crack what they lock and we share what we find. No ranks worth bragging about, no salary, no one reading your mail but us.\n\nReply if you want in, or just to argue. Then: faction join dothackers\n\n— gh0st",
  },
  cybercorp: {
    title: "CyberCorp Talent Acquisition — open positions",
    content: "CyberCorp offers competitive compensation, protected infrastructure, and a clear career ladder for motivated security professionals. Loyalty is rewarded. Questions are welcome in this thread.\n\nTo begin onboarding: faction join cybercorp\n\n— Director Chen",
  },
};

/** A leader's answer to a would-be recruit, without the AI. `{player}` is their handle. */
export const LEADER_RECRUIT_ANSWERS: Record<string, string[]> = {
  garrison: [
    "Noted, {player}. The Garrison values discipline over flash. If that suits you: faction join garrison",
    "{player}, we train our people and we cover them. Prove you can follow a briefing. faction join garrison",
    "A fair question, {player}. The short answer: order keeps the network alive. If you agree, faction join garrison",
  ],
  dothackers: [
    "Heh. Good question, {player}. Information wants to be free — so do you. faction join dothackers",
    "{player}, nobody here will tell you what to do. That's the whole point. faction join dothackers",
    "You'd fit in, {player}. Bring curiosity, leave the badge at home. faction join dothackers",
  ],
  cybercorp: [
    "Thank you for your interest, {player}. Your profile has been noted. To begin onboarding: faction join cybercorp",
    "{player}, CyberCorp rewards results. Our benefits package is unmatched. faction join cybercorp",
    "An excellent question, {player}. HR will follow up after onboarding. faction join cybercorp",
  ],
};

/**
 * The factions a text asks about, by name, short name or leader. Faction
 * keys, deduplicated; the caller decides what more than one means.
 */
export function factionsNamedIn(text: string): string[] {
  const t = text.toLowerCase();
  const named: string[] = [];
  if (/garrison|steele/.test(t)) named.push("garrison");
  if (/dot\s?hack|gh0st|ghost/.test(t)) named.push("dothackers");
  if (/cyber\s?corp|director chen|\bchen\b/.test(t)) named.push("cybercorp");
  return named;
}
