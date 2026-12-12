// Which projects a member can see in this object: the one computation behind the socket
// attachment, `visibility` messages and the 1.8 snapshot. Apply checks a single project with
// `canSeeProject` on key reads instead (decision 0004 rule 6).
import { canSeeProject, type Role } from "@filigree/domain";

/**
 * The IDs of every project in this object that `userId` (with `role`) can see, sorted.
 * Split-decomposable (decision 0004 rule 2): each project is decided on its own row and the
 * user's own `project_members` rows, never by matching one project's rows against another's.
 */
export function visibleProjectIds(sql: SqlStorage, userId: string, role: Role): string[] {
  const memberOf = new Set(
    sql
      .exec<{ project_id: string }>("SELECT project_id FROM project_members WHERE user_id = ?", userId)
      .toArray()
      .map((r) => r.project_id),
  );
  const self = new Set([userId]);
  const none = new Set<string>();
  return sql
    .exec<{ id: string; visibility: "workspace" | "private" }>("SELECT id, visibility FROM projects ORDER BY id")
    .toArray()
    .filter((p) => canSeeProject({ userId, role }, p, memberOf.has(p.id) ? self : none))
    .map((p) => p.id);
}
