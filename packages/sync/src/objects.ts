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
};
