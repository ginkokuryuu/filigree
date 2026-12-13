// Who made a change or wrote a comment, as the issue page names them (layout spec §5): the member's
// name, and for a coding agent working with that person's permissions, the agent after it.
import type { Member } from "@filigree/domain";
import type { Actor } from "@filigree/sync";

/** "Ana Ruiz", or "Ana Ruiz (via Claude Code)" when an agent acted for her. */
export function formatActor(actor: Actor, members: ReadonlyMap<string, Member>): string {
  const name = members.get(actor.userId)?.name ?? "A former member";
  return actor.via === null ? name : `${name} (via ${actor.via})`;
}

/** An activity row's `actor` (the JSON `{ userId, via }`), or null when it is not one. */
export function parseActor(json: string): Actor | null {
  try {
    const v = JSON.parse(json) as { userId?: unknown; via?: unknown };
    if (typeof v.userId !== "string" || (v.via !== null && typeof v.via !== "string")) return null;
    return { userId: v.userId, via: v.via };
  } catch {
    return null;
  }
}
