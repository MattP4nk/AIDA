/**
 * GEN3 (2026-12-23) — what a `decode_content` objective decodes.
 *
 * The objective's templates bound `encoding` to the literal "{encoding}" (no
 * code substituted it) and the hook credited any decode of any text, so the
 * objective neither worked nor meant anything. Provisioning now plants one of
 * these transmissions and binds the objective to its method and plaintext.
 */
import crypto from "crypto";

/** The hash a decode objective binds: of the plaintext, trimmed. */
export function decodedTextHash(text: string): string {
  return crypto.createHash("sha256").update(text.trim()).digest("hex");
}

/**
 * GEN3: an intercepted transmission for a decode objective, encoded with a
 * method the `decode` command takes without a key, and decoding to exactly
 * the plaintext whose hash the objective binds.
 */
export function encodedTransmission(): { content: string; encoding: string; plaintextHash: string } {
  const words = ["KILO", "VECTOR", "LANTERN", "HARBOR", "CIPHER", "MERIDIAN", "ONYX", "RELAY"];
  const pick = () => words[Math.floor(Math.random() * words.length)]!;
  const plaintext = `ACCESS-${pick()}-${pick()}-${Math.floor(1000 + Math.random() * 9000)}`;
  const encoders: Record<string, (t: string) => string> = {
    base64: (t) => Buffer.from(t, "utf8").toString("base64"),
    hex: (t) => Buffer.from(t, "utf8").toString("hex").toUpperCase(),
    rot13: (t) => t.replace(/[A-Za-z]/g, (c) => {
      const base = c <= "Z" ? 65 : 97;
      return String.fromCharCode(((c.charCodeAt(0) - base + 13) % 26) + base);
    }),
    reverse: (t) => t.split("").reverse().join(""),
  };
  const names = Object.keys(encoders);
  const encoding = names[Math.floor(Math.random() * names.length)]!;
  const payload = encoders[encoding]!(plaintext);
  return {
    encoding,
    plaintextHash: decodedTextHash(plaintext),
    content: [
      "INTERCEPTED TRANSMISSION — origin unresolved",
      `capture: ${new Date().toISOString().slice(0, 16).replace("T", " ")} UTC`,
      `encoding: ${encoding}`,
      "",
      `payload: ${payload}`,
      "",
      "-- decode the payload to recover the access phrase --",
    ].join("\n"),
  };
}
