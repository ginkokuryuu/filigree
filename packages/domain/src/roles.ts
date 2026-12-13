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

/**
 * Editing a comment needs `issue.write` and authorship: only the author edits a comment, whatever
 * their role (an owner cannot rewrite a member's words).
 */
export function canEditComment(m: { userId: string; role: Role }, comment: { authorId: string }): boolean {
  return can(m.role, "issue.write") && comment.authorId === m.userId;
}

/**
 * Removing an attachment: its uploader, or any role that may edit the issue (`issue.write`). The caller
 * must also see the project, which apply checks.
 */
export function canRemoveAttachment(m: { userId: string; role: Role }, attachment: { uploaderId: string }): boolean {
  return attachment.uploaderId === m.userId || can(m.role, "issue.write");
}

export function canSeeProject(
  m: { userId: string; role: Role },
  p: { visibility: "workspace" | "private" },
  projectMemberIds: ReadonlySet<string>,
): boolean {
  if (m.role === "owner" || m.role === "admin") return true;
  return p.visibility === "workspace" || projectMemberIds.has(m.userId);
}
