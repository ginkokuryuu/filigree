import type { Role } from "./roles";

export type WorkflowStateCategory =
  | "backlog"
  | "unstarted"
  | "started"
  | "completed"
  | "canceled";

export const DEFAULT_WORKFLOW_STATES: ReadonlyArray<{
  name: string;
  category: WorkflowStateCategory;
}> = [
  { name: "Backlog", category: "backlog" },
  { name: "Todo", category: "unstarted" },
  { name: "In Progress", category: "started" },
  { name: "Done", category: "completed" },
  { name: "Canceled", category: "canceled" },
];

// Entity types are the wire format: one camelCase field per Task 1.5 column.
// Timestamps are epoch milliseconds (INTEGER columns).

export interface Project {
  id: string;
  key: string;
  name: string;
  visibility: "workspace" | "private";
  createdAt: number;
  /** null while the project is active. */
  archivedAt: number | null;
}

export interface ProjectMember {
  projectId: string;
  userId: string;
}

export interface Member {
  userId: string;
  role: Role;
  name: string;
  /** null when the member has no avatar. */
  image: string | null;
  joinedAt: number;
}

export interface WorkflowState {
  id: string;
  projectId: string;
  name: string;
  category: WorkflowStateCategory;
  position: number;
}

/** Issue priority: 0 none, 1 urgent, 2 high, 3 medium, 4 low. */
export const PRIORITIES = [0, 1, 2, 3, 4] as const;
export type Priority = (typeof PRIORITIES)[number];

export interface Issue {
  id: string;
  projectId: string;
  number: number;
  title: string;
  description: string;
  stateId: string;
  /** null when unassigned. */
  assigneeId: string | null;
  creatorId: string;
  createdAt: number;
  updatedAt: number;
  priority: Priority;
}

export type IssuePatch = Partial<Pick<Issue, "title" | "description" | "stateId" | "assigneeId" | "priority">>;

/**
 * The label palette's keys, in the legend's order. A label stores a key, never a hex value, so its
 * chip follows the theme: each key has a `--label-<key>` token (light and dark) in the web app's
 * index.css, with the values in DESIGN.md.
 */
export const LABEL_COLORS = ["grey", "red", "orange", "amber", "olive", "green", "teal", "blue", "brown", "rose"] as const;
export type LabelColor = (typeof LABEL_COLORS)[number];

/** Workspace-wide (decision 0004, L1): one label is shared by every project. */
export interface Label {
  id: string;
  /** 1-50 characters, unique case-insensitively (`labelNameKey`). */
  name: string;
  color: LabelColor;
  /** null while the label is in use. */
  archivedAt: number | null;
}

/** A label on an issue. Identity `${issueId}\u0000${labelId}`. */
export interface IssueLabel {
  issueId: string;
  labelId: string;
  projectId: string;
}

export interface Comment {
  id: string;
  issueId: string;
  projectId: string;
  authorId: string;
  /** The agent's client name when an agent wrote it (Task 3.10); null for a person. */
  via: string | null;
  body: string;
  createdAt: number;
  updatedAt: number;
}

/** The issue fields `activity` records, by domain field name. `labels` is the issue's label set. */
export const ACTIVITY_FIELDS = ["stateId", "assigneeId", "priority", "title", "description", "labels"] as const;
export type ActivityField = (typeof ACTIVITY_FIELDS)[number];

/**
 * One changed issue field. Identity `${issueId}\u0000${createdAt}\u0000${id}` (its primary key).
 * The values are JSON text, as stored:
 * - `actor`: the `Actor` JSON `{ userId, via }`;
 * - `fromValue`, `toValue`: the field's old and new value (`null` for an unassigned assignee). For
 *   `labels`, arrays of label IDs, never names (rule 7): `fromValue` the labels removed, `toValue`
 *   the labels added, `[]` when none. For `description`, both are SQL null: the text is not copied.
 */
export interface Activity {
  id: string;
  issueId: string;
  projectId: string;
  actor: string;
  field: ActivityField;
  fromValue: string | null;
  toValue: string | null;
  createdAt: number;
}
