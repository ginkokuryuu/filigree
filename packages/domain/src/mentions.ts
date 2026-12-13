/**
 * A mention in a comment is the token `@[Name](userId)`, which Task 2.6's composer inserts: the name as
 * shown when it was written, then the member's id. The name holds no `]` or line break; the id no `)`
 * or whitespace.
 */
const MENTION = String.raw`@\[([^\]\n]*)\]\(([^)\s]+)\)`;

/** A new global matcher for mention tokens (group 1 the name, group 2 the user id). */
export function mentionPattern(): RegExp {
  return new RegExp(MENTION, "g");
}

/** The token that mentions `userId`, shown as `name` (minus the characters a token's name may not hold). */
export function mentionToken(name: string, userId: string): string {
  return `@[${name.replace(/\]/g, "").replace(/\s*\n\s*/g, " ")}](${userId})`;
}

/** The user ids mentioned in `body`, each once, in the order of their first mention. */
export function mentionedUserIds(body: string): string[] {
  return [...new Set(Array.from(body.matchAll(mentionPattern()), (m) => m[2]!))];
}
