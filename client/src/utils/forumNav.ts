/**
 * Where a forum command that WORKED leaves the forum dialog: the forum and
 * post it opened (`forum access <f>`, `forum read <f> <p>`), both cleared by
 * the forum list (`forum`, `forum scan`, `forum list`), or null — no move.
 *
 * Its values only: flags are left out (`forum access --proxy general` set the
 * forum to "--proxy", and every later dialog line sent that as the forum),
 * and quotes round an id come off — the "…" the dialog's own lines put there
 * (quoteText), or the '…' a player may type (the server takes either).
 * No forum or post id holds a quote, a space or a leading "-".
 */
export function forumNavigation(cmd: string): { forumId: string; postId: string } | null {
    const parts = cmd
        .trim()
        .split(/\s+/)
        .filter((w) => !w.startsWith("-"))
        .map((w) => w.replace(/^"(.*)"$|^'(.*)'$/, "$1$2"));
    if (parts[0]?.toLowerCase() !== "forum") return null;
    const sub = parts[1]?.toLowerCase();
    if (sub === "access" && parts[2]) return { forumId: parts[2], postId: "" };
    if (sub === "read" && parts[2] && parts[3]) return { forumId: parts[2], postId: parts[3] };
    if (!sub || sub === "scan" || sub === "list") return { forumId: "", postId: "" };
    return null;
}
