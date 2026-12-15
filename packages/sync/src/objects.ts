import type { Op } from "./protocol";

/** The sync object a change, cursor or socket belongs to. */
export type ObjectName = string;

export function workspaceObjectName(workspaceId: string): ObjectName {
  return workspaceId;
}

/** Phase 4 splits projects into their own objects. */
export function projectObjectName(workspaceId: string, projectId: string): ObjectName {
  return `${workspaceId}:${projectId}`;
}

/**
 * The scope of each op kind (decision 0004 rule 5). Every new kind must be scoped here:
 * `issue.*` except `issue.move`, `comment.*`, `attachment.*` are project scope;
 * `member.*`, `project.*`, `label.*`, `savedSearch.*`, `notification.markRead` and
 * `issue.move` are workspace scope.
 */
export const OP_SCOPE: Record<Op["kind"], "project" | "workspace"> = {
  "issue.create": "project",
  "issue.update": "project",
  "issue.addLabel": "project",
  "issue.removeLabel": "project",
  "comment.create": "project",
  "comment.update": "project",
  "label.create": "workspace",
  "label.update": "workspace",
  "member.setRole": "workspace",
  "member.remove": "workspace",
  "project.create": "workspace",
  "project.update": "workspace",
  "project.setMembers": "workspace",
  "notification.markRead": "workspace",
  "attachment.add": "project",
  "attachment.remove": "project",
  "issue.delete": "project",
  "issue.restore": "project",
  "issue.archive": "project",
  "project.archive": "workspace",
  "label.archive": "workspace",
  "savedSearch.create": "workspace",
  "savedSearch.update": "workspace",
  "savedSearch.delete": "workspace",
  "issue.move": "workspace",
};

/** What an op does, for the MCP scopes (Task 3.10): `read` needs only the read scope, `write` the write scope, `destructive` the delete scope. */
export type OpTag = "read" | "write" | "destructive";

/**
 * Every op kind's tag (Task 3.10), next to `OP_SCOPE` so that a new kind fails typecheck until it is tagged. An MCP
 * tool's required scope and its annotations derive from the tags of the ops it may send (apps/worker/src/mcp/scope.ts).
 * `destructive` is what the `delete` scope covers: the soft delete and its restore, archiving and unarchiving (the
 * Trash ops of Task 3.8), and the removals. No op is `read`: the read tools send none.
 */
export const OP_TAGS: Record<Op["kind"], OpTag> = {
  "issue.create": "write",
  "issue.update": "write",
  "issue.addLabel": "write",
  "issue.removeLabel": "write",
  "comment.create": "write",
  "comment.update": "write",
  "label.create": "write",
  "label.update": "write",
  "member.setRole": "write",
  "member.remove": "destructive",
  "project.create": "write",
  "project.update": "write",
  "project.setMembers": "write",
  "notification.markRead": "write",
  "attachment.add": "write",
  "attachment.remove": "destructive",
  "issue.delete": "destructive",
  "issue.restore": "destructive",
  "issue.archive": "destructive",
  "project.archive": "destructive",
  "label.archive": "destructive",
  "savedSearch.create": "write",
  "savedSearch.update": "write",
  "savedSearch.delete": "destructive",
  "issue.move": "write",
};
