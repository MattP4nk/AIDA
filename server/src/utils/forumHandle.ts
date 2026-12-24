/**
 * SEED2 (2026-12-23): a forum's short name — the first label of its url
 * ("junction" for junction.pub, "tech" for tech.forum.net). What players type
 * and what every hint shows, instead of a 25-character id. Resolved back to
 * the forum by ForumAccessService.resolveForumRef.
 */
export function forumHandle(forum: { url: string }): string {
  return forum.url.split(".")[0]!.toLowerCase();
}
