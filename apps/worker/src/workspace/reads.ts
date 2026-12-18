// The MCP read RPCs' queries (Task 3.10): one issue by key with its comments and activity, paged; the projects,
// labels, members and workflow states an agent's user can see; and the name lookups the write tools resolve before
// they build a transaction. Every function takes the caller's role, read by the object at call time (a grant
// outlives a removed member, so `WorkspaceObject` re-checks membership on every call), and reads by key or by an
// explicit `project_id` list (decision 0004 rule 2). An issue in a project the user cannot see reads as not found,
// never forbidden: that would tell an agent that a private project exists.
import {
  canSeeProject,
  formatIssueKey,
  labelNameKey,
  type Activity,
  type Attachment,
  type Comment,
  type Issue,
  type LabelColor,
  type Role,
  type WorkflowStateCategory,
} from "@filigree/domain";
import { ENTITY_COLUMNS, rowToEntity, type ColumnRow } from "./rows";
import { visibleProjectIds } from "./visibility";

/** Comments and activity entries per page of `issueByKey` (Global Constraints: server lists are paged). */
export const ISSUE_PAGE_SIZE = 50;
/** Rows per page of the list reads. */
export const LIST_PAGE_SIZE = 100;
/** Longest list cursor (a project key, a label name, a user id, or a state's sort key) the object accepts. */
export const LIST_CURSOR_MAX = 400;

export type ReadRefusal = { error: "not_found" | "invalid"; message: string };

/** Where a page of comments or activity continues: after the entry at `(createdAt, id)`, newest first. */
export type EntryCursor = { createdAt: number; id: string };

export type StateRef = { id: string; name: string; category: WorkflowStateCategory; position: number };
export type UserRef = { id: string; name: string };
export type LabelRef = { id: string; name: string; color: LabelColor; archived: boolean };

export type IssueView = {
  id: string;
  key: string;
  projectId: string;
  projectKey: string;
  number: number;
  title: string;
  description: string;
  state: StateRef | null;
  priority: number;
  assignee: UserRef | null;
  reporter: UserRef | null;
  labels: LabelRef[];
  createdAt: number;
  updatedAt: number;
  archivedAt: number | null;
  deletedAt: number | null;
};

export type CommentView = { id: string; author: UserRef; via: string | null; body: string; createdAt: number; updatedAt: number };
/** One activity entry. `from` and `to` as stored (JSON text), with state, member and label ids named where known. */
export type ActivityView = {
  id: string;
  actor: UserRef & { via: string | null };
  field: string;
  from: string | null;
  to: string | null;
  createdAt: number;
};

export type IssueDetail = {
  issue: IssueView;
  comments: { items: CommentView[]; next: EntryCursor | null };
  activity: { items: ActivityView[]; next: EntryCursor | null };
};

export type IssueByKeyOptions = { deleted?: boolean; comments?: EntryCursor | null; activity?: EntryCursor | null };

/**
 * Task 4.1 (`GET /api/w/:id/issues/:key/history`): one issue in domain shape, with its label IDs, live attachments,
 * and a newest-first page (50 each) of its comments and activity. Used both to load older comments & activity for an
 * active issue and to open an archived or old (>180d) issue that is not held in the local store.
 */
export type IssueHistoryPage = {
  issue: Issue;
  key: string;
  labelIds: string[];
  attachments: Attachment[];
  comments: { items: Comment[]; next: EntryCursor | null };
  activity: { items: Activity[]; next: EntryCursor | null };
};

export type IssueHistoryOptions = {
  comments?: EntryCursor | null;
  activity?: EntryCursor | null;
};

/** `KEY-n`: a project key (any case) and a positive issue number. */
const ISSUE_KEY = /^([A-Za-z][A-Za-z0-9]{1,9})-([1-9][0-9]{0,8})$/;

type IssueRow = {
  id: string;
  project_id: string;
  number: number;
  title: string;
  description: string;
  state_id: string;
  assignee_id: string | null;
  creator_id: string;
  created_at: number;
  updated_at: number;
  priority: number;
  archived_at: number | null;
  deleted_at: number | null;
};

/** Whether `userId` (with `role`) sees `projectId`, by key: null when the project does not exist. */
function sees(sql: SqlStorage, userId: string, role: Role, projectId: string): boolean | null {
  const p = sql.exec<{ visibility: "workspace" | "private" }>("SELECT visibility FROM projects WHERE id = ?", projectId).toArray()[0];
  if (p === undefined) return null;
  const member =
    p.visibility === "private" && sql.exec("SELECT 1 AS x FROM project_members WHERE project_id = ? AND user_id = ?", projectId, userId).toArray().length > 0;
  return canSeeProject({ userId, role }, p, new Set(member ? [userId] : []));
}

/** A visible project by key (any case), or null. */
function projectByKey(sql: SqlStorage, userId: string, role: Role, key: string): { id: string; key: string; name: string; archivedAt: number | null } | null {
  const p = sql
    .exec<{ id: string; key: string; name: string; archived_at: number | null }>("SELECT id, key, name, archived_at FROM projects WHERE key = ?", key.toUpperCase())
    .toArray()[0];
  if (p === undefined || sees(sql, userId, role, p.id) !== true) return null;
  return { id: p.id, key: p.key, name: p.name, archivedAt: p.archived_at };
}

const notFound = (message: string): ReadRefusal => ({ error: "not_found", message });

/** The issue `key` names, when `userId` sees its project (and it is not deleted, unless `deleted`). */
function issueRow(sql: SqlStorage, userId: string, role: Role, key: string, deleted: boolean): { row: IssueRow; projectKey: string } | ReadRefusal {
  const m = ISSUE_KEY.exec(key.trim());
  if (m === null) return { error: "invalid", message: `"${key}" is not an issue key (KEY-123)` };
  const project = projectByKey(sql, userId, role, m[1]!);
  const missing = notFound(`issue ${key.trim().toUpperCase()} not found`);
  if (project === null) return missing;
  const row = sql
    .exec<IssueRow>(
      `SELECT id, project_id, number, title, description, state_id, assignee_id, creator_id, created_at, updated_at, priority,
              archived_at, deleted_at FROM issues WHERE project_id = ? AND number = ?`,
      project.id,
      Number(m[2]),
    )
    .toArray()[0];
  if (row === undefined || (row.deleted_at !== null && !deleted)) return missing;
  return { row, projectKey: project.key };
}

const memberNames = (sql: SqlStorage, ids: Iterable<string>): Map<string, string> => {
  const list = [...new Set(ids)];
  if (list.length === 0) return new Map();
  return new Map(
    sql
      .exec<{ user_id: string; name: string }>("SELECT user_id, name FROM members WHERE user_id IN (SELECT value FROM json_each(?))", JSON.stringify(list))
      .toArray()
      .map((r) => [r.user_id, r.name]),
  );
};

const userRef = (names: Map<string, string>, id: string): UserRef => ({ id, name: names.get(id) ?? "(former member)" });

const toLabel = (r: { id: string; name: string; color: LabelColor; archived_at: number | null }): LabelRef => ({
  id: r.id,
  name: r.name,
  color: r.color,
  archived: r.archived_at !== null,
});

function statesOf(sql: SqlStorage, projectId: string): StateRef[] {
  return sql
    .exec<StateRef>("SELECT id, name, category, position FROM workflow_states WHERE project_id = ? ORDER BY position, id", projectId)
    .toArray()
    .map((s) => ({ id: s.id, name: s.name, category: s.category, position: s.position }));
}

/**
 * One issue by key, with its labels and a page of its comments and of its activity, newest first (`comments` and
 * `activity` continue a page). Deleted issues read as not found unless `deleted` (`restore_issue`).
 */
export function issueByKey(sql: SqlStorage, userId: string, role: Role, key: string, opts: IssueByKeyOptions = {}): IssueDetail | ReadRefusal {
  const found = issueRow(sql, userId, role, key, opts.deleted === true);
  if ("error" in found) return found;
  const { row, projectKey } = found;
  const labels = sql
    .exec<{ id: string; name: string; color: LabelColor; archived_at: number | null }>(
      "SELECT l.id, l.name, l.color, l.archived_at FROM issue_labels il JOIN labels l ON l.id = il.label_id WHERE il.issue_id = ? ORDER BY l.name",
      row.id,
    )
    .toArray()
    .map(toLabel);
  const comments = page(
    sql.exec<{ id: string; author_id: string; via: string | null; body: string; created_at: number; updated_at: number }>(
      `SELECT id, author_id, via, body, created_at, updated_at FROM comments
       WHERE issue_id = ? AND (created_at < ? OR (created_at = ? AND id < ?)) ORDER BY created_at DESC, id DESC LIMIT ?`,
      row.id,
      ...after(opts.comments),
      ISSUE_PAGE_SIZE + 1,
    ).toArray(),
  );
  const activity = page(
    sql.exec<{ id: string; actor: string; field: string; from_value: string | null; to_value: string | null; created_at: number }>(
      `SELECT id, actor, field, from_value, to_value, created_at FROM activity
       WHERE issue_id = ? AND (created_at < ? OR (created_at = ? AND id < ?)) ORDER BY created_at DESC, id DESC LIMIT ?`,
      row.id,
      ...after(opts.activity),
      ISSUE_PAGE_SIZE + 1,
    ).toArray(),
  );
  const actors = activity.items.map((a) => actorOf(a.actor));
  const names = memberNames(sql, [
    ...(row.assignee_id === null ? [] : [row.assignee_id]),
    row.creator_id,
    ...comments.items.map((c) => c.author_id),
    ...actors.map((a) => a.userId),
  ]);
  const states = statesOf(sql, row.project_id);
  return {
    issue: {
      id: row.id,
      key: formatIssueKey(projectKey, row.number),
      projectId: row.project_id,
      projectKey,
      number: row.number,
      title: row.title,
      description: row.description,
      state: states.find((s) => s.id === row.state_id) ?? null,
      priority: row.priority,
      assignee: row.assignee_id === null ? null : userRef(names, row.assignee_id),
      reporter: userRef(names, row.creator_id),
      labels,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      archivedAt: row.archived_at,
      deletedAt: row.deleted_at,
    },
    comments: {
      items: comments.items.map((c) => ({
        id: c.id,
        author: userRef(names, c.author_id),
        via: c.via,
        body: c.body,
        createdAt: c.created_at,
        updatedAt: c.updated_at,
      })),
      next: comments.next,
    },
    activity: {
      items: activity.items.map((a, i) => ({
        id: a.id,
        actor: { ...userRef(names, actors[i]!.userId), via: actors[i]!.via },
        field: a.field,
        from: a.from_value,
        to: a.to_value,
        createdAt: a.created_at,
      })),
      next: activity.next,
    },
  };
}

const HISTORY_ISSUE_COLS = Object.values(ENTITY_COLUMNS.issue).join(", ");
const HISTORY_COMMENT_COLS = Object.values(ENTITY_COLUMNS.comment).join(", ");
const HISTORY_ACTIVITY_COLS = Object.values(ENTITY_COLUMNS.activity).join(", ");
const HISTORY_ATTACHMENT_COLS = Object.values(ENTITY_COLUMNS.attachment).join(", ");

/**
 * One issue's domain row, label IDs, live attachments, and one page (50 each, newest first) of its comments and
 * activity (`GET /api/w/:id/issues/:key/history`, Task 4.1). Includes archived, old, and deleted issues in projects
 * `userId` can see; invisible projects answer `not_found`.
 */
export function issueHistory(sql: SqlStorage, userId: string, role: Role, key: string, opts: IssueHistoryOptions = {}): IssueHistoryPage | ReadRefusal {
  const m = ISSUE_KEY.exec(key.trim());
  if (m === null) return { error: "invalid", message: `"${key}" is not an issue key (KEY-123)` };
  const project = projectByKey(sql, userId, role, m[1]!);
  const missing = notFound(`issue ${key.trim().toUpperCase()} not found`);
  if (project === null) return missing;
  const rawIssue = sql
    .exec<ColumnRow>(`SELECT ${HISTORY_ISSUE_COLS} FROM issues WHERE project_id = ? AND number = ?`, project.id, Number(m[2]))
    .toArray()[0];
  if (rawIssue === undefined) return missing;
  const issue = rowToEntity("issue", rawIssue);
  const labelIds = sql
    .exec<{ label_id: string }>("SELECT label_id FROM issue_labels WHERE issue_id = ? ORDER BY label_id", issue.id)
    .toArray()
    .map((r) => r.label_id);
  const attachments = sql
    .exec<ColumnRow>(`SELECT ${HISTORY_ATTACHMENT_COLS} FROM attachments WHERE issue_id = ? AND removed_at IS NULL ORDER BY created_at, id`, issue.id)
    .toArray()
    .map((r) => rowToEntity("attachment", r));
  const comments = page(
    sql
      .exec<ColumnRow & { id: string; created_at: number }>(
        `SELECT ${HISTORY_COMMENT_COLS} FROM comments
         WHERE issue_id = ? AND (created_at < ? OR (created_at = ? AND id < ?)) ORDER BY created_at DESC, id DESC LIMIT ?`,
        issue.id,
        ...after(opts.comments),
        ISSUE_PAGE_SIZE + 1,
      )
      .toArray(),
  );
  const activity = page(
    sql
      .exec<ColumnRow & { id: string; created_at: number }>(
        `SELECT ${HISTORY_ACTIVITY_COLS} FROM activity
         WHERE issue_id = ? AND (created_at < ? OR (created_at = ? AND id < ?)) ORDER BY created_at DESC, id DESC LIMIT ?`,
        issue.id,
        ...after(opts.activity),
        ISSUE_PAGE_SIZE + 1,
      )
      .toArray(),
  );
  return {
    issue,
    key: formatIssueKey(project.key, issue.number),
    labelIds,
    attachments,
    comments: { items: comments.items.map((r) => rowToEntity("comment", r)), next: comments.next },
    activity: { items: activity.items.map((r) => rowToEntity("activity", r)), next: activity.next },
  };
}

/** The bindings of `(created_at, id) < cursor`: from the newest entry when there is no cursor. */
const after = (c: EntryCursor | null | undefined): [number, number, string] =>
  c == null ? [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, ""] : [c.createdAt, c.createdAt, c.id];

/** The first `ISSUE_PAGE_SIZE` of rows read one past it, and where the next page starts. */
function page<T extends { id: string; created_at: number }>(rows: T[]): { items: T[]; next: EntryCursor | null } {
  const items = rows.slice(0, ISSUE_PAGE_SIZE);
  const last = items[items.length - 1];
  return { items, next: rows.length > ISSUE_PAGE_SIZE && last !== undefined ? { createdAt: last.created_at, id: last.id } : null };
}

function actorOf(json: string): { userId: string; via: string | null } {
  try {
    const a = JSON.parse(json) as { userId?: unknown; via?: unknown };
    return { userId: typeof a.userId === "string" ? a.userId : "", via: typeof a.via === "string" ? a.via : null };
  } catch {
    return { userId: "", via: null };
  }
}

// ---- lists ----

export type ListPage<T> = { items: T[]; next: string | null };
export type ProjectView = { id: string; key: string; name: string; visibility: "workspace" | "private"; archived: boolean };
export type MemberView = { id: string; name: string; role: Role };
export type StateView = StateRef & { projectKey: string };

/** One page of `items`, sorted by `sortKey`, after the item whose key is `cursor`. */
function pageBy<T>(items: T[], sortKey: (t: T) => string, cursor: string | null): ListPage<T> {
  const sorted = items.map((item) => ({ item, key: sortKey(item) })).sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  const rest = cursor === null ? sorted : sorted.filter((s) => s.key > cursor);
  const taken = rest.slice(0, LIST_PAGE_SIZE);
  return { items: taken.map((s) => s.item), next: rest.length > LIST_PAGE_SIZE ? taken[taken.length - 1]!.key : null };
}

/** The projects `userId` sees, archived ones included (flagged), by key. */
export function listProjectsFor(sql: SqlStorage, userId: string, role: Role, cursor: string | null): ListPage<ProjectView> {
  const projects = sql
    .exec<{ id: string; key: string; name: string; visibility: "workspace" | "private"; archived_at: number | null }>(
      "SELECT id, key, name, visibility, archived_at FROM projects ORDER BY id",
    )
    .toArray();
  const visible = new Set(visibleProjectIds(sql, userId, role, projects));
  return pageBy(
    projects.filter((p) => visible.has(p.id)).map((p) => ({ id: p.id, key: p.key, name: p.name, visibility: p.visibility, archived: p.archived_at !== null })),
    (p) => p.key,
    cursor,
  );
}

/** Every label (labels are workspace-wide), archived ones included (flagged), by name. */
export function listLabelsFor(sql: SqlStorage, cursor: string | null): ListPage<LabelRef> {
  const rows = sql
    .exec<{ id: string; name: string; color: LabelColor; archived_at: number | null }>(
      "SELECT id, name, color, archived_at FROM labels WHERE name > ? ORDER BY name LIMIT ?",
      cursor ?? "",
      LIST_PAGE_SIZE + 1,
    )
    .toArray();
  const items = rows.slice(0, LIST_PAGE_SIZE).map(toLabel);
  return { items, next: rows.length > LIST_PAGE_SIZE ? items[items.length - 1]!.name : null };
}

/** Every member of the workspace, by user id. */
export function listMembersFor(sql: SqlStorage, cursor: string | null): ListPage<MemberView> {
  const rows = sql
    .exec<{ user_id: string; name: string; role: Role }>("SELECT user_id, name, role FROM members WHERE user_id > ? ORDER BY user_id LIMIT ?", cursor ?? "", LIST_PAGE_SIZE + 1)
    .toArray();
  const items = rows.slice(0, LIST_PAGE_SIZE).map((r) => ({ id: r.user_id, name: r.name, role: r.role }));
  return { items, next: rows.length > LIST_PAGE_SIZE ? items[items.length - 1]!.id : null };
}

/** The workflow states of one visible project (`projectKey`) or of every project `userId` sees, by project key and position. */
export function listStatesFor(sql: SqlStorage, userId: string, role: Role, projectKey: string | null, cursor: string | null): ListPage<StateView> | ReadRefusal {
  let projects: { id: string; key: string }[];
  if (projectKey !== null) {
    const p = projectByKey(sql, userId, role, projectKey);
    if (p === null) return notFound(`project ${projectKey.toUpperCase()} not found`);
    projects = [p];
  } else {
    const all = sql.exec<{ id: string; key: string; visibility: "workspace" | "private" }>("SELECT id, key, visibility FROM projects ORDER BY id").toArray();
    const visible = new Set(visibleProjectIds(sql, userId, role, all));
    projects = all.filter((p) => visible.has(p.id));
  }
  const keyOf = new Map(projects.map((p) => [p.id, p.key]));
  const states = sql
    .exec<{ id: string; project_id: string; name: string; category: WorkflowStateCategory; position: number }>(
      "SELECT id, project_id, name, category, position FROM workflow_states WHERE project_id IN (SELECT value FROM json_each(?))",
      JSON.stringify(projects.map((p) => p.id)),
    )
    .toArray();
  // Positions are reals between 0 and a few thousand: fixed-width text keeps the key order the position order.
  return pageBy(
    states.map((s) => ({ id: s.id, name: s.name, category: s.category, position: s.position, projectKey: keyOf.get(s.project_id)! })),
    (s) => `${s.projectKey}\u0000${(s.position + 1e9).toFixed(6).padStart(24, "0")}\u0000${s.id}`,
    cursor,
  );
}

// ---- name lookups for the write tools ----

/**
 * What a write tool resolves before it builds a transaction: the issue by key (`deleted`: a deleted one too, for
 * `restore_issue`), a visible project by key, the workflow states of that project (else of the issue's; `states`),
 * labels by name or id (`labels`), one label (`label`), and members (`assignees`: each `me`, a user id, or a name).
 */
export type Lookup = {
  issueKey?: string;
  deleted?: boolean;
  projectKey?: string;
  states?: boolean;
  labels?: string[];
  label?: string;
  assignees?: string[];
};

export type IssueRef = {
  id: string;
  key: string;
  projectId: string;
  projectKey: string;
  /** Its current state (null only if the row names a state that no longer exists). */
  state: StateRef | null;
  assigneeId: string | null;
  labelIds: string[];
  archivedAt: number | null;
  deletedAt: number | null;
};

export type Resolved = {
  issue?: IssueRef;
  project?: { id: string; key: string; name: string; archivedAt: number | null };
  states?: StateRef[];
  labels?: LabelRef[];
  label?: LabelRef;
  /** User ids, in the order of `assignees`. */
  assigneeIds?: string[];
};

/** Most label names or assignees one lookup resolves (a tool call sends at most `BULK_SELECTION_MAX` issues). */
export const LOOKUP_NAMES_MAX = 50;

export function lookup(sql: SqlStorage, userId: string, role: Role, q: Lookup): Resolved | ReadRefusal {
  const out: Resolved = {};
  if (q.issueKey !== undefined) {
    const found = issueRow(sql, userId, role, q.issueKey, q.deleted === true);
    if ("error" in found) return found;
    const { row, projectKey } = found;
    const state = sql
      .exec<StateRef>("SELECT id, name, category, position FROM workflow_states WHERE id = ?", row.state_id)
      .toArray()
      .map((s) => ({ id: s.id, name: s.name, category: s.category, position: s.position }))[0];
    out.issue = {
      id: row.id,
      key: formatIssueKey(projectKey, row.number),
      projectId: row.project_id,
      projectKey,
      state: state ?? null,
      assigneeId: row.assignee_id,
      labelIds: sql
        .exec<{ label_id: string }>("SELECT label_id FROM issue_labels WHERE issue_id = ?", row.id)
        .toArray()
        .map((r) => r.label_id),
      archivedAt: row.archived_at,
      deletedAt: row.deleted_at,
    };
  }
  if (q.projectKey !== undefined) {
    const p = projectByKey(sql, userId, role, q.projectKey);
    if (p === null) return notFound(`project ${q.projectKey.toUpperCase()} not found`);
    out.project = p;
  }
  if (q.states === true) {
    const projectId = out.project?.id ?? out.issue?.projectId;
    if (projectId !== undefined) out.states = statesOf(sql, projectId);
  }
  if (q.labels !== undefined || q.label !== undefined) {
    const all = sql.exec<{ id: string; name: string; color: LabelColor; archived_at: number | null }>("SELECT id, name, color, archived_at FROM labels").toArray();
    const byName = new Map(all.map((l) => [labelNameKey(l.name), l]));
    const byId = new Map(all.map((l) => [l.id, l]));
    const find = (name: string) => byId.get(name) ?? byName.get(labelNameKey(name));
    if (q.labels !== undefined) {
      if (q.labels.length > LOOKUP_NAMES_MAX) return { error: "invalid", message: `at most ${LOOKUP_NAMES_MAX} labels` };
      const labels: LabelRef[] = [];
      for (const name of q.labels) {
        const l = find(name);
        if (l === undefined) return notFound(`label "${name}" not found (list_labels lists them; create_label makes one)`);
        labels.push(toLabel(l));
      }
      out.labels = labels;
    }
    if (q.label !== undefined) {
      const l = find(q.label);
      if (l === undefined) return notFound(`label "${q.label}" not found (list_labels lists them)`);
      out.label = toLabel(l);
    }
  }
  if (q.assignees !== undefined) {
    if (q.assignees.length > LOOKUP_NAMES_MAX) return { error: "invalid", message: `at most ${LOOKUP_NAMES_MAX} assignees` };
    let members: { user_id: string; name: string }[] | undefined;
    const ids: string[] = [];
    for (const raw of q.assignees) {
      const who = raw.trim();
      if (who.toLowerCase() === "me") {
        ids.push(userId);
        continue;
      }
      members ??= sql.exec<{ user_id: string; name: string }>("SELECT user_id, name FROM members").toArray();
      const byId = members.find((m) => m.user_id === who);
      if (byId !== undefined) {
        ids.push(byId.user_id);
        continue;
      }
      const key = who.normalize("NFC").toLowerCase();
      const named = members.filter((m) => m.name.normalize("NFC").toLowerCase() === key);
      if (named.length === 0) return notFound(`no member named "${who}" (list_members lists them)`);
      if (named.length > 1) {
        return { error: "invalid", message: `${named.length} members are named "${who}": pass a user id (${named.map((m) => m.user_id).join(", ")})` };
      }
      ids.push(named[0]!.user_id);
    }
    out.assigneeIds = ids;
  }
  return out;
}
