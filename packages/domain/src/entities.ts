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
  { name: "Review", category: "started" },
  { name: "Feedback", category: "started" },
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
  /**
   * The Durable Object hosting this project's rows (Task 4.3, decision 0004): null while hosted by the
   * workspace object, or `projectObjectName(workspaceId, projectId)` when hosted by a dedicated `ProjectObject`.
   */
  host?: string | null;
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
  /**
   * The board's manual order within a column (Task 2.5): a midpoint between the neighbours of a drop.
   * null until the issue is first placed by hand; null sorts after placed issues, by `number`, as the
   * implicit key `NULL_ORDER_BASE + number` (order.ts, the one contract; `MANUAL_ORDER_SQL` in SQL). A card
   * dropped between two unplaced issues stores an explicit key in that band, between their implicit ones.
   */
  sortOrder: number | null;
  /**
   * When the issue went to the Trash (Task 3.8); null while it is live. Deletes are soft: the row, its key and
   * its children stay until the purge (Task 4.2, after 30 days), and `issue.restore` sets it back to null.
   */
  deletedAt: number | null;
  /** Who moved it to the Trash; null while it is live. */
  deletedBy: string | null;
  /** When it was archived; null while it is not. An archived issue leaves list and board views and client search. */
  archivedAt: number | null;
}

/** `sortOrder` is a placement, not an edit: it writes no activity and leaves `updatedAt` alone. */
export type IssuePatch = Partial<Pick<Issue, "title" | "description" | "stateId" | "assigneeId" | "priority">> & { sortOrder?: number };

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

/**
 * A saved search (Task 3.7): a name and the query string exactly as its owner wrote it, listed under Views in the
 * sidebar. Workspace-wide but private to its owner unless `shared`, when every member sees it; only the owner edits
 * or deletes it (a hard delete: "Deletes are soft" is about issues).
 */
export interface SavedSearch {
  id: string;
  ownerId: string;
  /** 1-100 characters after trimming (`savedSearchName`). */
  name: string;
  /** At most `QUERY_MAX_LENGTH` characters (`savedSearchQuery`), kept as typed; it may not parse (it is shown with its error). */
  query: string;
  shared: boolean;
  createdAt: number;
}

/** The issue fields `activity` records, by domain field name. `labels` is the issue's label set. */
export const ACTIVITY_FIELDS = ["stateId", "assigneeId", "priority", "title", "description", "labels", "deletedAt", "archivedAt"] as const;
export type ActivityField = (typeof ACTIVITY_FIELDS)[number];

/**
 * One changed issue field. Identity `${issueId}\u0000${createdAt}\u0000${id}` (its primary key).
 * The values are JSON text, as stored:
 * - `actor`: the `Actor` JSON `{ userId, via }`;
 * - `fromValue`, `toValue`: the field's old and new value (`null` for an unassigned assignee). For
 *   `labels`, arrays of label IDs, never names (rule 7): `fromValue` the labels removed, `toValue`
 *   the labels added, `[]` when none. For `description`, both are SQL null: the text is not copied. For
 *   `deletedAt` and `archivedAt` (Task 3.8), the old and new time or `null`: a time in `toValue` is a delete
 *   (an archive), `null` a restore (an unarchive).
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

/**
 * A file on an issue (Task 2.3, decision 0006). The bytes live in R2, reached only through the Worker's
 * `FILES` binding, under `<workspaceId>/att/<id>` (`attachmentKey`), so a project split never copies an
 * object; the row lives in the project's host. Removal is soft: `removedAt` is set and clients hide the
 * row, and the object is deleted after the commit.
 */
export interface Attachment {
  id: string;
  issueId: string;
  projectId: string;
  /** The file's name as uploaded (`attachmentName`). */
  name: string;
  /** The type sniffed from the file's first bytes, one of `ATTACHMENT_TYPES`. */
  contentType: AttachmentType;
  /** Bytes. */
  size: number;
  uploaderId: string;
  createdAt: number;
  /** null while the attachment is shown. */
  removedAt: number | null;
}

/** The largest attachment or avatar, in bytes: 10 MiB, 10,485,760 (decision 0006). */
export const ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024;
/**
 * The types an attachment may be, as sniffed from its first bytes (never the declared type). Never SVG,
 * HTML or anything else that a browser would run when served from our origin.
 */
export const ATTACHMENT_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp", "video/mp4", "video/webm", "application/pdf"] as const;
export type AttachmentType = (typeof ATTACHMENT_TYPES)[number];
/** The types an uploaded avatar may be: the raster images every browser shows in an `<img>`. */
export const AVATAR_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const satisfies readonly AttachmentType[];
export type AvatarType = (typeof AVATAR_TYPES)[number];
