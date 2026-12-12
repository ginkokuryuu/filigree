export type Role = "owner" | "admin" | "member" | "viewer";

export type Action =
  | "issue.write"
  | "issue.delete"
  | "project.manage"
  | "member.manage"
  | "workspace.manage";

const ALLOWED: Record<Role, ReadonlySet<Action>> = {
  viewer: new Set(),
  member: new Set<Action>(["issue.write", "issue.delete"]),
  admin: new Set<Action>(["issue.write", "issue.delete", "project.manage", "member.manage"]),
  owner: new Set<Action>([
    "issue.write",
    "issue.delete",
    "project.manage",
    "member.manage",
    "workspace.manage",
  ]),
};

export function can(role: Role, action: Action): boolean {
  return ALLOWED[role].has(action);
}

export function canSeeProject(
  m: { userId: string; role: Role },
  p: { visibility: "workspace" | "private" },
  projectMemberIds: ReadonlySet<string>,
): boolean {
  if (m.role === "owner" || m.role === "admin") return true;
  return p.visibility === "workspace" || projectMemberIds.has(m.userId);
}
