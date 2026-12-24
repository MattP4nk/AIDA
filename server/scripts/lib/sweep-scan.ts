/**
 * Read a sweep's anomaly scan the way a player does (Phase 9, strict A): the
 * inode table's rows, then the journal residue's fragments. Shared by
 * verify-phase9-hidden-files and verify-tutorial-altpath.
 */

/** Every ordering of `items` (≤ 4 pieces → ≤ 24). */
export function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items];
  return items.flatMap((x, i) => permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((p) => [x, ...p]));
}

export interface Parsed { missing: number[]; visible: Map<number, string>; fragments: Array<{ inode: number; text: string }> }
/** Read a scan the way a player does: the table's rows, then the residue. */
export function parseScan(displayText: string[]): Parsed {
  const missing: number[] = [];
  const visible = new Map<number, string>();
  const fragments: Array<{ inode: number; text: string }> = [];
  let inResidue = false;
  for (const line of displayText) {
    if (line.includes("JOURNAL RESIDUE")) { inResidue = true; continue; }
    if (inResidue) {
      for (const m of line.matchAll(/#(\d+) "([^"]*)"/g)) fragments.push({ inode: Number(m[1]), text: m[2]! });
      continue;
    }
    const row = /^ (\d+)\s+\S+\s+\S+\s+(.+)$/.exec(line);
    if (!row) continue;
    if (row[2] === "[MISSING]") missing.push(Number(row[1]));
    else visible.set(Number(row[1]), row[2]!.replace(/\/$/, ""));
  }
  return { missing, visible, fragments };
}

