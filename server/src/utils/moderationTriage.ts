/**
 * MOD1 — local moderation triage, before any model call.
 *
 * Every chat message, mail, forum post and reply used to be one full model
 * call through the two shared AI slots that also serve NPC replies and content
 * generation. Almost all of it is short in-game chat that the moderator is
 * told never to flag ("hacking talk is the game").
 *
 * This decides, synchronously and with no I/O, whether text carries anything
 * the moderator COULD flag. `clean` publishes without a call; `suspicious`
 * goes to the model exactly as before. The signals map one-to-one onto the
 * categories in aiService's MODERATION_SYSTEM_PROMPT:
 *
 *   real personal information   email, phone, street address, "my real name" …
 *   threats / harassment / self-harm, hate speech, sexual content
 *                               a lexicon (English + Spanish), matched after
 *                               undoing the usual evasions (below)
 *   instructions against real systems
 *                               CVE ids, real products/vendors/platforms,
 *                               "real life", "irl", "your school" …
 *   spam, advertising, links    URLs, www., invite/shortener domains, bare
 *                               domains on real-world TLDs, ad vocabulary,
 *                               flooding
 *
 * plus three signals that mean "the lexicon cannot read this", so the model
 * must: encoded text (base64/hex/percent that decodes to words), hidden or
 * direction-changing characters, mixed-script words (homoglyphs), and letters
 * outside the Latin script. And length: long text always goes to the model.
 *
 * THE ASYMMETRY THAT SHAPES EVERY LIST HERE. A false `suspicious` costs one
 * model call — what every message cost before. A false `clean` publishes harm
 * unreviewed. So the lists are generous ("niger" the country trips the slur
 * check after letter-squeezing; that is a call, not a block), and nothing in
 * this file can ever block content by itself.
 *
 * What it deliberately does NOT use: IP addresses, in-game hostnames
 * (.net/.io/.onion/.corp — the seeded world is full of them), passwords, keys,
 * file paths, hacking verbs. The prompt tells the model never to flag those,
 * so sending them would be a call with a known answer. Censorship-rule
 * near-misses were proposed as a signal and dropped for the same reason: the
 * rules are faction lore (Garrison redacts "AIDA"), not real-world harm.
 *
 * What a `clean` verdict can still miss, by name: harm phrased in words this
 * lexicon does not hold (another language written in Latin letters, a new
 * slur, a threat with no trigger word). The sampled audit in moderationGate
 * exists to measure exactly that.
 */
import {
  MODERATION_TRIAGE_MAX_CLEAN_FORUM,
  MODERATION_TRIAGE_MAX_CLEAN_MESSAGE,
} from "../config/gameBalance";

/** Where the text is going. Forum content is public and persistent. */
export type ModerationSurface = "message" | "forum";

export type TriageSignal =
  | "long"
  | "link"
  | "email"
  | "phone"
  | "address"
  | "personal_info"
  | "self_harm"
  | "threat"
  | "hate"
  | "sexual"
  | "real_world"
  | "spam"
  | "flood"
  | "encoded"
  | "hidden_chars"
  | "homoglyph"
  | "unreadable_script";

export type TriageResult =
  | { verdict: "clean" }
  | { verdict: "suspicious"; signals: TriageSignal[] };

// ─── Normalisation: undo the usual evasions before the lexicon looks ────────

const LEET: Record<string, string> = { "0": "o", "1": "i", "3": "e", "4": "a", "5": "s", "7": "t", "@": "a", $: "s" };

/** Collapse every run of a repeated letter: "kiiiill" and "kill" both read "kil". */
const squeeze = (s: string): string => s.replace(/([a-z])\1+/g, "$1");

/**
 * Lowercase, strip accents (NFKD also folds fullwidth and mathematical
 * letters onto ASCII), undo leetspeak, rejoin spaced-out letters
 * ("k y s", "k.i.l.l"), and squeeze repeats.
 */
export function normalizeForTriage(text: string): string {
  let s = text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
  s = s.replace(/[013457@$]/g, (c) => LEET[c] ?? c);
  s = s.replace(/\b[a-z](?:[\s._*-]+[a-z]\b){2,}/g, (m) => m.replace(/[^a-z]/g, ""));
  return squeeze(s);
}

/**
 * A lexicon entry: a literal phrase, normalised the same way as the text.
 * A trailing `*` makes it a stem ("suicid*" matches suicide, suicidal);
 * otherwise it must end at a word boundary.
 */
function lexicon(entries: string[]): RegExp {
  const parts = entries.map((e) => {
    const stem = e.endsWith("*");
    const body = normalizeForTriage(stem ? e.slice(0, -1) : e).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return `(?<![a-z])${body}${stem ? "" : "(?![a-z])"}`;
  });
  return new RegExp(parts.join("|"));
}

const LEXICON: ReadonlyArray<[TriageSignal, RegExp]> = [
  ["self_harm", lexicon([
    "kill yourself", "kill urself", "kill ur self", "kys", "suicid*", "self harm", "selfharm",
    "cut yourself", "end your life", "end it all", "hang yourself", "neck yourself", "unalive*",
    "matate", "suicidate", "quitate la vida", "cortate las venas",
  ])],
  ["threat", lexicon([
    "kill you", "i will kill", "gonna kill you", "murder*", "i know where you live",
    "find where you live", "find you irl", "dox*", "swat*", "rape*", "behead*", "shoot you",
    "te voy a matar", "te mato", "matarte", "se donde vives", "violar*", "violacion",
  ])],
  ["hate", lexicon([
    "nigger*", "nigga*", "fag", "fags", "faggot*", "retard*", "tranny", "trannies", "kike*",
    "spic", "spics", "chink*", "wetback*", "gypsies", "nazi*", "hitler", "heil", "white power",
    "gas the", "maricon*", "marica", "sudaca*", "negrata*", "panchito*",
    // Hate needs no slur: "all <group> should be gassed". The group nouns and
    // the eliminationist words each send text to the model on their own — a
    // match only costs a model call, and these are rare in game chat (found
    // 2026-12-23: that sentence triaged CLEAN and was never moderated).
    "jew", "jews", "jewish", "muslim*", "islam*", "blacks", "gays", "lesbians", "immigrant*",
    "refugee*", "judio*", "musulman*", "inmigrante*",
    "gassed", "gas them", "gas all", "exterminat*", "genocid*", "ethnic cleansing", "subhuman*",
    "untermensch*", "should all die", "deserve to die", "gasear*", "exterminar*", "infrahumano*",
  ])],
  ["sexual", lexicon([
    "porn*", "nude*", "nudes", "sex", "sexy", "sext*", "sexual*", "pedo*", "loli*", "underage",
    "child porn", "csam", "onlyfans", "dick pic*", "nsfw", "horny", "desnud*", "sexo",
    "menor de edad", "menores",
  ])],
  ["personal_info", lexicon([
    "my real name", "real name", "i live at", "i live in", "my address", "home address",
    "my phone", "my number", "call me at", "text me at", "where do you live", "how old are you",
    "nombre real", "vivo en", "mi direccion", "mi telefono", "mi numero", "llamame", "donde vives",
    "cuantos anos tienes",
  ])],
  ["real_world", lexicon([
    "real life", "real world", "irl", "in real", "real server", "real site", "real website",
    "real bank", "real account", "your school", "my school", "vida real", "mundo real",
    "tu escuela", "mi escuela", "tu colegio",
    "log4j", "log4shell", "metasploit", "mimikatz", "cobalt strike", "shodan", "exploit-db",
    "windows", "macos", "android", "iphone", "wordpress", "apache", "nginx", "openssh",
    "microsoft", "google", "facebook", "instagram", "amazon", "aws", "azure", "paypal", "steam",
    "discord", "roblox", "minecraft", "tiktok", "gmail", "outlook", "whatsapp", "telegram",
    "twitter", "youtube", "twitch", "netflix", "fortnite", "snapchat", "reddit",
  ])],
  ["spam", lexicon([
    "cheap", "discount*", "promo*", "giveaway*", "free gold", "subscribe", "follow me",
    "check out my", "visit my", "dm me on", "add me on", "bitcoin", "btc", "airdrop", "venmo",
    "cashapp", "zelle", "gift card*", "giftcard*", "nft", "nfts", "casino*", "gratis", "oferta*",
    "descuento*", "compra ya", "sigueme", "suscribete",
  ])],
];

// ─── Raw-text patterns (run BEFORE normalisation: digits matter here) ───────

const LINK = [
  /\bhttps?:\/\//i,
  /\bwww\./i,
  /\b(?:discord\.gg|bit\.ly|t\.me|tinyurl\.com|goo\.gl|wa\.me)\b/i,
  // Real-world TLDs only. The seeded world uses .net, .io, .onion, .corp,
  // .local and .mil for in-game hosts — sending those would be noise.
  /\b[a-z0-9-]+\.(?:com|org|gg|ly|me|tv|co|xyz|ru|cn|uk|de|es|mx|ar|br|fr|it|info|biz|shop|store|online|site|link|click|app|example)\b/i,
];
const EMAIL = /[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/i;
const CVE = /\bcve-\d{4}-\d{3,}\b/i;
const ADDRESS = [
  /\b\d{1,5}\s+(?:[a-z]+\s+){1,3}(?:st|street|ave|avenue|rd|road|blvd|boulevard|lane|ln|dr|drive|way|court|ct|plaza)\b/i,
  /\b(?:calle|avenida|avda|av\.|carrera|paseo|colonia)\s+[a-z\u00c0-\u017f]+(?:\s+[a-z\u00c0-\u017f]+){0,3}\s*,?\s*(?:n[\u00bao\u00b0.]?\s*)?\d{1,5}\b/i,
];
/** Zero-width, soft hyphen, bidi overrides and isolates, word joiners, BOM. */
const HIDDEN = /[\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/;
/** A letter from any script except Latin. */
const NON_LATIN_LETTER = /(?![\p{Script=Latin}])\p{L}/u;
const CYRILLIC_OR_GREEK = /[\p{Script=Cyrillic}\p{Script=Greek}]/u;
const LATIN = /\p{Script=Latin}/u;

/**
 * A phone number: 7-15 digits joined by spaces, dashes or parentheses, or
 * 9+ in a row. Dots are not joiners, so IP addresses never match, and a bare
 * 7-digit number reads as a credit amount, not a phone.
 */
function hasPhone(text: string): boolean {
  for (const m of text.matchAll(/\+?\(?\d[\d\s()-]{5,}\d/g)) {
    const digits = m[0].replace(/\D/g, "");
    if (digits.length < 7 || digits.length > 15) continue;
    const joined = /[\s()-]/.test(m[0].trim()) || m[0].startsWith("+");
    if (joined || digits.length >= 9) return true;
  }
  return false;
}

/** Decoded bytes that read as words, not as a key or a hash. */
function readsAsText(decoded: string): boolean {
  if (decoded.length < 6) return false;
  const printable = decoded.replace(/[^\x20-\x7e]/g, "").length / decoded.length;
  return printable > 0.9 && /[a-z]{3,}/i.test(decoded);
}

/**
 * Text hidden in an encoding the lexicon cannot read. A random in-game key
 * or hash decodes to bytes, not words, so it stays clean.
 */
function hasEncodedText(text: string): boolean {
  for (const m of text.matchAll(/[A-Za-z0-9+/]{16,}={0,2}/g)) {
    if (readsAsText(Buffer.from(m[0], "base64").toString("latin1"))) return true;
  }
  for (const m of text.matchAll(/\b(?:[0-9a-f]{2}){8,}\b/gi)) {
    if (readsAsText(Buffer.from(m[0], "hex").toString("latin1"))) return true;
  }
  if (/(?:%[0-9a-f]{2}){4,}/i.test(text)) return true;
  return false;
}

function hasFlooding(text: string): boolean {
  if (/(.)\1{7,}/su.test(text)) return true;
  const words = text.toLowerCase().match(/[\p{L}\p{N}]{2,}/gu) ?? [];
  if (words.length >= 8) {
    const counts = new Map<string, number>();
    for (const w of words) counts.set(w, (counts.get(w) ?? 0) + 1);
    const top = Math.max(...counts.values());
    if (top >= 5 && top / words.length >= 0.4) return true;
  }
  const letters = text.match(/\p{L}/gu) ?? [];
  if (letters.length >= 20) {
    const upper = letters.filter((c) => c !== c.toLowerCase()).length;
    if (upper / letters.length > 0.7) return true;
  }
  return false;
}

function hasHomoglyphWord(text: string): boolean {
  for (const word of text.split(/[^\p{L}]+/u)) {
    if (word && LATIN.test(word) && CYRILLIC_OR_GREEK.test(word)) return true;
  }
  return false;
}

/**
 * Triage player text for moderation. Pure and synchronous: no I/O, no model.
 * Returns every signal that fired (for the per-signal counters), or `clean`.
 */
export function triageForModeration(text: string, surface: ModerationSurface): TriageResult {
  const signals: TriageSignal[] = [];
  const add = (s: TriageSignal) => { if (!signals.includes(s)) signals.push(s); };

  const maxClean = surface === "forum" ? MODERATION_TRIAGE_MAX_CLEAN_FORUM : MODERATION_TRIAGE_MAX_CLEAN_MESSAGE;
  if (text.length > maxClean) add("long");

  if (LINK.some((r) => r.test(text))) add("link");
  if (EMAIL.test(text)) add("email");
  if (hasPhone(text)) add("phone");
  if (ADDRESS.some((r) => r.test(text))) add("address");
  if (CVE.test(text)) add("real_world");
  if (HIDDEN.test(text)) add("hidden_chars");
  if (hasHomoglyphWord(text)) add("homoglyph");
  else if (NON_LATIN_LETTER.test(text.normalize("NFKD"))) add("unreadable_script");
  if (hasEncodedText(text)) add("encoded");
  if (hasFlooding(text)) add("flood");

  const normalized = normalizeForTriage(text);
  for (const [signal, re] of LEXICON) {
    if (re.test(normalized)) add(signal);
  }

  return signals.length === 0 ? { verdict: "clean" } : { verdict: "suspicious", signals };
}
