// The server's write path: replay check, permission and scope checks, apply, issue keys, activity, sync log.
// Everything runs synchronously inside one `transactionSync`; any reject throws and rolls it back.
import {
  can,
  canEditComment,
  canSeeProject,
  formatIssueKey,
  labelNameKey,
  type Action,
  type Activity,
  type ActivityField,
  type Comment,
  type Issue,
  type IssueLabel,
  type IssuePatch,
  type Label,
  type Role,
} from "@filigree/domain";
import {
  OP_SCOPE,
  type Actor,
  type Change,
  type EntityName,
  type Op,
  type RejectCode,
  type SyncId,
  type Transaction,
} from "@filigree/sync";
import { ENTITY_TABLE, changeProjectId, entityId, entityToRow, type EntityRows } from "./rows";

export type MirrorRow = {
  table: "members" | "projects" | "project_members" | "labels";
  userId?: string;
  projectId?: string;
  labelId?: string;
};

export type ApplyResult =
  | {
      ok: true;
      syncId: SyncId;
      changes: Change[];
      created: { issueId: string; key: string }[];
      rowsWritten: number;
      replay: boolean;
    }
  | { ok: false; code: RejectCode; message: string };

type Created = { issueId: string; key: string };
/** What `applied_tx.result` holds, so a resent transaction gets the same ack. */
type StoredResult = { created: Created[] };

class Reject extends Error {
  constructor(
    readonly code: RejectCode,
    message: string,
  ) {
    super(message);
  }
}

/** Runs statements and sums `rowsWritten` over every cursor (read after `.toArray()`, so it is final). */
export class CountingSql {
  rowsWritten = 0;
  constructor(private readonly sql: SqlStorage) {}

  all<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]): T[] {
    const cursor = this.sql.exec<T>(query, ...bindings);
    const rows = cursor.toArray();
    this.rowsWritten += cursor.rowsWritten;
    return rows;
  }

  first<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]): T | undefined {
    return this.all<T>(query, ...bindings)[0];
  }
}

/** Inserts a full domain row into its table, mapped through rows.ts. */
export function insertEntity<E extends EntityName>(db: CountingSql, entity: E, row: EntityRows[E]): void {
  const cols = entityToRow(entity, row);
  const names = Object.keys(cols);
  db.all(
    `INSERT INTO ${ENTITY_TABLE[entity]} (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
    ...Object.values(cols),
  );
}

/**
 * Appends one `sync_log` row. `data` is domain-shaped: the full row for an insert, changed fields for
 * an update, `{}` for a delete.
 */
export function appendChange(
  db: CountingSql,
  c: Omit<Change, "syncId">,
  now: number,
): Change {
  const row = db.first<{ sync_id: number }>(
    `INSERT INTO sync_log (tx_id, actor, entity, entity_id, project_id, action, data, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING sync_id`,
    c.txId,
    JSON.stringify(c.actor),
    c.entity,
    c.entityId,
    c.projectId,
    c.action,
    JSON.stringify(c.data),
    now,
  );
  return { syncId: row!.sync_id, ...c };
}

/** Appends the `insert` change for a row just written by `insertEntity`. */
export function logInsert<E extends EntityName>(
  db: CountingSql,
  txId: string,
  actor: Actor,
  entity: E,
  row: EntityRows[E],
  now: number,
): Change {
  return appendChange(
    db,
    {
      txId,
      actor,
      entity,
      entityId: entityId(entity, row),
      projectId: changeProjectId(entity, row),
      action: "insert",
      data: { ...row },
    },
    now,
  );
}

/**
 * Applies `tx` atomically for `actor`. Never throws for a rejected transaction: it returns
 * `{ ok: false }` and leaves every table as it was. Workspace-scope apply calls `onMirrorChanged`
 * once, after its last op, with the mirrored rows it wrote (decision 0004 rule 6).
 */
export function applyTransaction(
  storage: DurableObjectStorage,
  actor: Actor,
  tx: Transaction,
  now: number,
  onMirrorChanged: (rows: MirrorRow[]) => void = () => {},
): ApplyResult {
  try {
    return storage.transactionSync((): ApplyResult => {
      const db = new CountingSql(storage.sql);

      // (1) A resent transaction gets its stored result and writes nothing.
      const applied = db.first<{ sync_id: number; result: string }>(
        "SELECT sync_id, result FROM applied_tx WHERE tx_id = ?",
        tx.id,
      );
      if (applied) {
        const stored = JSON.parse(applied.result) as StoredResult;
        return { ok: true, syncId: applied.sync_id, changes: [], created: stored.created, rowsWritten: 0, replay: true };
      }

      // (2) The actor must be a member now (a removed member's queued transactions are refused).
      const member = db.first<{ role: string }>("SELECT role FROM members WHERE user_id = ?", actor.userId);
      if (!member) throw new Reject("forbidden", "not a member of this workspace");
      if (tx.ops.length === 0) throw new Reject("invalid", "transaction has no ops");

      // (3) Scope: one transaction, one scope (rule 5).
      const role = member.role as Role;
      const { changes, created } =
        tx.projectId === null
          ? applyWorkspaceOps(db, actor, role, tx, now, onMirrorChanged)
          : applyProjectOps(db, actor, role, tx.projectId, tx, now);

      // (7) Record the transaction for replay. A transaction that changed nothing (removing a label the
      // issue does not have) is acked at the log's current end.
      const syncId =
        changes.length > 0
          ? changes[changes.length - 1]!.syncId
          : db.first<{ s: number }>("SELECT COALESCE(MAX(sync_id), 0) AS s FROM sync_log")!.s;
      const result: StoredResult = { created };
      db.all(
        "INSERT INTO applied_tx (tx_id, project_id, sync_id, result, created_at) VALUES (?, ?, ?, ?, ?)",
        tx.id,
        tx.projectId,
        syncId,
        JSON.stringify(result),
        now,
      );
      return { ok: true, syncId, changes, created, rowsWritten: db.rowsWritten, replay: false };
    });
  } catch (e) {
    if (e instanceof Reject) return { ok: false, code: e.code, message: e.message };
    throw e;
  }
}

/** The permission each op kind needs. */
const OP_ACTION: Record<Op["kind"], Action> = {
  "issue.create": "issue.write",
  "issue.update": "issue.write",
  "issue.addLabel": "issue.write",
  "issue.removeLabel": "issue.write",
  "comment.create": "issue.write",
  // Plus authorship, checked in apply (`canEditComment`).
  "comment.update": "issue.write",
  // A member creates a label inline from the label picker.
  "label.create": "issue.write",
  "label.update": "project.manage",
};

const PATCH_FIELDS = [
  "title",
  "description",
  "stateId",
  "assigneeId",
  "priority",
] as const satisfies readonly (keyof IssuePatch & ActivityField)[];

/** An issue's patchable columns, as `issue.update` reads them for its activity rows. */
type IssueFieldsRow = {
  project_id: string;
  title: string;
  description: string;
  state_id: string;
  assignee_id: string | null;
  priority: number;
};
const OLD_VALUE: { [F in (typeof PATCH_FIELDS)[number]]: (row: IssueFieldsRow) => SqlStorageValue } = {
  title: (r) => r.title,
  description: (r) => r.description,
  stateId: (r) => r.state_id,
  assigneeId: (r) => r.assignee_id,
  priority: (r) => r.priority,
};

/**
 * Workspace-scope apply (rule 6): writes workspace tables only, and ends by reporting the mirrored rows
 * it wrote to `onMirrorChanged`. Ops run in order, so a later op sees an earlier op's writes.
 */
function applyWorkspaceOps(
  db: CountingSql,
  actor: Actor,
  role: Role,
  tx: Transaction,
  now: number,
  onMirrorChanged: (rows: MirrorRow[]) => void,
): { changes: Change[]; created: Created[] } {
  const changes: Change[] = [];
  const mirrored: MirrorRow[] = [];

  tx.ops.forEach((op, i) => {
    const at = `ops[${i}] ${op.kind}`;
    if (OP_SCOPE[op.kind] !== "workspace") throw new Reject("invalid", `${at}: not a workspace-scope op`);
    if (!can(role, OP_ACTION[op.kind])) throw new Reject("forbidden", `${at}: not allowed`);

    switch (op.kind) {
      case "label.create": {
        if (db.first("SELECT 1 AS x FROM labels WHERE id = ?", op.labelId)) {
          throw new Reject("conflict", `${at}: label ${op.labelId} already exists`);
        }
        checkLabelName(db, at, op.name, op.labelId);
        const label: Label = { id: op.labelId, name: op.name, color: op.color, archivedAt: null };
        insertEntity(db, "label", label);
        changes.push(logInsert(db, tx.id, actor, "label", label, now));
        mirrored.push({ table: "labels", labelId: label.id });
        break;
      }
      case "label.update": {
        if (!db.first("SELECT 1 AS x FROM labels WHERE id = ?", op.labelId)) {
          throw new Reject("not_found", `${at}: label ${op.labelId} not found`);
        }
        const patch: Partial<Label> = {};
        if (op.patch.name !== undefined) {
          checkLabelName(db, at, op.patch.name, op.labelId);
          patch.name = op.patch.name;
        }
        if (op.patch.color !== undefined) patch.color = op.patch.color;
        if (Object.keys(patch).length === 0) throw new Reject("invalid", `${at}: patch sets no field`);
        updateRow(db, "label", patch, op.labelId);
        changes.push(
          appendChange(db, { txId: tx.id, actor, entity: "label", entityId: op.labelId, projectId: null, action: "update", data: patch }, now),
        );
        mirrored.push({ table: "labels", labelId: op.labelId });
        break;
      }
      default:
        throw new Reject("invalid", `${at}: not a workspace-scope op`);
    }
  });
  if (mirrored.length > 0) onMirrorChanged(mirrored);
  return { changes, created: [] };
}

/**
 * Project-scope apply (decision 0004 rule 6): reads `members`, `projects`, `project_members` and
 * `labels` only by key and never writes them. Ops run in order, so a later op sees an earlier op's writes.
 */
function applyProjectOps(
  db: CountingSql,
  actor: Actor,
  role: Role,
  projectId: string,
  tx: Transaction,
  now: number,
): { changes: Change[]; created: Created[] } {
  const project = db.first<{ key: string; visibility: "workspace" | "private" }>(
    "SELECT key, visibility FROM projects WHERE id = ?",
    projectId,
  );
  if (!project) throw new Reject("not_found", `project ${projectId} not found`);
  const inProject =
    project.visibility === "private" &&
    db.first("SELECT 1 AS x FROM project_members WHERE project_id = ? AND user_id = ?", projectId, actor.userId) !==
      undefined;
  const canSee = canSeeProject(
    { userId: actor.userId, role },
    project,
    new Set(inProject ? [actor.userId] : []),
  );

  const changes: Change[] = [];
  const created: Created[] = [];
  /** One `activity` row (not logged: rule 9's exception). */
  const record = (issueId: string, field: ActivityField, fromValue: string | null, toValue: string | null): void => {
    const row: Activity = {
      id: crypto.randomUUID(),
      issueId,
      projectId,
      actor: JSON.stringify({ userId: actor.userId, via: actor.via } satisfies Actor),
      field,
      fromValue,
      toValue,
      createdAt: now,
    };
    insertEntity(db, "activity", row);
  };
  /** Sets the issue's `updated_at` and logs it, as a comment or label change does (decision 0003). */
  const touchIssue = (issueId: string): void => {
    db.all("UPDATE issues SET updated_at = ? WHERE id = ?", now, issueId);
    changes.push(
      appendChange(
        db,
        { txId: tx.id, actor, entity: "issue", entityId: issueId, projectId, action: "update", data: { updatedAt: now } },
        now,
      ),
    );
  };

  tx.ops.forEach((op, i) => {
    const at = `ops[${i}] ${op.kind}`;
    if (OP_SCOPE[op.kind] !== "project") throw new Reject("invalid", `${at}: not a project-scope op`);
    if (!can(role, OP_ACTION[op.kind]) || !canSee) throw new Reject("forbidden", `${at}: not allowed`);

    switch (op.kind) {
      case "issue.create": {
        if (op.projectId !== projectId) throw new Reject("invalid", `${at}: project differs from the transaction's`);
        const existing = db.first<{ project_id: string }>("SELECT project_id FROM issues WHERE id = ?", op.issueId);
        if (existing && existing.project_id !== projectId) {
          throw new Reject("invalid", `${at}: issue ${op.issueId} is in another project`);
        }
        if (op.stateId !== undefined) checkState(db, at, op.stateId, projectId);
        if (op.assigneeId != null) checkAssignee(db, at, op.assigneeId);
        // (4) A create whose id is taken.
        if (existing) throw new Reject("conflict", `${at}: issue ${op.issueId} already exists`);

        const stateId = op.stateId ?? defaultState(db, at, projectId);
        // The counter row, not max(number) + 1, so a purged issue's key is never reused.
        const counter = db.first<{ issue_counter: number }>(
          "UPDATE counters SET issue_counter = issue_counter + 1 WHERE project_id = ? RETURNING issue_counter",
          projectId,
        );
        if (!counter) throw new Error(`project ${projectId} has no counters row`);
        const issue: Issue = {
          id: op.issueId,
          projectId,
          number: counter.issue_counter,
          title: op.title,
          description: op.description ?? "",
          stateId,
          assigneeId: op.assigneeId ?? null,
          creatorId: actor.userId,
          createdAt: now,
          updatedAt: now,
          priority: op.priority ?? 0,
        };
        // No `activity` row: the issue page's "created the issue" line comes from createdAt and creatorId.
        insertEntity(db, "issue", issue);
        changes.push(logInsert(db, tx.id, actor, "issue", issue, now));
        created.push({ issueId: issue.id, key: formatIssueKey(project.key, issue.number) });
        break;
      }
      case "issue.update": {
        const issue = db.first<IssueFieldsRow>(
          "SELECT project_id, title, description, state_id, assignee_id, priority FROM issues WHERE id = ?",
          op.issueId,
        );
        if (!issue) throw new Reject("not_found", `${at}: issue ${op.issueId} not found`);
        if (issue.project_id !== projectId) throw new Reject("invalid", `${at}: issue ${op.issueId} is in another project`);
        const patch: IssuePatch = {};
        for (const f of PATCH_FIELDS) {
          if (op.patch[f] !== undefined) Object.assign(patch, { [f]: op.patch[f] });
        }
        if (Object.keys(patch).length === 0) throw new Reject("invalid", `${at}: patch sets no field`);
        if (patch.stateId !== undefined) checkState(db, at, patch.stateId, projectId);
        if (patch.assigneeId != null) checkAssignee(db, at, patch.assigneeId);

        // (5) Only the patched fields: concurrent edits to other fields survive.
        const data: Partial<Issue> = { ...patch, updatedAt: now };
        updateRow(db, "issue", data, op.issueId);
        changes.push(
          appendChange(
            db,
            { txId: tx.id, actor, entity: "issue", entityId: op.issueId, projectId, action: "update", data },
            now,
          ),
        );
        // (6) One activity row per field whose value changed. The description's text is not copied.
        for (const f of PATCH_FIELDS) {
          const next = patch[f];
          if (next === undefined) continue;
          const old = OLD_VALUE[f](issue);
          if (old === next) continue;
          if (f === "description") record(op.issueId, f, null, null);
          else record(op.issueId, f, JSON.stringify(old), JSON.stringify(next));
        }
        break;
      }
      case "issue.addLabel": {
        checkIssue(db, at, op.issueId, projectId);
        // A mirrored workspace table after a split, read by key (rule 6).
        const label = db.first<{ archived_at: number | null }>("SELECT archived_at FROM labels WHERE id = ?", op.labelId);
        if (!label) throw new Reject("invalid", `${at}: label ${op.labelId} does not exist`);
        if (label.archived_at !== null) throw new Reject("invalid", `${at}: label ${op.labelId} is archived`);
        if (db.first("SELECT 1 AS x FROM issue_labels WHERE issue_id = ? AND label_id = ?", op.issueId, op.labelId)) break;
        touchIssue(op.issueId);
        const link: IssueLabel = { issueId: op.issueId, labelId: op.labelId, projectId };
        insertEntity(db, "issue_label", link);
        changes.push(logInsert(db, tx.id, actor, "issue_label", link, now));
        // Label IDs, never names (rule 7).
        record(op.issueId, "labels", "[]", JSON.stringify([op.labelId]));
        break;
      }
      case "issue.removeLabel": {
        checkIssue(db, at, op.issueId, projectId);
        const removed = db.all("DELETE FROM issue_labels WHERE issue_id = ? AND label_id = ? RETURNING label_id", op.issueId, op.labelId);
        if (removed.length === 0) break; // not on the issue: a no-op, not an error
        touchIssue(op.issueId);
        const link: IssueLabel = { issueId: op.issueId, labelId: op.labelId, projectId };
        changes.push(
          appendChange(
            db,
            { txId: tx.id, actor, entity: "issue_label", entityId: entityId("issue_label", link), projectId, action: "delete", data: {} },
            now,
          ),
        );
        record(op.issueId, "labels", JSON.stringify([op.labelId]), "[]");
        break;
      }
      case "comment.create": {
        checkIssue(db, at, op.issueId, projectId);
        if (db.first("SELECT 1 AS x FROM comments WHERE id = ?", op.commentId)) {
          throw new Reject("conflict", `${at}: comment ${op.commentId} already exists`);
        }
        touchIssue(op.issueId);
        const comment: Comment = {
          id: op.commentId,
          issueId: op.issueId,
          projectId,
          authorId: actor.userId,
          via: actor.via,
          body: op.body,
          createdAt: now,
          updatedAt: now,
        };
        insertEntity(db, "comment", comment);
        changes.push(logInsert(db, tx.id, actor, "comment", comment, now));
        break;
      }
      case "comment.update": {
        const comment = db.first<{ project_id: string; author_id: string }>(
          "SELECT project_id, author_id FROM comments WHERE id = ?",
          op.commentId,
        );
        if (!comment) throw new Reject("not_found", `${at}: comment ${op.commentId} not found`);
        if (comment.project_id !== projectId) throw new Reject("invalid", `${at}: comment ${op.commentId} is in another project`);
        if (!canEditComment({ userId: actor.userId, role }, { authorId: comment.author_id })) {
          throw new Reject("forbidden", `${at}: only the author edits a comment`);
        }
        const data: Partial<Comment> = { body: op.body, updatedAt: now };
        updateRow(db, "comment", data, op.commentId);
        changes.push(
          appendChange(db, { txId: tx.id, actor, entity: "comment", entityId: op.commentId, projectId, action: "update", data }, now),
        );
        break;
      }
      default:
        throw new Reject("invalid", `${at}: not a project-scope op`);
    }
  });
  return { changes, created };
}

/** `UPDATE <table> SET <fields> WHERE id = ?` for an entity keyed by `id`. */
function updateRow<E extends "issue" | "label" | "comment">(db: CountingSql, entity: E, fields: Partial<EntityRows[E]>, id: string): void {
  const cols = entityToRow(entity, fields);
  db.all(
    `UPDATE ${ENTITY_TABLE[entity]} SET ${Object.keys(cols)
      .map((c) => `${c} = ?`)
      .join(", ")} WHERE id = ?`,
    ...Object.values(cols),
    id,
  );
}

/** The issue exists and is in the transaction's project. */
function checkIssue(db: CountingSql, at: string, issueId: string, projectId: string): void {
  const issue = db.first<{ project_id: string }>("SELECT project_id FROM issues WHERE id = ?", issueId);
  if (!issue) throw new Reject("not_found", `${at}: issue ${issueId} not found`);
  if (issue.project_id !== projectId) throw new Reject("invalid", `${at}: issue ${issueId} is in another project`);
}

function checkState(db: CountingSql, at: string, stateId: string, projectId: string): void {
  const state = db.first<{ project_id: string }>("SELECT project_id FROM workflow_states WHERE id = ?", stateId);
  if (state?.project_id !== projectId) throw new Reject("invalid", `${at}: state ${stateId} is not in this project`);
}

function checkAssignee(db: CountingSql, at: string, userId: string): void {
  if (!db.first("SELECT 1 AS x FROM members WHERE user_id = ?", userId)) {
    throw new Reject("invalid", `${at}: assignee ${userId} is not a member`);
  }
}

/**
 * Label names are unique case-insensitively across the workspace (`labelNameKey`), archived labels
 * included. Compared in JS, so the comparison is Unicode-aware; a workspace has few labels.
 */
function checkLabelName(db: CountingSql, at: string, name: string, labelId: string): void {
  const key = labelNameKey(name);
  const taken = db.all<{ id: string; name: string }>("SELECT id, name FROM labels").find((l) => l.id !== labelId && labelNameKey(l.name) === key);
  if (taken) throw new Reject("conflict", `${at}: a label named "${taken.name}" already exists`);
}

/** The first `unstarted` state by position. */
function defaultState(db: CountingSql, at: string, projectId: string): string {
  const state = db.first<{ id: string }>(
    "SELECT id FROM workflow_states WHERE project_id = ? AND category = 'unstarted' ORDER BY position LIMIT 1",
    projectId,
  );
  if (!state) throw new Reject("invalid", `${at}: project has no unstarted state`);
  return state.id;
}
