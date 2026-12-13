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
  /**
   * The project's swatch, a `LABEL_COLORS` key. null on a project created before Task 2.2: it shows
   * `projectColorOf`'s hash pick instead.
   */
  color: LabelColor | null;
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

/** The keys a project takes by default and in the pickers: every key but grey, which reads as "no colour". */
export const PROJECT_COLORS: readonly LabelColor[] = LABEL_COLORS.filter((k) => k !== "grey");

/** A project's swatch: its stored colour, else a stable hash of its id (the same on every device). */
export function projectColorOf(p: { id: string; color?: LabelColor | null | undefined }): LabelColor {
  if (p.color != null) return p.color;
  let h = 0;
  for (let i = 0; i < p.id.length; i++) h = (h * 31 + p.id.charCodeAt(i)) >>> 0;
  return PROJECT_COLORS[h % PROJECT_COLORS.length]!;
}

/**
 * The colour a new project gets when none is chosen: the first `PROJECT_COLORS` key that no active
 * project shows (`projectColorOf`), so two projects share a swatch only once every key is taken;
 * then the new project's own hash pick.
 */
export function defaultProjectColor(
  projectId: string,
  activeProjects: Iterable<{ id: string; color?: LabelColor | null | undefined }>,
): LabelColor {
  const used = new Set<LabelColor>();
  for (const p of activeProjects) used.add(projectColorOf(p));
  return PROJECT_COLORS.find((k) => !used.has(k)) ?? projectColorOf({ id: projectId });
}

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
