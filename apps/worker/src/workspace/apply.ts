// The server's write path: replay check, permission and scope checks, apply, issue keys, activity, sync log.
// Everything runs synchronously inside one `transactionSync`; any reject throws and rolls it back.
import {
  DEFAULT_WORKFLOW_STATES,
  can,
  canEditComment,
  canRemoveAttachment,
  canSeeProject,
  defaultProjectColor,
  formatIssueKey,
  labelNameKey,
  type LabelColor,
  type Action,
  type Activity,
  type ActivityField,
  type Attachment,
  type Comment,
  type Issue,
  type IssueLabel,
  type IssuePatch,
  type Label,
  type Project,
  type ProjectMember,
  type Role,
  type SavedSearch,
  type WorkflowState,
} from "@filigree/domain";
import {
  countsTowardTxMax,
  indexedBytesRefusal,
  ISSUE_MOVE_MAX_BYTES,
  ISSUE_MOVE_MAX_CHILDREN,
  OP_SCOPE,
  OP_TAGS,
  TX_MAX_CREATES,
  TX_MAX_OPS,
  type Actor,
  type Change,
  type EntityName,
  type NotificationKey,
  type Op,
  type RejectCode,
  type SyncId,
  type Transaction,
} from "@filigree/sync";
import { createHash } from "node:crypto";
import type { NotifyEvent } from "./notify";
import { ENTITY_TABLE, changeProjectId, entityId, entityToRow, rowToEntity, type ColumnRow, type EntityRows } from "./rows";

export type MirrorRow = {
  table: "members" | "projects" | "project_members" | "labels";
  userId?: string;
  projectId?: string;
  labelId?: string;
};

/**
 * Who a logged change reaches when that is not decided by its `projectId` alone (Task 3.7): `only` that user, or
 * everyone `except` that user. A private saved search's changes go `only` to its owner; when it is unshared, the
 * other members get its `delete` (`except` the owner). Stored in `sync_log.audience` (`audienceColumn`); the hub
 * filters fan-out and catch-up by it, and never sends it to a client.
 */
export type Audience = { only: string } | { except: string };
/** A change as apply logged it, with its audience when it has one. */
export type LoggedChange = Change & { audience?: Audience };

/** `sync_log.audience`: `only:<userId>`, `except:<userId>`, or NULL (everyone who sees the change's project). */
export function audienceColumn(audience: Audience | undefined): string | null {
  if (audience === undefined) return null;
  return "only" in audience ? `only:${audience.only}` : `except:${audience.except}`;
}

/** Whether a change with this `sync_log.audience` value reaches `userId` (its project's visibility aside). */
export function reaches(audience: string | null, userId: string): boolean {
  if (audience === null) return true;
  if (audience.startsWith("only:")) return audience.slice(5) === userId;
  if (audience.startsWith("except:")) return audience.slice(7) !== userId;
  return false; // a value this version does not know: nobody, rather than everybody
}

export type ApplyResult =
  | {
      ok: true;
      syncId: SyncId;
      changes: LoggedChange[];
      created: { issueId: string; key: string }[];
      rowsWritten: number;
      replay: boolean;
      /**
       * Members this transaction took from owner or admin down to member or viewer: the invite links
       * they made are revoked in D1 after the commit (`WorkspaceObject`). Empty on a replay.
       */
      invitersDemoted: string[];
      /** What may notify someone: `notify.ts` turns it into rows after the commit. Empty on a replay. */
      notify: NotifyEvent[];
      /** The caller's notifications this transaction marked read (pushed to their sockets). Empty on a replay. */
      read: NotificationKey[];
      /**
       * The attachments this transaction removed, with their sizes: the committing object deletes their R2
       * objects and subtracts the bytes after the commit (apply is synchronous and cannot await R2). Empty
       * on a replay.
       */
      removedAttachments: RemovedAttachment[];
    }
  | { ok: false; code: RejectCode; message: string };

export type RemovedAttachment = { id: string; size: number };

export type ApplyOptions = {
  /**
   * Whether the deployment has R2 (`FILES`): without it `attachment.add` is `invalid`, not only hidden in
   * the UI. Default false.
   */
  attachments?: boolean;
  /**
   * Dedicated `ProjectObject` host names pre-initialized for `project.create` ops in this transaction
   * (Task 4.3, decision 0004/0009): keyed by `projectId`.
   */
  hostedProjectIds?: ReadonlyMap<string, string>;
};

type Created = { issueId: string; key: string };
/**
 * What `applied_tx.result` holds, so a resent transaction gets the same ack. `h` (Task 3.10): the transaction's
 * `txHash`, so a reused id with another actor or body is answered `conflict`, never another transaction's ack. Rows
 * stored before it have none and replay as before. For an agent's transaction (`via` set), `a` is the agent's
 * `agentKey` and `d` is 1 when the transaction holds a `destructive` op (`OP_TAGS`): the agent rate limiter's warm start
 * reads them from the last minute of `applied_tx` (decision 0008), so it never reads `sync_log` payloads.
 */
type StoredResult = { created: Created[]; h?: string; a?: string; d?: 1 };

/** The key that names one connected agent (decision 0008): its user and client name, as JSON. */
export const agentKey = (actor: Actor): string => JSON.stringify([actor.userId, actor.via]);

/**
 * SHA-256 (hex) of what a transaction id stands for: the actor, the scope and the ops, as parsed. Synchronous
 * (`node:crypto`, nodejs_compat), since apply runs inside `transactionSync`.
 */
export function txHash(actor: Actor, tx: Transaction): string {
  return createHash("sha256").update(JSON.stringify([actor.userId, actor.via, tx.projectId, tx.ops])).digest("hex");
}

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
  audience?: Audience,
): LoggedChange {
  const row = db.first<{ sync_id: number }>(
    `INSERT INTO sync_log (tx_id, actor, entity, entity_id, project_id, action, data, created_at, audience)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING sync_id`,
    c.txId,
    JSON.stringify(c.actor),
    c.entity,
    c.entityId,
    c.projectId,
    c.action,
    JSON.stringify(c.data),
    now,
    audienceColumn(audience),
  );
  return audience === undefined ? { syncId: row!.sync_id, ...c } : { syncId: row!.sync_id, ...c, audience };
}

/** Appends the `insert` change for a row just written by `insertEntity`. */
export function logInsert<E extends EntityName>(
  db: CountingSql,
  txId: string,
  actor: Actor,
  entity: E,
  row: EntityRows[E],
  now: number,
  audience?: Audience,
): LoggedChange {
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
    audience,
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
  options: ApplyOptions = {},
): ApplyResult {
  try {
    return storage.transactionSync((): ApplyResult => {
      const db = new CountingSql(storage.sql);

      // (1) A resent transaction gets its stored result and writes nothing; the same id with another actor or body is
      // a conflict (Task 3.10: a reused id must never be answered with another transaction's ack).
      const hash = txHash(actor, tx);
      const applied = db.first<{ sync_id: number; result: string }>(
        "SELECT sync_id, result FROM applied_tx WHERE tx_id = ?",
        tx.id,
      );
      if (applied) {
        const stored = JSON.parse(applied.result) as StoredResult;
        if (stored.h !== undefined && stored.h !== hash) {
          throw new Reject("conflict", `transaction ${tx.id} was already applied with another actor or body: send a new transaction id`);
        }
        return {
          ok: true,
          syncId: applied.sync_id,
          changes: [],
          created: stored.created,
          rowsWritten: 0,
          replay: true,
          invitersDemoted: [],
          notify: [],
          read: [],
          removedAttachments: [],
        };
      }

      // (2) The actor must be a member now (a removed member's queued transactions are refused).
      const member = db.first<{ role: string }>("SELECT role FROM members WHERE user_id = ?", actor.userId);
      if (!member) throw new Reject("forbidden", "not a member of this workspace");
      if (tx.ops.length === 0) throw new Reject("invalid", "transaction has no ops");
      // The measured CPU cap of one commit event (`TX_MAX_OPS`): split a larger change into several transactions.
      const counted = tx.ops.filter(countsTowardTxMax).length;
      if (counted > TX_MAX_OPS) {
        throw new Reject("invalid", `transaction has ${counted} ops; at most ${TX_MAX_OPS} are allowed (sortOrder-only moves aside): send them in smaller transactions`);
      }
      // Creates also run the FTS5 insert trigger: a lower cap than `TX_MAX_OPS` (`TX_MAX_CREATES`, measured).
      const creates = tx.ops.filter((o) => o.kind === "issue.create").length;
      if (creates > TX_MAX_CREATES) {
        throw new Reject("invalid", `transaction creates ${creates} issues; at most ${TX_MAX_CREATES} are allowed: send them in smaller transactions`);
      }
      // FTS5 work grows with the text indexed, old documents included (`TX_MAX_INDEXED_BYTES`, measured): checked before
      // any op runs, so a refusal costs one key read per text update.
      const tooMuchText = indexedBytesRefusal(tx.ops, (issueId) => {
        const doc = db.first<{ t: number | null; d: number | null }>(
          "SELECT octet_length(title) AS t, octet_length(description) AS d FROM issues WHERE id = ?",
          issueId,
        );
        return doc === undefined ? null : { title: doc.t ?? 0, description: doc.d ?? 0 };
      });
      if (tooMuchText !== null) throw new Reject("invalid", tooMuchText);
      // Deletes are one issue at a time (Global Constraints: no bulk delete), stricter than `TX_MAX_OPS`.
      if (tx.ops.filter((o) => o.kind === "issue.delete").length > 1) {
        throw new Reject("invalid", "a transaction deletes at most one issue");
      }

      // (3) Scope: one transaction, one scope (rule 5).
      const role = member.role as Role;
      const { changes, created, invitersDemoted, notify, read, removedAttachments } =
        tx.projectId === null
          ? applyWorkspaceOps(db, actor, role, tx, now, onMirrorChanged, options)
          : applyProjectOps(db, actor, role, tx.projectId, tx, now, options);

      // (7) Record the transaction for replay. A transaction that changed nothing (removing a label the
      // issue does not have; `notification.markRead`, which logs no change) is acked at the log's current end.
      const syncId =
        changes.length > 0
          ? changes[changes.length - 1]!.syncId
          : db.first<{ s: number }>("SELECT COALESCE(MAX(sync_id), 0) AS s FROM sync_log")!.s;
      const result: StoredResult = { created, h: hash };
      if (actor.via !== null) {
        result.a = agentKey(actor);
        if (tx.ops.some((o) => OP_TAGS[o.kind] === "destructive")) result.d = 1;
      }
      db.all(
        "INSERT INTO applied_tx (tx_id, project_id, sync_id, result, created_at) VALUES (?, ?, ?, ?, ?)",
        tx.id,
        tx.projectId,
        syncId,
        JSON.stringify(result),
        now,
      );
      return { ok: true, syncId, changes, created, rowsWritten: db.rowsWritten, replay: false, invitersDemoted, notify, read, removedAttachments };
    });
  } catch (e) {
    if (e instanceof Reject) return { ok: false, code: e.code, message: e.message };
    throw e;
  }
}

/** What one apply function returns, before the transaction is recorded. */
type Applied = {
  changes: LoggedChange[];
  created: Created[];
  invitersDemoted: string[];
  notify: NotifyEvent[];
  read: NotificationKey[];
  removedAttachments: RemovedAttachment[];
};

/** The permission each op kind needs; null: any member (the op touches only the caller's own rows). */
const OP_ACTION: Record<Op["kind"], Action | null> = {
  // Plus the owner rules (only an owner grants or takes `owner`; the last owner stays), checked in apply.
  "member.setRole": "member.manage",
  "member.remove": "member.manage",
  "project.create": "project.manage",
  "project.update": "project.manage",
  "project.setMembers": "project.manage",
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
  // Only the caller's own notification, so a viewer too.
  "notification.markRead": null,
  // Built only by the upload route, for the caller (`HTTP_ONLY_OPS`).
  "attachment.add": "issue.write",
  // The uploader or a role that may edit the issue (`canRemoveAttachment`), checked in apply.
  "attachment.remove": null,
  "issue.delete": "issue.delete",
  // Anyone who may edit issues restores one (Task 3.8).
  "issue.restore": "issue.write",
  "issue.archive": "issue.write",
  "project.archive": "project.manage",
  "label.archive": "project.manage",
  // The caller's own saved searches (Task 3.7), so a viewer too; apply checks ownership.
  "savedSearch.create": null,
  "savedSearch.update": null,
  "savedSearch.delete": null,
  // Plus seeing both projects, checked in apply (`moveIssue`).
  "issue.move": "issue.write",
};

/** Whether `role` may apply an op of this kind. */
function allowed(role: Role, kind: Op["kind"]): boolean {
  const action = OP_ACTION[kind];
  return action === null || can(role, action);
}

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
 * it wrote to `onMirrorChanged`. Ops run in order, so a later op sees an earlier op's writes. The one exception is
 * `issue.move` (Task 3.10), alone in its transaction, which writes the project tables of the two projects it joins:
 * with one host that is one atomic apply; after a split, Task 4.3's `moveIssue` runs it across two objects.
 */
function applyWorkspaceOps(
  db: CountingSql,
  actor: Actor,
  role: Role,
  tx: Transaction,
  now: number,
  onMirrorChanged: (rows: MirrorRow[]) => void,
  options: ApplyOptions = {},
): Applied {
  const changes: LoggedChange[] = [];
  const mirrored: MirrorRow[] = [];
  const invitersDemoted: string[] = [];
  const read: NotificationKey[] = [];

  if (tx.ops.length > 1 && tx.ops.some((o) => o.kind === "issue.move")) {
    throw new Reject("invalid", "issue.move must be alone in its transaction");
  }

  tx.ops.forEach((op, i) => {
    const at = `ops[${i}] ${op.kind}`;
    if (OP_SCOPE[op.kind] !== "workspace") throw new Reject("invalid", `${at}: not a workspace-scope op`);
    if (!allowed(role, op.kind)) throw new Reject("forbidden", `${at}: not allowed`);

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
      case "label.archive": {
        // An archived label leaves the pickers and stays on its issues (`issue.addLabel` refuses it).
        const label = db.first<{ archived_at: number | null }>("SELECT archived_at FROM labels WHERE id = ?", op.labelId);
        if (!label) throw new Reject("not_found", `${at}: label ${op.labelId} not found`);
        if ((label.archived_at !== null) === op.archived) break; // already so: a no-op
        const patch: Partial<Label> = { archivedAt: op.archived ? now : null };
        updateRow(db, "label", patch, op.labelId);
        changes.push(
          appendChange(db, { txId: tx.id, actor, entity: "label", entityId: op.labelId, projectId: null, action: "update", data: patch }, now),
        );
        mirrored.push({ table: "labels", labelId: op.labelId });
        break;
      }
      case "member.setRole": {
        const target = db.first<{ role: Role }>("SELECT role FROM members WHERE user_id = ?", op.userId);
        if (!target) throw new Reject("not_found", `${at}: ${op.userId} is not a member`);
        if (target.role === op.role) break; // no change: a no-op
        if ((target.role === "owner" || op.role === "owner") && role !== "owner") {
          throw new Reject("forbidden", `${at}: only an owner grants or takes the owner role`);
        }
        if (target.role === "owner" && ownerCount(db) <= 1) throw new Reject("conflict", `${at}: the last owner cannot be downgraded`);
        db.all("UPDATE members SET role = ? WHERE user_id = ?", op.role, op.userId);
        changes.push(
          appendChange(
            db,
            { txId: tx.id, actor, entity: "member", entityId: op.userId, projectId: null, action: "update", data: { role: op.role } },
            now,
          ),
        );
        mirrored.push({ table: "members", userId: op.userId });
        if (MANAGES_MEMBERS(target.role) && !MANAGES_MEMBERS(op.role)) invitersDemoted.push(op.userId);
        break;
      }
      case "member.remove": {
        checkRemovalOf(db, at, role, op.userId);
        const removed = removeMemberRows(db, tx.id, actor, op.userId, now);
        changes.push(...removed.changes);
        mirrored.push(...removed.mirrored);
        break;
      }
      case "project.create": {
        if (db.first("SELECT 1 AS x FROM projects WHERE id = ?", op.projectId)) {
          throw new Reject("conflict", `${at}: project ${op.projectId} already exists`);
        }
        checkProjectKey(db, at, op.key, op.projectId);
        const color =
          op.color ?? defaultProjectColor(op.projectId, db.all<{ id: string; color: LabelColor | null }>("SELECT id, color FROM projects WHERE archived_at IS NULL"));
        const host = options.hostedProjectIds?.get(op.projectId) ?? null;
        const project: Project = {
          id: op.projectId,
          key: op.key,
          name: op.name,
          visibility: op.visibility,
          createdAt: now,
          archivedAt: null,
          color,
          host,
        };
        changes.push(...createProject(db, tx.id, actor, project, now));
        mirrored.push({ table: "projects", projectId: project.id });
        break;
      }
      case "project.update": {
        if (!db.first("SELECT 1 AS x FROM projects WHERE id = ?", op.projectId)) {
          throw new Reject("not_found", `${at}: project ${op.projectId} not found`);
        }
        const patch: Partial<Project> = {};
        if (op.patch.key !== undefined) {
          checkProjectKey(db, at, op.patch.key, op.projectId);
          patch.key = op.patch.key;
        }
        if (op.patch.name !== undefined) patch.name = op.patch.name;
        if (op.patch.visibility !== undefined) patch.visibility = op.patch.visibility;
        if (op.patch.color !== undefined) patch.color = op.patch.color;
        if (Object.keys(patch).length === 0) throw new Reject("invalid", `${at}: patch sets no field`);
        updateRow(db, "project", patch, op.projectId);
        changes.push(
          appendChange(
            db,
            { txId: tx.id, actor, entity: "project", entityId: op.projectId, projectId: op.projectId, action: "update", data: patch },
            now,
          ),
        );
        mirrored.push({ table: "projects", projectId: op.projectId });
        break;
      }
      case "project.archive": {
        // Hidden from the sidebar and from "All issues"; its issues stay, found with "Include archived" (Task 3.6).
        const project = db.first<{ archived_at: number | null }>("SELECT archived_at FROM projects WHERE id = ?", op.projectId);
        if (!project) throw new Reject("not_found", `${at}: project ${op.projectId} not found`);
        if ((project.archived_at !== null) === op.archived) break; // already so: a no-op
        const patch: Partial<Project> = { archivedAt: op.archived ? now : null };
        updateRow(db, "project", patch, op.projectId);
        changes.push(
          appendChange(
            db,
            { txId: tx.id, actor, entity: "project", entityId: op.projectId, projectId: op.projectId, action: "update", data: patch },
            now,
          ),
        );
        mirrored.push({ table: "projects", projectId: op.projectId });
        break;
      }
      case "project.setMembers": {
        if (!db.first("SELECT 1 AS x FROM projects WHERE id = ?", op.projectId)) {
          throw new Reject("not_found", `${at}: project ${op.projectId} not found`);
        }
        const want = new Set(op.userIds);
        for (const userId of want) checkMember(db, at, userId);
        const have = new Set(
          db.all<{ user_id: string }>("SELECT user_id FROM project_members WHERE project_id = ?", op.projectId).map((r) => r.user_id),
        );
        for (const userId of [...have].filter((u) => !want.has(u)).sort()) {
          db.all("DELETE FROM project_members WHERE project_id = ? AND user_id = ?", op.projectId, userId);
          changes.push(logProjectMemberDelete(db, tx.id, actor, { projectId: op.projectId, userId }, now));
          mirrored.push({ table: "project_members", userId, projectId: op.projectId });
        }
        for (const userId of [...want].filter((u) => !have.has(u)).sort()) {
          const row: ProjectMember = { projectId: op.projectId, userId };
          insertEntity(db, "project_member", row);
          changes.push(logInsert(db, tx.id, actor, "project_member", row, now));
          mirrored.push({ table: "project_members", userId, projectId: op.projectId });
        }
        break;
      }
      case "notification.markRead": {
        // A per-user row: no `sync_log` change, which would fan out to every socket (projectId null) and
        // tell everyone who read what. Only the caller's own row; anyone else's reads as not found.
        const key = [actor.userId, op.createdAt, op.id] as const;
        const marked = db.all(
          "UPDATE notifications SET read_at = ? WHERE user_id = ? AND created_at = ? AND id = ? AND read_at IS NULL RETURNING 1 AS x",
          now,
          ...key,
        );
        if (marked.length > 0) read.push({ createdAt: op.createdAt, id: op.id });
        else if (!db.first("SELECT 1 AS x FROM notifications WHERE user_id = ? AND created_at = ? AND id = ?", ...key)) {
          throw new Reject("not_found", `${at}: notification ${op.id} not found`);
        }
        break; // already read: a no-op
      }
      case "savedSearch.create": {
        if (db.first("SELECT 1 AS x FROM saved_searches WHERE id = ?", op.savedSearchId)) {
          throw new Reject("conflict", `${at}: saved search ${op.savedSearchId} already exists`);
        }
        const search: SavedSearch = { id: op.savedSearchId, ownerId: actor.userId, name: op.name, query: op.query, shared: op.shared, createdAt: now };
        insertEntity(db, "saved_search", search);
        changes.push(logInsert(db, tx.id, actor, "saved_search", search, now, search.shared ? undefined : { only: actor.userId }));
        break;
      }
      case "savedSearch.update": {
        // Someone else's shared search: an owner or admin may only unshare it (M2: a removed member's views).
        const unshareOnly = Object.keys(op.patch).every((k) => k === "shared") && op.patch.shared === false;
        const search = ownSavedSearch(db, at, op.savedSearchId, actor.userId, unshareOnly ? role : null);
        const patch: Partial<SavedSearch> = {};
        if (op.patch.name !== undefined) patch.name = op.patch.name;
        if (op.patch.query !== undefined) patch.query = op.patch.query;
        if (op.patch.shared !== undefined) patch.shared = op.patch.shared;
        if (Object.keys(patch).length === 0) throw new Reject("invalid", `${at}: patch sets no field`);
        updateRow(db, "saved_search", patch, op.savedSearchId);
        const shared = patch.shared ?? search.shared;
        const owner: Audience = { only: search.ownerId };
        const logged = (action: "update" | "delete", audience: Audience | undefined) =>
          appendChange(
            db,
            { txId: tx.id, actor, entity: "saved_search", entityId: op.savedSearchId, projectId: null, action, data: action === "update" ? patch : {} },
            now,
            audience,
          );
        if (shared && !search.shared) {
          // The members who gain it hold no row to update (a client applies an update only to a row it holds): the
          // whole row goes to everyone as an insert, which every client upserts, the owner's copy included.
          changes.push(logInsert(db, tx.id, actor, "saved_search", { ...search, ...patch }, now));
        } else if (!shared && search.shared) {
          // The owner keeps it; everyone else drops it.
          changes.push(logged("update", owner), logged("delete", { except: search.ownerId }));
        } else {
          changes.push(logged("update", shared ? undefined : owner));
        }
        break;
      }
      case "savedSearch.delete": {
        const search = ownSavedSearch(db, at, op.savedSearchId, actor.userId, role);
        db.all("DELETE FROM saved_searches WHERE id = ?", op.savedSearchId);
        changes.push(
          appendChange(
            db,
            { txId: tx.id, actor, entity: "saved_search", entityId: op.savedSearchId, projectId: null, action: "delete", data: {} },
            now,
            search.shared ? undefined : { only: search.ownerId },
          ),
        );
        break;
      }
      case "issue.move": {
        changes.push(...moveIssue(db, at, actor, role, tx.id, op, now));
        break;
      }
      default:
        throw new Reject("invalid", `${at}: not a workspace-scope op`);
    }
  });
  if (mirrored.length > 0) onMirrorChanged(mirrored);
  return { changes, created: [], invitersDemoted, notify: [], read, removedAttachments: [] };
}

/** Whether `projectId` exists (null when it does not) and `actor` (with `role`) sees it: its row and their own membership, by key. */
function seesProject(db: CountingSql, actor: Actor, role: Role, projectId: string): boolean | null {
  const project = db.first<{ visibility: "workspace" | "private" }>("SELECT visibility FROM projects WHERE id = ?", projectId);
  if (!project) return null;
  const member =
    project.visibility === "private" && db.first("SELECT 1 AS x FROM project_members WHERE project_id = ? AND user_id = ?", projectId, actor.userId) !== undefined;
  return canSeeProject({ userId: actor.userId, role }, project, new Set(member ? [actor.userId] : []));
}

/** The children `issue.move` rewrites: every row of these tables that carries the issue's id. */
const MOVED_CHILDREN = [
  { table: "comments", entity: "comment" },
  { table: "issue_labels", entity: "issue_label" },
  { table: "attachments", entity: "attachment" },
  { table: "activity", entity: null },
] as const;

/**
 * `issue.move` (Task 3.10, decision 0004), in one object: the issue keeps its id and takes the target's next number
 * and the given state; its comments, label links, attachments and activity rows change `project_id`. Logged as an
 * `insert` of the issue and of each logged child under the target project, then their `delete`s under the source
 * project (rule 9: a delete under P means the row left P; rule 10 lets a client that sees both keep the inserted rows).
 * `activity` is not logged (rule 9), only rewritten. Refused: an issue in the Trash, one already in the target, a
 * project the actor cannot see (`forbidden`, as project-scope apply answers), a state of another project, and an
 * issue with more than `ISSUE_MOVE_MAX_CHILDREN` children or `ISSUE_MOVE_MAX_BYTES` of logged text (`invalid`; Task 4.3's
 * Workflow path lifts the caps).
 */
function moveIssue(
  db: CountingSql,
  at: string,
  actor: Actor,
  role: Role,
  txId: string,
  op: Extract<Op, { kind: "issue.move" }>,
  now: number,
): LoggedChange[] {
  const issue = db.first<{ project_id: string; deleted_at: number | null }>("SELECT project_id, deleted_at FROM issues WHERE id = ?", op.issueId);
  if (!issue) throw new Reject("not_found", `${at}: issue ${op.issueId} not found`);
  const from = issue.project_id;
  if (seesProject(db, actor, role, from) !== true) throw new Reject("forbidden", `${at}: not allowed`);
  const target = seesProject(db, actor, role, op.toProjectId);
  if (target === null) throw new Reject("not_found", `${at}: project ${op.toProjectId} not found`);
  if (!target) throw new Reject("forbidden", `${at}: not allowed`);
  if (issue.deleted_at !== null) throw new Reject("invalid", `${at}: issue ${op.issueId} is in the Trash: restore it before moving it`);
  if (from === op.toProjectId) throw new Reject("invalid", `${at}: issue ${op.issueId} is already in that project`);
  checkState(db, at, op.stateId, op.toProjectId);
  // Each count reads one index range by issue (the tables' issue_id keys or indexes).
  const children = MOVED_CHILDREN.reduce(
    (sum, { table }) => sum + db.first<{ n: number }>(`SELECT count(*) AS n FROM ${table} WHERE issue_id = ?`, op.issueId)!.n,
    0,
  );
  if (children > ISSUE_MOVE_MAX_CHILDREN) {
    throw new Reject(
      "invalid",
      `${at}: issue ${op.issueId} has ${children} comments, labels, attachments and activity entries; a move takes at most ${ISSUE_MOVE_MAX_CHILDREN}`,
    );
  }
  // The text the move logs (final review A-I3): every logged row goes into `sync_log` whole, in one statement, and out in
  // one broadcast. `octet_length` reads each value's size from its record header, not the text itself.
  const text = db.first<{ n: number }>(
    `SELECT (SELECT coalesce(octet_length(title), 0) + coalesce(octet_length(description), 0) FROM issues WHERE id = ?1)
       + (SELECT coalesce(sum(octet_length(body)), 0) FROM comments WHERE issue_id = ?1)
       + (SELECT coalesce(sum(octet_length(name)), 0) FROM attachments WHERE issue_id = ?1) AS n`,
    op.issueId,
  )!.n;
  if (text > ISSUE_MOVE_MAX_BYTES) {
    throw new Reject(
      "invalid",
      `${at}: issue ${op.issueId} and its comments and attachments hold ${text} bytes of text; a move takes at most ${ISSUE_MOVE_MAX_BYTES}`,
    );
  }
  const counter = db.first<{ issue_counter: number }>(
    "UPDATE counters SET issue_counter = issue_counter + 1 WHERE project_id = ? RETURNING issue_counter",
    op.toProjectId,
  );
  if (!counter) throw new Error(`project ${op.toProjectId} has no counters row`);
  const moved = db.first<ColumnRow>(
    "UPDATE issues SET project_id = ?, number = ?, state_id = ?, updated_at = ? WHERE id = ? RETURNING *",
    op.toProjectId,
    counter.issue_counter,
    op.stateId,
    now,
    op.issueId,
  )!;
  const inserts: Omit<Change, "syncId">[] = [];
  const deletes: Omit<Change, "syncId">[] = [];
  const log = <E extends EntityName>(entity: E, row: EntityRows[E]): void => {
    const id = entityId(entity, row);
    inserts.push({ txId, actor, entity, entityId: id, projectId: op.toProjectId, action: "insert", data: { ...row } });
    deletes.push({ txId, actor, entity, entityId: id, projectId: from, action: "delete", data: {} });
  };
  log("issue", rowToEntity("issue", moved));
  for (const { table, entity } of MOVED_CHILDREN) {
    if (entity === null) {
      db.all(`UPDATE ${table} SET project_id = ? WHERE issue_id = ?`, op.toProjectId, op.issueId);
      continue;
    }
    for (const row of db.all<ColumnRow>(`UPDATE ${table} SET project_id = ? WHERE issue_id = ? RETURNING *`, op.toProjectId, op.issueId)) {
      log(entity, rowToEntity(entity, row));
    }
  }
  // One statement for every change: a move logs up to 2 × (ISSUE_MOVE_MAX_CHILDREN + 1) of them.
  return appendChanges(db, txId, actor, [...inserts, ...deletes], now);
}

/**
 * Appends `changes` (all of transaction `txId`, by `actor`, with no audience) to `sync_log` in one statement, in order,
 * with consecutive sync ids after the log's end: `appendChange` row by row costs a statement each, which a move of an
 * issue with many children cannot afford (Task 3.10). `data` is stored exactly as `JSON.stringify` writes it.
 */
export function appendChanges(db: CountingSql, txId: string, actor: Actor, changes: Omit<Change, "syncId">[], now: number): LoggedChange[] {
  if (changes.length === 0) return [];
  const end = db.first<{ s: number }>("SELECT COALESCE(MAX(sync_id), 0) AS s FROM sync_log")!.s;
  db.all(
    `INSERT INTO sync_log (sync_id, tx_id, actor, entity, entity_id, project_id, action, data, created_at, audience)
     SELECT ? + key + 1, ?, ?, json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]'),
            json_extract(value, '$[3]'), json_extract(value, '$[4]'), ?, NULL
     FROM json_each(?) ORDER BY key`,
    end,
    txId,
    JSON.stringify(actor),
    now,
    JSON.stringify(changes.map((c) => [c.entity, c.entityId, c.projectId, c.action, JSON.stringify(c.data)])),
  );
  return changes.map((c, i) => ({ syncId: end + i + 1, ...c }));
}

/**
 * Inserts a project with its counter and its default workflow states, and logs the project and the
 * states (rule 9; the counter is internal and not synced). The one copy of this: `project.create` and
 * `WorkspaceObject.init` both call it. The states get new ids and positions 0-6, in
 * `DEFAULT_WORKFLOW_STATES` order. Returns the changes, the project's first.
 */
export function createProject(db: CountingSql, txId: string, actor: Actor, project: Project, now: number): Change[] {
  const row: Project = { ...project, host: project.host ?? null };
  insertEntity(db, "project", row);
  const changes = [logInsert(db, txId, actor, "project", row, now)];
  // When hosted in a dedicated `ProjectObject` (Task 4.3), that object owns `counters` and `workflow_states`.
  if (row.host !== null) return changes;
  db.all("INSERT INTO counters (project_id, issue_counter) VALUES (?, 0)", row.id);
  DEFAULT_WORKFLOW_STATES.forEach((s, position) => {
    const state: WorkflowState = { id: crypto.randomUUID(), projectId: row.id, ...s, position };
    insertEntity(db, "workflow_state", state);
    changes.push(logInsert(db, txId, actor, "workflow_state", state, now));
  });
  return changes;
}

/**
 * Whether `actorUserId` may remove `targetUserId` now: the same checks `member.remove` makes in apply,
 * run without writing (the dry run `DELETE /api/w/:id/members/:userId` asks for before it deletes the
 * D1 membership).
 */
export function checkRemoval(sql: SqlStorage, actorUserId: string, targetUserId: string): { ok: true } | { ok: false; code: RejectCode; message: string } {
  const db = new CountingSql(sql);
  const at = "member.remove";
  try {
    const actor = db.first<{ role: Role }>("SELECT role FROM members WHERE user_id = ?", actorUserId);
    if (!actor) throw new Reject("forbidden", "not a member of this workspace");
    if (!allowed(actor.role, "member.remove")) throw new Reject("forbidden", `${at}: not allowed`);
    checkRemovalOf(db, at, actor.role, targetUserId);
    return { ok: true };
  } catch (e) {
    if (e instanceof Reject) return { ok: false, code: e.code, message: e.message };
    throw e;
  }
}

/**
 * What `member.remove` writes, once its checks passed: the member row, the `removed_members` tombstone, their
 * private-project memberships, and the logged changes. The one copy: apply's `member.remove` and the invite accept's
 * compensation (`WorkspaceObject.cancelJoin`) both call it.
 */
export function removeMemberRows(db: CountingSql, txId: string, actor: Actor, userId: string, now: number): { changes: LoggedChange[]; mirrored: MirrorRow[] } {
  const changes: LoggedChange[] = [];
  const mirrored: MirrorRow[] = [];
  db.all("DELETE FROM members WHERE user_id = ?", userId);
  // The tombstone `addMember` checks (final review A-I1): an invite accept that read the D1 directory before this
  // removal must not put them back. Not logged; 1 row written.
  db.all(
    "INSERT INTO removed_members (user_id, removed_at) VALUES (?, ?) ON CONFLICT (user_id) DO UPDATE SET removed_at = excluded.removed_at",
    userId,
    now,
  );
  changes.push(appendChange(db, { txId, actor, entity: "member", entityId: userId, projectId: null, action: "delete", data: {} }, now));
  mirrored.push({ table: "members", userId });
  // Their private-project memberships go too: a later re-invite must not restore them. One scan by
  // user, decided row by row (split-decomposable, rule 2).
  const left = db.all<{ project_id: string }>("DELETE FROM project_members WHERE user_id = ? RETURNING project_id", userId);
  for (const { project_id: projectId } of left.sort((a, b) => a.project_id.localeCompare(b.project_id))) {
    changes.push(logProjectMemberDelete(db, txId, actor, { projectId, userId }, now));
    mirrored.push({ table: "project_members", userId, projectId });
  }
  return { changes, mirrored };
}

/** The target is a member; an owner is removed only by an owner, and never the last one. */
function checkRemovalOf(db: CountingSql, at: string, actorRole: Role, targetUserId: string): void {
  const target = db.first<{ role: Role }>("SELECT role FROM members WHERE user_id = ?", targetUserId);
  if (!target) throw new Reject("not_found", `${at}: ${targetUserId} is not a member`);
  if (target.role !== "owner") return;
  if (actorRole !== "owner") throw new Reject("forbidden", `${at}: only an owner removes an owner`);
  if (ownerCount(db) <= 1) throw new Reject("conflict", `${at}: the last owner cannot be removed`);
}

/** Owners in the workspace (a scan of `members`, which is small). */
function ownerCount(db: CountingSql): number {
  return db.first<{ n: number }>("SELECT count(*) AS n FROM members WHERE role = 'owner'")!.n;
}

/** Project keys are unique among every project, archived ones included (the column is UNIQUE). */
function checkProjectKey(db: CountingSql, at: string, key: string, projectId: string): void {
  const taken = db.first<{ id: string }>("SELECT id FROM projects WHERE key = ?", key);
  if (taken && taken.id !== projectId) throw new Reject("conflict", `${at}: the key ${key} is taken`);
}

/** Appends the `delete` change of a `project_members` row, under its project. */
function logProjectMemberDelete(db: CountingSql, txId: string, actor: Actor, row: ProjectMember, now: number): Change {
  return appendChange(
    db,
    { txId, actor, entity: "project_member", entityId: entityId("project_member", row), projectId: row.projectId, action: "delete", data: {} },
    now,
  );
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
  options: ApplyOptions,
): Applied {
  const project = db.first<{ key: string; visibility: "workspace" | "private"; host: string | null }>(
    "SELECT key, visibility, host FROM projects WHERE id = ?",
    projectId,
  );
  if (!project) throw new Reject("not_found", `project ${projectId} not found`);
  const roleRow = db.first<{ value: string }>("SELECT value FROM meta WHERE key = 'role'");
  if ((roleRow?.value ?? "workspace") === "workspace" && project.host !== null) {
    throw new Reject("moved", `project ${projectId} is hosted by ${project.host}`);
  }
  const inProject =
    project.visibility === "private" &&
    db.first("SELECT 1 AS x FROM project_members WHERE project_id = ? AND user_id = ?", projectId, actor.userId) !==
      undefined;
  const canSee = canSeeProject(
    { userId: actor.userId, role },
    project,
    new Set(inProject ? [actor.userId] : []),
  );

  const changes: LoggedChange[] = [];
  const created: Created[] = [];
  const notify: NotifyEvent[] = [];
  const removedAttachments: RemovedAttachment[] = [];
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
    if (!allowed(role, op.kind) || !canSee) throw new Reject("forbidden", `${at}: not allowed`);

    switch (op.kind) {
      case "issue.create": {
        if (op.projectId !== projectId) throw new Reject("invalid", `${at}: project differs from the transaction's`);
        const existing = db.first<{ project_id: string }>("SELECT project_id FROM issues WHERE id = ?", op.issueId);
        if (existing && existing.project_id !== projectId) {
          throw new Reject("invalid", `${at}: issue ${op.issueId} is in another project`);
        }
        if (op.stateId !== undefined) checkState(db, at, op.stateId, projectId);
        if (op.assigneeId != null) checkMember(db, at, op.assigneeId, "assignee");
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
          sortOrder: null,
          deletedAt: null,
          deletedBy: null,
          archivedAt: null,
        };
        // No `activity` row: the issue page's "created the issue" line comes from createdAt and creatorId.
        insertEntity(db, "issue", issue);
        changes.push(logInsert(db, tx.id, actor, "issue", issue, now));
        created.push({ issueId: issue.id, key: formatIssueKey(project.key, issue.number) });
        if (issue.assigneeId !== null) notify.push({ kind: "assigned", issueId: issue.id, projectId, assigneeId: issue.assigneeId });
        break;
      }
      case "issue.update": {
        const issue = db.first<IssueFieldsRow & { deleted_at: number | null }>(
          "SELECT project_id, title, description, state_id, assignee_id, priority, deleted_at FROM issues WHERE id = ?",
          op.issueId,
        );
        if (!issue) throw new Reject("not_found", `${at}: issue ${op.issueId} not found`);
        if (issue.project_id !== projectId) throw new Reject("invalid", `${at}: issue ${op.issueId} is in another project`);
        if (issue.deleted_at !== null) throw new Reject("invalid", `${at}: issue ${op.issueId} is in the Trash`);
        const patch: IssuePatch = {};
        for (const f of PATCH_FIELDS) {
          if (op.patch[f] !== undefined) Object.assign(patch, { [f]: op.patch[f] });
        }
        const sortOrder = op.patch.sortOrder;
        if (Object.keys(patch).length === 0 && sortOrder === undefined) throw new Reject("invalid", `${at}: patch sets no field`);
        if (patch.stateId !== undefined) checkState(db, at, patch.stateId, projectId);
        if (patch.assigneeId != null) checkMember(db, at, patch.assigneeId, "assignee");

        // (5) Only the patched fields: concurrent edits to other fields survive. `sortOrder` (Task 2.5) is a
        // placement, not an edit: alone it leaves `updated_at` as it was (a drag never reorders "updated"
        // lists), and it never writes an `activity` row.
        const edited = Object.keys(patch).length > 0;
        const data: Partial<Issue> = {
          ...patch,
          ...(sortOrder !== undefined ? { sortOrder } : {}),
          ...(edited ? { updatedAt: now } : {}),
        };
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
        // Only a value that changed notifies (a bulk assign skips the issues already assigned).
        if (patch.assigneeId != null && patch.assigneeId !== issue.assignee_id) {
          notify.push({ kind: "assigned", issueId: op.issueId, projectId, assigneeId: patch.assigneeId });
        }
        if (patch.stateId !== undefined && patch.stateId !== issue.state_id) notify.push({ kind: "state_changed", issueId: op.issueId, projectId });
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
        notify.push({ kind: "commented", issueId: op.issueId, projectId, commentId: op.commentId, body: op.body });
        break;
      }
      case "comment.update": {
        const comment = db.first<{ project_id: string; issue_id: string; author_id: string }>(
          "SELECT project_id, issue_id, author_id FROM comments WHERE id = ?",
          op.commentId,
        );
        if (!comment) throw new Reject("not_found", `${at}: comment ${op.commentId} not found`);
        if (comment.project_id !== projectId) throw new Reject("invalid", `${at}: comment ${op.commentId} is in another project`);
        checkIssue(db, at, comment.issue_id, projectId);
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
      case "attachment.add": {
        if (options.attachments !== true) throw new Reject("invalid", `${at}: attachments are off (this deployment has no R2)`);
        checkIssue(db, at, op.issueId, projectId);
        if (db.first("SELECT 1 AS x FROM attachments WHERE id = ?", op.attachmentId)) {
          throw new Reject("conflict", `${at}: attachment ${op.attachmentId} already exists`);
        }
        // The issue's `updated_at` is not touched (4 rows, decision 0003).
        const attachment: Attachment = {
          id: op.attachmentId,
          issueId: op.issueId,
          projectId,
          name: op.name,
          contentType: op.contentType,
          size: op.size,
          uploaderId: actor.userId,
          createdAt: now,
          removedAt: null,
        };
        insertEntity(db, "attachment", attachment);
        changes.push(logInsert(db, tx.id, actor, "attachment", attachment, now));
        break;
      }
      case "attachment.remove": {
        const attachment = db.first<{ project_id: string; issue_id: string; uploader_id: string; size: number; removed_at: number | null }>(
          "SELECT project_id, issue_id, uploader_id, size, removed_at FROM attachments WHERE id = ?",
          op.attachmentId,
        );
        if (!attachment) throw new Reject("not_found", `${at}: attachment ${op.attachmentId} not found`);
        if (attachment.project_id !== projectId) throw new Reject("invalid", `${at}: attachment ${op.attachmentId} is in another project`);
        checkIssue(db, at, attachment.issue_id, projectId);
        if (!canRemoveAttachment({ userId: actor.userId, role }, { uploaderId: attachment.uploader_id })) {
          throw new Reject("forbidden", `${at}: only its uploader or a member who may edit the issue removes an attachment`);
        }
        if (attachment.removed_at !== null) break; // already removed: a no-op
        // Soft (Global Constraints): the logged update hides it on every client; the object goes after the commit.
        const data: Partial<Attachment> = { removedAt: now };
        db.all("UPDATE attachments SET removed_at = ? WHERE id = ?", now, op.attachmentId);
        changes.push(
          appendChange(db, { txId: tx.id, actor, entity: "attachment", entityId: op.attachmentId, projectId, action: "update", data }, now),
        );
        removedAttachments.push({ id: op.attachmentId, size: attachment.size });
        break;
      }
      case "issue.delete": {
        // Soft (Task 3.8): an ordinary update under the issue's project. The row, its key and its children stay;
        // every client keeps it and shows it only in the Trash. A deleted issue again: `checkIssue` refuses it.
        checkIssue(db, at, op.issueId, projectId);
        const data: Partial<Issue> = { deletedAt: now, deletedBy: actor.userId, updatedAt: now };
        updateRow(db, "issue", data, op.issueId);
        changes.push(appendChange(db, { txId: tx.id, actor, entity: "issue", entityId: op.issueId, projectId, action: "update", data }, now));
        record(op.issueId, "deletedAt", "null", JSON.stringify(now));
        break;
      }
      case "issue.restore": {
        // The one op a deleted issue takes. A live issue: a no-op (an Undo that raced a failed delete).
        const issue = checkIssue(db, at, op.issueId, projectId, { deleted: true });
        if (issue.deleted_at === null) break;
        const data: Partial<Issue> = { deletedAt: null, deletedBy: null, updatedAt: now };
        updateRow(db, "issue", data, op.issueId);
        changes.push(appendChange(db, { txId: tx.id, actor, entity: "issue", entityId: op.issueId, projectId, action: "update", data }, now));
        record(op.issueId, "deletedAt", JSON.stringify(issue.deleted_at), "null");
        break;
      }
      case "issue.archive": {
        const issue = checkIssue(db, at, op.issueId, projectId);
        if ((issue.archived_at !== null) === op.archived) break; // already so: a no-op
        const archivedAt = op.archived ? now : null;
        const data: Partial<Issue> = { archivedAt, updatedAt: now };
        updateRow(db, "issue", data, op.issueId);
        changes.push(appendChange(db, { txId: tx.id, actor, entity: "issue", entityId: op.issueId, projectId, action: "update", data }, now));
        record(op.issueId, "archivedAt", JSON.stringify(issue.archived_at), JSON.stringify(archivedAt));
        break;
      }
      default:
        throw new Reject("invalid", `${at}: not a project-scope op`);
    }
  });
  return { changes, created, invitersDemoted: [], notify, read: [], removedAttachments };
}

/** `UPDATE <table> SET <fields> WHERE id = ?` for an entity keyed by `id`. */
function updateRow<E extends "issue" | "label" | "comment" | "project" | "saved_search">(db: CountingSql, entity: E, fields: Partial<EntityRows[E]>, id: string): void {
  const cols = entityToRow(entity, fields);
  db.all(
    `UPDATE ${ENTITY_TABLE[entity]} SET ${Object.keys(cols)
      .map((c) => `${c} = ?`)
      .join(", ")} WHERE id = ?`,
    ...Object.values(cols),
    id,
  );
}

/**
 * The issue exists, is in the transaction's project and is not in the Trash: a deleted issue takes no op but
 * `issue.restore`, which passes `deleted: true` (Task 3.8). Returns its deletion and archive times.
 */
function checkIssue(
  db: CountingSql,
  at: string,
  issueId: string,
  projectId: string,
  opts: { deleted?: boolean } = {},
): { deleted_at: number | null; archived_at: number | null } {
  const issue = db.first<{ project_id: string; deleted_at: number | null; archived_at: number | null }>(
    "SELECT project_id, deleted_at, archived_at FROM issues WHERE id = ?",
    issueId,
  );
  if (!issue) throw new Reject("not_found", `${at}: issue ${issueId} not found`);
  if (issue.project_id !== projectId) throw new Reject("invalid", `${at}: issue ${issueId} is in another project`);
  if (issue.deleted_at !== null && opts.deleted !== true) throw new Reject("invalid", `${at}: issue ${issueId} is in the Trash`);
  return issue;
}

function checkState(db: CountingSql, at: string, stateId: string, projectId: string): void {
  const state = db.first<{ project_id: string }>("SELECT project_id FROM workflow_states WHERE id = ?", stateId);
  if (state?.project_id !== projectId) throw new Reject("invalid", `${at}: state ${stateId} is not in this project`);
}

/** `userId` is a workspace member. `what` names them in the message (`assignee`). */
function checkMember(db: CountingSql, at: string, userId: string, what = "user"): void {
  if (!db.first("SELECT 1 AS x FROM members WHERE user_id = ?", userId)) {
    throw new Reject("invalid", `${at}: ${what} ${userId} is not a member`);
  }
}

/**
 * The saved search the caller may change, as stored: their own, or someone else's shared one when `manager` is the
 * caller's role and it is an owner's or admin's (they may unshare or delete any shared view, so a removed member's
 * views never stay in everyone's sidebar; ruling M2, Task 3.7). Someone else's private search reads as not found
 * (that it exists is private too); someone else's shared one is otherwise forbidden.
 */
function ownSavedSearch(db: CountingSql, at: string, id: string, userId: string, manager: Role | null = null): SavedSearch {
  const row = db.first<{ id: string; owner_id: string; name: string; query: string; shared: number; created_at: number }>(
    "SELECT id, owner_id, name, query, shared, created_at FROM saved_searches WHERE id = ?",
    id,
  );
  if (!row || (row.owner_id !== userId && row.shared !== 1)) throw new Reject("not_found", `${at}: saved search ${id} not found`);
  const manages = manager !== null && can(manager, "member.manage");
  if (row.owner_id !== userId && !manages) {
    throw new Reject("forbidden", `${at}: only its owner changes a saved search; an owner or admin may unshare or delete a shared one`);
  }
  return { id: row.id, ownerId: row.owner_id, name: row.name, query: row.query, shared: row.shared === 1, createdAt: row.created_at };
}

/** Whether a role may invite (and so has links to revoke when it is taken away). */
const MANAGES_MEMBERS = (role: Role): boolean => can(role, "member.manage");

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
