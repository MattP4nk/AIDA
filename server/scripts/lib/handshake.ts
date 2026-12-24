/**
 * Solve a connection challenge's TCP handshake table from a terminal
 * transcript: rows whose flags are exactly "SYN" and whose window is > 0 are
 * real; reply ACK = SEQ + 1 in ascending port order. Mirrors
 * generateHandshakeChallenge()'s solution construction. null = no table.
 *
 * Moved out of verify-tutorial-altpath.ts (SEED3) so the co-op harness walks
 * the same route the same way.
 */
export function solveHandshake(text: string): string[] | null {
  const rows: Array<{ seq: number; port: number }> = [];
  for (const line of text.split("\n")) {
    // "  <seq>   <port>  <service>  <flags>  <window>"
    const m = /^\s{2,}(\d{3,6})\s+(\d{1,5})\s+(\S+)\s+(\S+)\s+(\d+)\s*$/.exec(line);
    if (!m) continue;
    const [, seq, port, , flags, win] = m;
    if (flags === "SYN" && Number(win) > 0) rows.push({ seq: Number(seq), port: Number(port) });
  }
  if (rows.length === 0) return null;
  rows.sort((a, b) => a.port - b.port);
  return rows.map((r) => String(r.seq + 1));
}
