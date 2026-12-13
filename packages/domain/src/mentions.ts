/**
 * A mention in a comment is the token `@[Name](userId)`, which Task 2.6's composer inserts: the name as
 * shown when it was written, then the member's id. The name holds no `]` or line break; the id no `)`
 * or whitespace.
 */
const MENTION = /@\[[^\]\n]*\]\(([^)\s]+)\)/g;

/** The user ids mentioned in `body`, each once, in the order of their first mention. */
export function mentionedUserIds(body: string): string[] {
  return [...new Set(Array.from(body.matchAll(MENTION), (m) => m[1]!))];
}
