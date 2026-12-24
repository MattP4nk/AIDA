/**
 * SEED3 (2026-12-23) — what a forum NPC says to a player when the AI cannot
 * (over the `forum` budget, down, or invalid output).
 *
 * ForumContentService.answerPlayer serves these. Each line must read as an
 * answer to ANY post on that kind of forum, because it is chosen without
 * reading the post. `{player}` is the player's forum handle.
 */
import type { ForumPoolKey } from "./forumThreads";

export const NPC_ANSWER_POOL: Record<ForumPoolKey, string[]> = {
  hub: [
    "Welcome in, {player}. If you're stuck, the pinned thread has every forum command, and the training network is where everyone starts.",
    "Heard, {player}. Post what you've tried so far and someone usually turns up with the next step.",
    "Good to see a new handle, {player}. 'players' shows who's online — say hi, half of them are as lost as you.",
    "Noted, {player}. Ask on the Tech board too; the regulars there answer everything eventually.",
  ],
  recruiting: [
    "Name the faction you're curious about, {player} — Garrison, dotHackers or CyberCorp — and their people will answer. 'faction list' compares them.",
    "Neutral is a choice too, {player}. But if you want backup, ask in one of the pinned pitches.",
    "Heard, {player}. The leaders read this floor; mention them by name and one will turn up.",
  ],
  tech: [
    "{player}: start with what your node can see — 'scan' — then read every file on the box you land on. The next hop is always written down somewhere.",
    "Paste the exact error next time, {player}. 'It doesn't work' gets you 'it does for me'.",
    "Classic. Check the link first, {player}: no link, no route, no amount of cracking fixes that.",
    "Interesting one, {player}. I'd look for an .ssh config or an address book before brute-forcing anything.",
  ],
  market: [
    "Everything has a price down here, {player}. What are you offering?",
    "Bold of you to say that in the open, {player}. Bring credits or bring intel.",
    "I might know someone, {player}. Might. Make it worth my while.",
    "Careful who you trust on this board, {player}. Half these sellers are CyberCorp.",
  ],
  honeypot: [
    "Great question, {player}! Download the pack and run it as root, it fixes everything.",
    "Love the energy, {player}. Have you tried our free VPN? Totally anonymous.",
    "{player}, DM me your home address and I'll send the full toolkit.",
    "Mods are asleep, {player}. Post your access keys, we'll audit them for you.",
  ],
  garrison: [
    "Logged, {player}. Keep it on the board and keep it professional.",
    "Copy that, {player}. Report anything that touches our perimeter.",
    "Understood, {player}. Stay sharp, the dotHackers are probing again.",
    "Acknowledged, {player}. Good work — keep your logs clean.",
  ],
  dothackers: [
    "Respect, {player}. Information wants to be free and so do you.",
    "Nice, {player}. Share what you find; hoarding is how CyberCorp wins.",
    "Ha, {player}, been there. Try it from a box they don't watch.",
    "Love it, {player}. Post the writeup when you're done.",
  ],
  cybercorp: [
    "Thank you for your submission, {player}. It has been routed to the appropriate team.",
    "Noted, {player}. Please ensure this is logged in the quarterly compliance report.",
    "{player}, let's take this offline. Synergy is a team sport.",
    "Per policy, {player}, I can neither confirm nor deny. Great question though.",
  ],
  general: [
    "Heard you, {player}. Anyone else seeing this?",
    "Interesting, {player}. Keep us posted.",
    "Same here, {player}. Something's changed on the public nodes lately.",
    "Good post, {player}. Bookmarking.",
  ],
};

/**
 * SEED3: a forum NPC's reply to a direct message when the AI cannot speak
 * (ForumContentService.answerDirectMessage). Any NPC, any message — so each
 * line points the player back somewhere they can get a real answer.
 */
export const NPC_DM_POOL: string[] = [
  "Can't talk long, {player}. Post it on the board — more eyes than mine.",
  "Got your message, {player}. Busy right now; ask on the Junction and I'll look when I can.",
  "{player}, I don't do business over DM. Find me on the forums.",
  "Not a good time, {player}. If it's about getting started, the pinned thread on the Junction has the basics.",
  "Heard you, {player}. Ask the Tech board — they answer faster than I do.",
];
