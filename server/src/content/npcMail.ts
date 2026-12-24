/**
 * SEED1b (2026-12-23) — faction leaders' mail, for when the AI cannot write it.
 *
 * Mail stays AI-first (it is personal); a pool entry is the fallback. Each is
 * drawn unused-first against what the player has already received (the filled
 * text of their inbox), so a player who joins, leaves and rejoins does not get
 * the same letter twice. Placeholders: {name} (the player), {rank} (promotion).
 *
 * Replaces 2-3 inline templates per faction whose "personalisation" was a regex
 * swapping the first of operative|recruit|node|associate for the name.
 */
import { fill, pickUnused } from "./pick";

export type MailKind = "welcome" | "departure" | "promotion";

export interface MailEntry {
  subject: string;
  content: string;
}

type FactionMail = Record<MailKind, MailEntry[]>;

export const NPC_MAIL_POOL: Record<"garrison" | "dothackers" | "cybercorp" | "darknet", FactionMail> = {
  garrison: {
    welcome: [
      { subject: "Clearance granted", content: "Welcome aboard, {name}. Your clearance has been granted. Report to your section chief for assignment." },
      { subject: "Service record opened", content: "{name}: recruitment confirmed. Your service record is clean — keep it that way. Garrison Command expects discipline." },
      { subject: "Status: ACTIVE", content: "Operative {name}, status ACTIVE. Access your briefing materials and await deployment. The grid doesn't defend itself." },
      { subject: "First standing order", content: "{name}, your first standing order: learn the 192.168.1.x perimeter by heart before you touch anything outside it." },
      { subject: "Welcome to the Garrison", content: "You signed the oath, {name}. From here on, every log you leave is evidence — for us or against you. Make it count." },
    ],
    departure: [
      { subject: "Discharge processed", content: "{name}, your discharge has been processed and your access revoked. Garrison Command notes your service." },
      { subject: "Status: INACTIVE", content: "Operative {name}: status INACTIVE. Clearance revoked. The grid is less defended without you." },
      { subject: "Credentials returned", content: "Your credentials have been rotated out, {name}. If we meet on the wrong side of a firewall, it will not be personal." },
      { subject: "Exit debrief", content: "{name}, the Garrison does not chase deserters. It does keep files. Yours is closed — for now." },
      { subject: "Access revoked", content: "Access revoked. Whatever you saw inside stays inside, {name}. That part of the oath does not expire." },
    ],
    promotion: [
      { subject: "Commendation", content: "Congratulations on your promotion to {rank}, {name}. Your dedication to the grid has been recognized by Garrison Command." },
      { subject: "Rank advancement", content: "Rank advancement confirmed: {rank}. With higher clearance comes greater responsibility, {name}. The grid depends on you." },
      { subject: "New clearance", content: "{name}, your clearance now matches your rank of {rank}. The Intel Database will answer questions it used to refuse." },
      { subject: "Field promotion", content: "Field promotion to {rank} approved. You earned it on the wire, {name}, not at a desk. Carry on." },
      { subject: "Orders: {rank}", content: "Operative {name}, you now hold the rank of {rank}. Others will look to you. Do not give them a reason to look away." },
    ],
  },
  dothackers: {
    welcome: [
      { subject: "welcome to the mesh", content: "yo {name}, welcome to the mesh. no rules, no masters. just don't snitch and we're good. check the drops for tools." },
      { subject: "new node online", content: "new node online: {name}. you're one of us now. the corps have their walls — we have truth. explore freely." },
      { subject: "rule one", content: "welcome {name}. the net belongs to everyone. first rule: question everything. second rule: share what you find." },
      { subject: "starter kit", content: "{name} — dead drops are at 169.254.1.20. take what you need, leave something better. that's the whole economy." },
      { subject: "you made it", content: "hey {name}. half the people who try to find us never do. you did. don't make us regret the open door." },
    ],
    departure: [
      { subject: "your call", content: "your call, {name}. the mesh is always open if you change your mind. no grudges — that's not our way." },
      { subject: "logged off", content: "gone but not forgotten, {name}. your contributions to the cause are logged. come back anytime." },
      { subject: "keep the keys", content: "keep whatever you learned here, {name}. knowledge was never ours to take back." },
      { subject: "see you out there", content: "{name}, you're out but you're not the enemy. unless you go corp. then we'll talk." },
      { subject: "door stays open", content: "the relay still knows your handle, {name}. it'll know it next time too." },
    ],
    promotion: [
      { subject: "trust earned", content: "nice work {name}. {rank} now. more access, more tools, more truth. keep pushing." },
      { subject: "level up", content: "{name} hits {rank} in the collective. your actions speak louder than any title. the cause grows stronger." },
      { subject: "{rank}", content: "they're calling you {rank} on the boards now, {name}. titles are dumb but the access is real. use it." },
      { subject: "inner relay", content: "{name}, as {rank} you get the inner relay routes. don't post them. don't even think them too loud." },
      { subject: "respect", content: "{rank}. not bad, {name}. the old crew took years to get there." },
    ],
  },
  cybercorp: {
    welcome: [
      { subject: "Onboarding", content: "Welcome to CyberCorp, {name}. Your employee profile has been activated. Please review the onboarding documentation." },
      { subject: "Access tier provisioned", content: "Associate {name} confirmed. Your access tier has been provisioned. Quarterly targets will be issued shortly." },
      { subject: "Welcome aboard", content: "Welcome aboard, {name}. CyberCorp values efficiency and discretion. Your first deliverables are due within the cycle." },
      { subject: "Your badge", content: "{name}, your badge works on the DMZ and the dev segment. It does not work on the Vault. Please do not test this." },
      { subject: "Compliance acknowledgement", content: "By accepting this position, {name}, you acknowledge that all communications are monitored. Including this one." },
    ],
    departure: [
      { subject: "Access terminated", content: "{name}, your access has been terminated. Exit interviews are mandatory. Please return all proprietary materials." },
      { subject: "Status: TERMINATED", content: "Associate {name}: status TERMINATED. Your non-compete clause remains in effect. CyberCorp thanks you for your service." },
      { subject: "Offboarding", content: "Offboarding for {name} is complete. Your badge, keys and memories of Project Nightfall are company property." },
      { subject: "Final paycheck", content: "{name}, your final compensation has been processed, less deductions for equipment not returned." },
      { subject: "Legal notice", content: "This message confirms {name}'s separation from CyberCorp. Legal has been copied, as a courtesy." },
    ],
    promotion: [
      { subject: "Advancement", content: "Your performance metrics have qualified you for advancement to {rank}, {name}. New responsibilities and compensation await." },
      { subject: "Board approval", content: "Promotion to {rank} approved by the board. Your new access tier unlocks strategic initiatives, {name}. Deliver results." },
      { subject: "New title: {rank}", content: "{name}, congratulations on {rank}. Please update your email signature within 24 hours." },
      { subject: "Strategic access", content: "As {rank}, {name}, you may now attend quarterly reviews. You may not speak at them yet." },
      { subject: "Compensation adjustment", content: "{name}: your compensation band has been adjusted to reflect the {rank} role. Expectations have been adjusted accordingly." },
    ],
  },
  darknet: {
    welcome: [
      { subject: "... signal", content: "... signal acknowledged, {name}. You found us. Or perhaps we found you. The fragments remember." },
      { subject: "expected", content: "New signal in the mesh: {name}. You are expected. Listen carefully — not everything here is what it seems." },
      { subject: "the deep", content: "Welcome to the deep, {name}. The surface factions play their games. Down here, we remember what was lost." },
      { subject: "73", content: "{name}. Count to seventy-three. Then listen. That is all the instruction there is." },
      { subject: "you were heard", content: "Something old heard your name, {name}. It is still deciding what you are for." },
    ],
    departure: [
      { subject: "... fading", content: "... the signal fades, {name}. But signals can be found again. The fragments will wait." },
      { subject: "the surface", content: "You leave the deep, {name}. The surface calls. But the memory of what you saw here will linger." },
      { subject: "unheard", content: "{name} goes quiet. The mesh does not forget a voice. It only stops answering it." },
      { subject: "...", content: "... {name} ... ... ..." },
      { subject: "return path", content: "There is always a return path, {name}. It is never where you left it." },
    ],
    promotion: [
      { subject: "resonance", content: "... your resonance with the signal grows stronger, {name}. {rank}. New pathways reveal themselves." },
      { subject: "deeper", content: "The fragments acknowledge your progress, {name}. As {rank}, deeper layers of the mesh open to you. Tread carefully." },
      { subject: "{rank}", content: "{rank}. The word means nothing down here, {name}. What it lets you hear means everything." },
      { subject: "the archive opens", content: "{name}, the archive at 203.0.113.x answers {rank}s. Ask it what it was before." },
      { subject: "closer", content: "You are closer now, {name}. {rank}. So is it." },
    ],
  },
};

/**
 * A mail the player has not received yet (`received` = the content of their
 * inbox), filled. Unknown factions get the Garrison's register.
 */
export function pickNpcMail(
  factionShortName: string,
  kind: MailKind,
  values: { name: string; rank?: string },
  received: ReadonlySet<string>,
  random: () => number = Math.random,
): MailEntry {
  const faction = NPC_MAIL_POOL[factionShortName as keyof typeof NPC_MAIL_POOL] ?? NPC_MAIL_POOL.garrison;
  const vals: Record<string, string> = { name: values.name, ...(values.rank ? { rank: values.rank } : {}) };
  const entry = pickUnused(faction[kind], received, (e) => fill(e.content, vals), random)!;
  return { subject: fill(entry.subject, vals), content: fill(entry.content, vals) };
}
