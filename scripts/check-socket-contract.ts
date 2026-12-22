/**
 * Socket event-name contract check (A3).
 *
 * Static analysis, not a test. All four directions must match, plus the typed
 * map in shared/types/socketEvents.ts must agree with the code both ways, and
 * every one of them FAILS the check:
 *   - every event the client listens for is emitted on a server socket
 *   - every event the server emits on a socket has a client listener
 *   - every event the client sends has a server handler
 *   - every server socket handler has a client sender
 * A mismatch is a dead listener, a message into the void, or a server entry
 * point no client uses — all silent at runtime, which is why they accumulated.
 *
 * The last two directions were "not fatal" notes until 2026-12-22. Triaging
 * the last two notes (`command:error`, `server:connect_error`) found the
 * client did not use the socket command path at all; commands moved onto it.
 *
 * THE CRITICAL DISTINCTION: the server has ~98 `.emit(` calls but most are
 * EventEmitter service events (`this.emit("hack:detected", …)`) consumed
 * in-process, NOT socket emissions. Diffing all of them against the client's
 * listeners would report ~66 false positives and the check would be ignored.
 * Only emissions on a socket/io object count.
 *
 * Run: npx tsx scripts/check-socket-contract.ts
 */
import { readdirSync, readFileSync, statSync } from "fs";
import { join, relative } from "path";
import { stripComments as parserStrip } from "../server/scripts/lib/strip-comments";

const ROOT = join(__dirname, "..");
const SERVER_SRC = join(ROOT, "server", "src");
const CLIENT_SRC = join(ROOT, "client", "src");

function walk(dir: string, exts: string[]): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist" || entry.startsWith(".")) continue;
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) out.push(...walk(p, exts));
    else if (exts.some((e) => entry.endsWith(e))) out.push(p);
  }
  return out;
}

interface Ref { event: string; where: string }

/**
 * An event name: lower-case segments joined by colons, ANY number of them, or
 * a bare word that the typed map declares (`notification`, `authenticated`).
 *
 * It allowed exactly ONE colon until 2026-12-22, so every three-part name —
 * `server:state:changed`, `mission:objective:updated`, `game:event:public` —
 * was invisible in every direction, and `server:state:changed` had been
 * emitted with no client listener the whole time. Typing the sockets found it.
 */
const NAME = String.raw`[a-z_]+(?::[a-zA-Z_-]+)*`;

const Q = "[\"'`]";

/**
 * Socket emissions only.
 *
 * Matches a `.emit("x:y", …)` whose receiver is a socket/io expression —
 * `io.to(room).emit`, `socket.emit`, `this.io.emit`, `client.emit`. Deliberately
 * excludes a bare `this.emit(` (EventEmitter) and `emitter.emit(`.
 */
// `[^;]`, not `[^\n;]`: a chain split over lines — `io.to(room)` /
// `.timeout(ms)` / `.emit("notification", …)` — was invisible, so once the
// one single-line `notification` emit moved channels the check reported the
// event as never emitted while two real emitters remained.
const SOCKET_EMIT = new RegExp(String.raw`(?:\bio\b|\bsocket\b|\bclient\b|\bthis\.io\b)[^;]{0,200}?\.emit\(\s*` + Q + `(${NAME})` + Q, "g");
/** EventEmitter emissions — collected only so the report can explain exclusions. */
const SERVICE_EMIT = new RegExp(String.raw`\bthis\.emit\(\s*` + Q + `(${NAME})` + Q, "g");
/**
 * Listener registrations — `.on(` AND `.once(`.
 *
 * `.once(` was missing, and it is not a rare form here: the whole terminal tab
 * bar is wired with it (`terminalTabs.ts` registers `terminal:created`,
 * `terminal:closed`, `terminal:switched` and `terminal:list` that way, the
 * last being its boot path). The check reported all four as server events
 * nobody listens to — live code, called dead, for as long as this file has
 * existed. Anything request/response-shaped is a `once` by nature, so this was
 * guaranteed to misreport exactly the events that behave most like calls.
 */
const ON_HANDLER = new RegExp(String.raw`\.(?:on|once)\(\s*` + Q + `(${NAME})` + Q, "g");
/**
 * Server handlers registered on a SOCKET. `ON_HANDLER` also matches in-process
 * EventEmitter listeners (`eventBus.on("hack:detected")`), which no client
 * sends and must not be reported as unsent.
 */
const SOCKET_ON = new RegExp(String.raw`\bsocket\.(?:on|once)\(\s*` + Q + `(${NAME})` + Q, "g");

// NOTE: the character class allows HYPHENS. It originally did not, which made the
// check silently blind to 12 real events — forum:new-post, story:key-fragment,
// server:subnet-scan and others. `server:subnet-scan` was emitted on the live
// subnet-sweep path with no client listener at all, and the check reported a
// clean bill of health because it never saw the name.

/**
 * Strip comments before matching.
 *
 * Without this the checker matches event names quoted in PROSE. It reported
 * `authentication:complete` as a live server emit when the only remaining
 * mention was the sentence explaining why the emit had been deleted — so
 * documenting a removal re-created the finding. CLAUDE.md lists this exact
 * trap ("strip comments before matching source in a harness"); the sibling
 * harness `verify-phase7-a3-socket-contract.ts` already did it and this did
 * not.
 */
// Parser-based (server/scripts/lib/strip-comments.ts). The regex this used
// is not string-aware: a "/*" inside a string swallows code to the next "*/".
// .svelte files used to keep the regex because the helper parsed everything
// as TypeScript; it now handles .svelte itself (parses the <script> blocks,
// strips HTML comments in the markup), so there is one stripper.
const stripComments = (src: string, file = ""): string => parserStrip(src, file || "x.ts");

/**
 * The typed map's keys (shared/types/socketEvents.ts). Top-level members of
 * the interface are at two-space indent; payload fields are deeper.
 */
const MAP_FILE = join(ROOT, "shared", "types", "socketEvents.ts");
function mapKeys(iface: string): Set<string> {
  const src = stripComments(readFileSync(MAP_FILE, "utf8"), MAP_FILE);
  const open = src.indexOf(`export interface ${iface} {`);
  if (open < 0) throw new Error(`${iface} not found in ${relative(ROOT, MAP_FILE)}`);
  let depth = 0;
  let end = -1;
  for (let i = src.indexOf("{", open); i < src.length; i++) {
    if (src[i] === "{") depth++;
    else if (src[i] === "}" && --depth === 0) { end = i; break; }
  }
  const body = src.slice(open, end);
  const keys = new Set([...body.matchAll(/^ {2}"?([a-z_]+(?::[a-zA-Z_-]+)*)"?\??:\s*\(/gm)].map((m) => m[1]!));
  if (keys.size === 0) throw new Error(`read 0 keys from ${iface} — the parse is broken, not the map`);
  return keys;
}
const serverToClient = mapKeys("ServerToClientEvents");
const clientToServer = mapKeys("ClientToServerEvents");
/** A bare word only counts as an event if the map declares it — otherwise
 *  `.on("click")` and the reserved `connect`/`disconnect` would. */
const DECLARED = new Set([...serverToClient, ...clientToServer]);

function collect(files: string[], re: RegExp): Ref[] {
  const out: Ref[] = [];
  for (const f of files) {
    const src = stripComments(readFileSync(f, "utf8"), f);
    for (const m of src.matchAll(new RegExp(re.source, re.flags))) {
      if (!m[1]!.includes(":") && !DECLARED.has(m[1]!)) continue;
      out.push({ event: m[1]!, where: relative(ROOT, f) });
    }
  }
  return out;
}

const serverFiles = walk(SERVER_SRC, [".ts"]);
const clientFiles = walk(CLIENT_SRC, [".ts", ".svelte"]);

const serverSocketEmits = collect(serverFiles, SOCKET_EMIT);
const serverServiceEmits = collect(serverFiles, SERVICE_EMIT);
const serverOn = collect(serverFiles, ON_HANDLER);
const serverSocketOn = collect(serverFiles, SOCKET_ON);
const clientOn = collect(clientFiles, ON_HANDLER);
const clientEmits = collect(clientFiles, new RegExp(String.raw`\.emit\(\s*` + Q + `(${NAME})` + Q, "g"));

// Guard against a silently-broken regex turning every check into a vacuous pass.
if (serverSocketEmits.length === 0) {
  throw new Error("matched 0 server socket emissions — the extraction is broken, not the code");
}
if (serverSocketOn.length === 0) {
  throw new Error("matched 0 server socket handlers — the extraction is broken, not the code");
}
if (clientOn.length === 0) {
  throw new Error("matched 0 client listeners — the extraction is broken, not the code");
}

const set = (refs: Ref[]) => new Set(refs.map((r) => r.event));
const serverSocketEmitted = set(serverSocketEmits);
const serviceOnly = new Set([...set(serverServiceEmits)].filter((e) => !serverSocketEmitted.has(e)));
const clientListens = set(clientOn);
const serverListens = set(serverOn);
const clientSends = set(clientEmits);

/** Events the server sends over a socket that the client never handles. */
const unheard = [...serverSocketEmitted].filter((e) => !clientListens.has(e)).sort();

/**
 * Client listeners with no server SOCKET emission.
 *
 * Split into two very different cases, because conflating them is misleading and
 * nearly caused working code to be deleted:
 *
 *  - `needsBridge` — the server DOES raise the event, on the EventEmitter bus,
 *    and nothing forwards it to the socket. Both halves exist; only the bridge in
 *    index.ts is missing (see how `hack:detected` is wired there). Cheap to fix.
 *  - `orphanListeners` — the server never raises it under this name at all.
 *    Usually name drift against an event it DOES emit differently.
 */
const allOrphans = [...clientListens].filter((e) => !serverSocketEmitted.has(e));
const needsBridge = allOrphans.filter((e) => serviceOnly.has(e)).sort();
const orphanListeners = allOrphans.filter((e) => !serviceOnly.has(e)).sort();

/** Client → server messages the server never subscribes to: goes nowhere. */
const orphanClientSends = [...clientSends].filter((e) => !serverListens.has(e)).sort();

/** Server socket handlers no client sends to: an entry point nothing uses. */
const unsent = [...set(serverSocketOn)].filter((e) => !clientSends.has(e)).sort();

const where = (refs: Ref[], event: string) =>
  [...new Set(refs.filter((r) => r.event === event).map((r) => r.where))].slice(0, 2).join(", ");

console.log("\n===== SOCKET CONTRACT =====");
console.log(
  `server: ${serverSocketEmitted.size} socket events, ${serviceOnly.size} EventEmitter-only (excluded)`,
);
console.log(`client: ${clientListens.size} listeners, ${clientSends.size} sends\n`);

let failed = 0;

if (needsBridge.length) {
  failed += needsBridge.length;
  console.log(
    `FAIL  ${needsBridge.length} client listener(s) whose server event exists but is NEVER BRIDGED to the socket:`,
  );
  for (const e of needsBridge) {
    console.log(`        ${e.padEnd(34)} raised in ${where(serverServiceEmits, e)}`);
  }
  console.log("        -> forward these in index.ts, as hack:detected already is");
}

if (orphanListeners.length) {
  failed += orphanListeners.length;
  console.log(
    `${needsBridge.length ? "\n" : ""}FAIL  ${orphanListeners.length} client listener(s) the server never emits under this name:`,
  );
  for (const e of orphanListeners) console.log(`        ${e.padEnd(34)} ${where(clientOn, e)}`);
}

if (!needsBridge.length && !orphanListeners.length) {
  console.log("PASS  every client listener has a server emission");
}

if (orphanClientSends.length) {
  failed += orphanClientSends.length;
  console.log(`\nFAIL  ${orphanClientSends.length} client send(s) the server never handles:`);
  for (const e of orphanClientSends) console.log(`        ${e.padEnd(34)} ${where(clientEmits, e)}`);
} else {
  console.log("PASS  every client send has a server handler");
}

if (unsent.length) {
  failed += unsent.length;
  console.log(`\nFAIL  ${unsent.length} server socket handler(s) no client sends to:`);
  for (const e of unsent) console.log(`        ${e.padEnd(34)} ${where(serverSocketOn, e)}`);
} else {
  console.log("PASS  every server socket handler has a client sender");
}

if (unheard.length) {
  failed += unheard.length;
  console.log(`\nFAIL  ${unheard.length} server socket event(s) with no client listener:`);
  for (const e of unheard) console.log(`        ${e.padEnd(34)} ${where(serverSocketEmits, e)}`);
} else {
  console.log("PASS  every server socket event has a client listener");
}

// ── The typed map and the code describe the same events ──────────────────
//
// The generics make an emit or listener with an UNDECLARED name a compile
// error on a typed socket; this catches the rest — a declared event that lost
// an end (types cannot see a missing listener), and a name used through
// something untyped.
const serverHandles = set(serverSocketOn);
const undeclared = [
  ...[...serverSocketEmitted].filter((e) => !serverToClient.has(e)).map((e) => `${e} (server emits)`),
  ...[...clientListens].filter((e) => !serverToClient.has(e)).map((e) => `${e} (client listens)`),
  ...[...clientSends].filter((e) => !clientToServer.has(e)).map((e) => `${e} (client sends)`),
  ...[...serverHandles].filter((e) => !clientToServer.has(e)).map((e) => `${e} (server handles)`),
].sort();
const declaredDead = [
  ...[...serverToClient].filter((e) => !serverSocketEmitted.has(e)).map((e) => `${e} (never emitted)`),
  ...[...serverToClient].filter((e) => !clientListens.has(e)).map((e) => `${e} (never listened for)`),
  ...[...clientToServer].filter((e) => !clientSends.has(e)).map((e) => `${e} (never sent)`),
  ...[...clientToServer].filter((e) => !serverHandles.has(e)).map((e) => `${e} (never handled)`),
].sort();

if (undeclared.length) {
  failed += undeclared.length;
  console.log(`\nFAIL  ${undeclared.length} event(s) in code that the typed map does not declare:`);
  for (const e of undeclared) console.log(`        ${e}`);
} else {
  console.log("PASS  every event in code is declared in the typed map");
}
if (declaredDead.length) {
  failed += declaredDead.length;
  console.log(`\nFAIL  ${declaredDead.length} declared event(s) missing an end in code:`);
  for (const e of declaredDead) console.log(`        ${e}`);
} else {
  console.log(`PASS  all ${serverToClient.size + clientToServer.size} declared events have both ends`);
}

console.log(`\n${failed === 0 ? "contract OK" : `${failed} contract violation(s)`}`);
console.log("===========================");
if (failed) process.exitCode = 1;
