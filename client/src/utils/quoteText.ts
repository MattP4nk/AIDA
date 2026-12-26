/**
 * One argument for a raw-text command line (msg, mail, forum …), as the
 * server's line splitter reads it back exactly (server
 * services/shell/lineSyntax.ts `quotedSpan`): wrapped in double quotes, with
 * `\` and `"` escaped. A quoted word is never a flag there, so text that
 * starts or ends with `-e` stays text — ChatDialog sent it bare, and a chat
 * message ending in `-e` went encrypted without it (seventh review
 * 2026-12-26).
 */
export function quoteText(text: string): string {
  return `"${text.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}
