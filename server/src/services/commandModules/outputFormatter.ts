/**
 * outputFormatter.ts — Post-processing utility that reformats command output
 * to fit the client's terminal width.
 *
 * Applied after command execution, before sending to client.
 * Strategy:
 *   - Lines with box-drawing characters are left untouched (already sized by context.terminalWidth)
 *   - Plain text lines longer than the target width are word-wrapped
 *   - Preserves intentional line breaks and empty lines
 */

import { TERM_WIDTH, wordWrap } from "./asciiBox";

// Detect any box-drawing characters (double or single line)
const HAS_BOX_CHARS = /[╔╗╚╝╠╣║═┌┐└┘├┤│─┬┴┼]/;

/**
 * Format command output to fit within the target terminal width.
 * Box-drawing lines pass through unchanged. Plain text is word-wrapped.
 */
export function formatCommandOutput(
  output: string | string[],
  terminalWidth?: number,
): string | string[] {
  const width = widthFor(terminalWidth);
  if (Array.isArray(output)) return output.flatMap((line) => wrapLine(line, width));
  return output.split("\n").flatMap((line) => wrapLine(line, width)).join("\n");
}

function widthFor(terminalWidth?: number): number {
  return terminalWidth && terminalWidth > 40 ? terminalWidth : TERM_WIDTH;
}

/** One line as formatCommandOutput emits it: box lines untouched, long plain text word-wrapped. */
function wrapLine(line: string, width: number): string[] {
  if (HAS_BOX_CHARS.test(line)) return [line];
  if (line.length > width) return wordWrap(line, width);
  return [line];
}

/**
 * Line indices into `before` (the output as the command returned it, split
 * on newlines) → the indices of the same lines after formatCommandOutput.
 * A wrapped line becomes several, and each keeps the mark. Keeps a result's
 * `stderrLines` pointing at the right rows once long lines are wrapped.
 */
export function remapLineIndices(before: string[], indices: number[], terminalWidth?: number): number[] {
  const width = widthFor(terminalWidth);
  const starts: number[] = [];
  const counts: number[] = [];
  let at = 0;
  for (const line of before) {
    starts.push(at);
    const n = wrapLine(line, width).length;
    counts.push(n);
    at += n;
  }
  return indices.flatMap((i) => {
    const start = starts[i];
    if (start === undefined) return [];
    return Array.from({ length: counts[i]! }, (_, k) => start + k);
  });
}
