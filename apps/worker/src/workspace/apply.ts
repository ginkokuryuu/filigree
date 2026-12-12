// The server's write path: replay check, permission and scope checks, apply, issue keys, sync log.
// Everything runs synchronously inside one `transactionSync`; any reject throws and rolls it back.
import { can, canSeeProject, formatIssueKey, type Action, type Issue, type IssuePatch, type Role } from "@filigree/domain";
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

export type MirrorRow = { table: "members" | "projects" | "project_members" | "labels"; userId?: string; projectId?: string };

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

/** Appends one `sync_log` row. `data` is domain-shaped: the full row for an insert, changed fields for an update. */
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
 * `{ ok: false }` and leaves every table as it was. `onMirrorChanged` is called by workspace-scope
 * apply (Task 2.1) whenever it writes a mirrored table.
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

      // (3) Scope. Phase 1 has no workspace-scope op kind.
      if (tx.projectId === null) {
        void onMirrorChanged; // Task 2.1: applyWorkspaceOps(..., onMirrorChanged)
        throw new Reject("invalid", "no workspace-scope ops yet");
      }
      const { changes, created } = applyProjectOps(db, actor, member.role as Role, tx.projectId, tx, now);

      // (7) Record the transaction for replay.
      const syncId = changes[changes.length - 1]!.syncId;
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
};

const PATCH_FIELDS = ["title", "description", "stateId", "assigneeId"] as const satisfies readonly (keyof IssuePatch)[];

/**
 * Project-scope apply (decision 0004 rule 6): reads `members`, `projects` and `project_members`
 * only by key and never writes them. Ops run in order, so a later op sees an earlier op's writes.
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

  tx.ops.forEach((op, i) => {
    const at = `ops[${i}] ${op.kind}`;
    if (!can(role, OP_ACTION[op.kind]) || !canSee) throw new Reject("forbidden", `${at}: not allowed`);
    if (OP_SCOPE[op.kind] !== "project") throw new Reject("invalid", `${at}: not a project-scope op`);

    switch (op.kind) {
      case "issue.create": {
        if (op.projectId !== projectId) throw new Reject("invalid", `${at}: project differs from the transaction's`);
        const existing = db.first<{ project_id: string }>("SELECT project_id FROM issues WHERE id = ?", op.issueId);
        if (existing && existing.project_id !== projectId) {
          throw new Reject("invalid", `${at}: issue ${op.issueId} is in another project`);
        }
        if (op.stateId !== undefined) checkState(db, at, op.stateId, projectId);
        if (op.assigneeId != null) checkAssignee(db, at, op.assigneeId);
        // (4) The only Phase 1 producer of `conflict`.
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
        };
        insertEntity(db, "issue", issue);
        changes.push(logInsert(db, tx.id, actor, "issue", issue, now));
        created.push({ issueId: issue.id, key: formatIssueKey(project.key, issue.number) });
        break;
      }
      case "issue.update": {
        const issue = db.first<{ project_id: string }>("SELECT project_id FROM issues WHERE id = ?", op.issueId);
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
        const cols = entityToRow("issue", data);
        db.all(
          `UPDATE issues SET ${Object.keys(cols)
            .map((c) => `${c} = ?`)
            .join(", ")} WHERE id = ?`,
          ...Object.values(cols),
          op.issueId,
        );
        changes.push(
          appendChange(
            db,
            { txId: tx.id, actor, entity: "issue", entityId: op.issueId, projectId, action: "update", data },
            now,
          ),
        );
        break;
      }
    }
  });
  return { changes, created };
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

/** The first `unstarted` state by position. */
function defaultState(db: CountingSql, at: string, projectId: string): string {
  const state = db.first<{ id: string }>(
    "SELECT id FROM workflow_states WHERE project_id = ? AND category = 'unstarted' ORDER BY position LIMIT 1",
    projectId,
  );
  if (!state) throw new Reject("invalid", `${at}: project has no unstarted state`);
  return state.id;
}
