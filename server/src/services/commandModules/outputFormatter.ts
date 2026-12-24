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
  const width = terminalWidth && terminalWidth > 40 ? terminalWidth : TERM_WIDTH;

  if (Array.isArray(output)) {
    return output.flatMap((line) => {
      // Skip box-drawing lines — they're already sized correctly
      if (HAS_BOX_CHARS.test(line)) return [line];
      // Word-wrap plain text
      if (line.length > width) return wordWrap(line, width);
      return [line];
    });
  }

  // String output
  const lines = output.split("\n");
  const formatted = lines.flatMap((line) => {
    if (HAS_BOX_CHARS.test(line)) return [line];
    if (line.length > width) return wordWrap(line, width);
    return [line];
  });
  return formatted.join("\n");
}
