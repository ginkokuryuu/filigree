// The client's local store (decision 0001). Reference design: Replicache's client side, ideas only.
// It keeps the confirmed server rows and an ordered queue of pending transactions. The visible maps
// are the confirmed rows with the pending ops replayed over them, rebuilt only for the entities a
// change touches. The server's result always wins: once a transaction is acknowledged and its
// changes are applied, it leaves the queue, which covers both rejects and server-assigned keys.
import {
  formatIssueKey,
  type Issue,
  type Member,
  type Project,
  type ProjectMember,
  type WorkflowState,
} from "@filigree/domain";
import type {
  AckMessage,
  Change,
  EntityName,
  ObjectName,
  Op,
  SnapshotPage,
  SyncId,
  Transaction,
  TxId,
} from "@filigree/sync";
import { action, makeObservable, observable, observableRef, runInAction, type ObservableMap } from "mobx";
import type { PendingSnapshot, Persistence, StoreDelta, StoredEntity } from "./persist";

/** An issue as the UI sees it. `number` and `key` are null until the server assigns them (`<KEY>-?`). */
export type IssueView = Omit<Issue, "number"> & { number: number | null; key: string | null; pending: boolean };

type VisibleRows = {
  project: Project;
  issue: IssueView;
  member: Member;
  workflow_state: WorkflowState;
  project_member: ProjectMember;
};

type Row = Record<string, unknown>;

/** A confirmed row and the sync object it came from (what `clearObject` and `dropProject` select by). */
interface ConfirmedRow {
  object: ObjectName;
  row: Row;
}

interface PendingTx {
  tx: Transaction;
  /** When it was applied locally (or reloaded): the optimistic `createdAt` / `updatedAt`. */
  at: number;
  /** Set by `confirm`; the transaction leaves the queue once its changes are applied. */
  ack: AckMessage | null;
}

/** Rebuild order: projects before issues (keys), workflow states before issues (default state). */
const ENTITIES: readonly EntityName[] = ["member", "project", "project_member", "workflow_state", "issue"];
const PROJECT_ENTITIES: readonly EntityName[] = ["project", "project_member", "workflow_state", "issue"];

type EntitySets = Record<EntityName, Set<string>>;
const entitySets = (): EntitySets => ({
  member: new Set(),
  project: new Set(),
  project_member: new Set(),
  workflow_state: new Set(),
  issue: new Set(),
});

/** Entity identity (1.2): `userId` for a member, `<projectId>\u0000<userId>` for a project member, else `id`. */
function identityOf(entity: EntityName, row: Row): string {
  switch (entity) {
    case "member":
      return String(row.userId);
    case "project_member":
      return `${String(row.projectId)}\u0000${String(row.userId)}`;
    default:
      return String(row.id);
  }
}

/**
 * The project a row belongs to, as `Change.projectId` names it: a project's own id, the `projectId`
 * of another project entity, null for a workspace entity (a member).
 */
export function projectOfRow(entity: EntityName, row: Row): string | null {
  if (!PROJECT_ENTITIES.includes(entity)) return null;
  return String(entity === "project" ? row.id : row.projectId);
}
const projectOf = projectOfRow;

/** The entities an op writes. */
function targetsOf(op: Op): [EntityName, string][] {
  switch (op.kind) {
    case "issue.create":
    case "issue.update":
      return [["issue", op.issueId]];
  }
}

/** `WEB-7` → 7. */
function numberOfKey(key: string): number | null {
  const n = Number(key.slice(key.lastIndexOf("-") + 1));
  return Number.isInteger(n) ? n : null;
}

function without<T>(record: Record<string, T>, key: string): Record<string, T> {
  const copy = { ...record };
  delete copy[key];
  return copy;
}

function reportWriteError(e: unknown): void {
  console.error("filigree: local store write failed", e);
}

/** What one store call changed: confirmed rows to persist, visible rows to rebuild, cursors, outbox. */
class Pass {
  readonly dirty = entitySets();
  readonly touched = entitySets();
  readonly lastSyncIds: Record<ObjectName, SyncId | null> = {};
  readonly loadedProjects: Record<ObjectName, string[] | null> = {};
  readonly pendingSnapshots: Record<ObjectName, PendingSnapshot | null> = {};
  /** Outbox writes, one transaction each (every tab shares the outbox). */
  readonly outboxPut: Transaction[] = [];
  readonly outboxDelete: TxId[] = [];

  touch(entity: EntityName, id: string): void {
    this.touched[entity].add(id);
  }

  touchTx(p: PendingTx): void {
    for (const op of p.tx.ops) for (const [entity, id] of targetsOf(op)) this.touch(entity, id);
  }
}

export interface WorkspaceStoreOptions {
  /** The signed-in user: the `creatorId` of an optimistic create. */
  userId?: string;
}

export class WorkspaceStore {
  private cursors: Record<ObjectName, SyncId> = {};
  private loaded: Record<ObjectName, string[]> = {};
  private pendingSnapshot: PendingSnapshot | null = null;
  private pending: PendingTx[] = [];
  /**
   * Unacknowledged transactions this tab knows are in the IndexedDB outbox: adopted from it at load,
   * or written by this tab and confirmed. Only these can be missing because another tab settled them.
   */
  private readonly persisted = new Set<TxId>();
  /** Outbox writes in flight. */
  private readonly writing = new Set<TxId>();
  private readonly confirmed: Record<EntityName, Map<string, ConfirmedRow>> = {
    member: new Map(),
    project: new Map(),
    project_member: new Map(),
    workflow_state: new Map(),
    issue: new Map(),
  };
  // Shallow: rows are replaced whole, never mutated, so they stay plain (and cloneable) objects.
  private readonly visible: { [E in EntityName]: ObservableMap<string, VisibleRows[E]> } = {
    member: observable.map(undefined, { deep: false }),
    project: observable.map(undefined, { deep: false }),
    project_member: observable.map(undefined, { deep: false }),
    workflow_state: observable.map(undefined, { deep: false }),
    issue: observable.map(undefined, { deep: false }),
  };
  private readonly userId: string;

  constructor(
    private readonly persistence: Persistence,
    options: WorkspaceStoreOptions = {},
  ) {
    this.userId = options.userId ?? "";
    makeObservable<WorkspaceStore, "cursors" | "loaded">(this, {
      cursors: observableRef,
      loaded: observableRef,
      loadSnapshotPage: action,
      loadBackfillPage: action,
      markProjectsLoaded: action,
      dropProject: action,
      clearProjects: action,
      applyChanges: action,
      advanceCursor: action,
      applyLocal: action,
      confirm: action,
      rollback: action,
      clearObject: action,
    });
  }

  /** The sync cursor of each object (decision 0004 rule 4). */
  get lastSyncIds(): Readonly<Record<ObjectName, SyncId>> {
    return this.cursors;
  }

  /** The projects whose rows are fully loaded, per object. */
  get loadedProjects(): Readonly<Record<ObjectName, readonly string[]>> {
    return this.loaded;
  }

  get issues(): ReadonlyMap<string, IssueView> {
    return this.visible.issue;
  }
  get projects(): ReadonlyMap<string, Project> {
    return this.visible.project;
  }
  get members(): ReadonlyMap<string, Member> {
    return this.visible.member;
  }
  get projectMembers(): ReadonlyMap<string, ProjectMember> {
    return this.visible.project_member;
  }
  get workflowStates(): ReadonlyMap<string, WorkflowState> {
    return this.visible.workflow_state;
  }

  /** Restores the persisted state. Call once, before anything else. */
  async load(): Promise<void> {
    const state = await this.persistence.load();
    if (state === null) return;
    runInAction(() => {
      const pass = new Pass();
      for (const e of state.entities) {
        this.confirmed[e.entity].set(e.id, { object: e.object, row: e.row });
        pass.touch(e.entity, e.id);
      }
      this.cursors = state.lastSyncIds;
      this.loaded = state.loadedProjects;
      // At most one is stored: page 1 of a snapshot deletes the previous one.
      this.pendingSnapshot = Object.values(state.pendingSnapshots)[0] ?? null;
      // Every tab's unacknowledged transactions: this tab adopts them all. What makes resending them
      // safe is `reconcileOutbox` at `caught-up`, which drops those another tab settled meanwhile
      // (the object replays an applied ID with its original ack, but evaluates a rejected one again).
      const at = Date.now();
      this.pending = state.outbox.map((tx) => ({ tx, at, ack: null }));
      for (const tx of state.outbox) this.persisted.add(tx.id);
      for (const p of this.pending) pass.touchTx(p);
      this.rebuild(pass.touched);
    });
  }

  /**
   * One page of the full snapshot (1.8). Page 1 (it names the object) replaces that object's rows
   * and is held as the pending snapshot; the cursor and `loadedProjects` are set only by the last
   * page (`nextCursor === null`), so an interrupted snapshot restarts from page 1 on the next start.
   */
  loadSnapshotPage(page: SnapshotPage): void {
    const pass = new Pass();
    if (page.object !== null) {
      if (page.syncId === null) throw new Error("snapshot page 1 has no syncId");
      const previous = this.pendingSnapshot;
      if (previous !== null && previous.object !== page.object) pass.pendingSnapshots[previous.object] = null;
      this.clearObjectIn(pass, page.object);
      this.pendingSnapshot = { object: page.object, syncId: page.syncId, projectIds: [] };
    }
    const snapshot = this.pendingSnapshot;
    if (snapshot === null) throw new Error("snapshot page without its first page");

    const projectIds = [...snapshot.projectIds];
    for (const group of page.entities) {
      for (const row of group.rows) {
        this.putRow(pass, snapshot.object, group.entity, identityOf(group.entity, row), { ...row });
        if (group.entity === "project") projectIds.push(identityOf("project", row));
      }
    }

    if (page.nextCursor === null) {
      this.pendingSnapshot = null;
      pass.pendingSnapshots[snapshot.object] = null;
      this.setCursor(pass, snapshot.object, snapshot.syncId);
      this.setLoaded(pass, snapshot.object, projectIds);
      this.retireApplied(pass);
    } else {
      this.pendingSnapshot = { ...snapshot, projectIds };
      pass.pendingSnapshots[snapshot.object] = this.pendingSnapshot;
    }
    this.finish(pass);
  }

  /** Rows of a `?projects=` backfill page. Never touches `lastSyncIds` or `loadedProjects`. */
  loadBackfillPage(object: ObjectName, page: SnapshotPage): void {
    const pass = new Pass();
    for (const group of page.entities) {
      for (const row of group.rows) this.putRow(pass, object, group.entity, identityOf(group.entity, row), { ...row });
    }
    this.finish(pass);
  }

  markProjectsLoaded(object: ObjectName, projectIds: string[]): void {
    const pass = new Pass();
    const current = this.loaded[object] ?? [];
    this.setLoaded(pass, object, [...current, ...projectIds.filter((id) => !current.includes(id))]);
    this.finish(pass);
  }

  /**
   * The project left this user's view: removes its rows (issues, project members, workflow states
   * and the project) and its pending transactions, which the server would reject `forbidden`.
   */
  dropProject(object: ObjectName, projectId: string): void {
    const pass = new Pass();
    this.removeProjectRows(pass, object, new Set([projectId]));
    this.pending = this.pending.filter((p) => {
      if (p.tx.projectId !== projectId) return true;
      pass.touchTx(p);
      if (p.ack === null) pass.outboxDelete.push(p.tx.id);
      return false;
    });
    const loaded = this.loaded[object];
    if (loaded !== undefined) this.setLoaded(pass, object, loaded.filter((id) => id !== projectId));
    this.finish(pass);
  }

  /**
   * Removes the confirmed rows of these projects that `object` owns (issues, project members,
   * workflow states and the project), so a restarted backfill drops rows that left a project between
   * its attempts. Pending transactions, the outbox and `loadedProjects` are left alone.
   */
  clearProjects(object: ObjectName, projectIds: readonly string[]): void {
    const pass = new Pass();
    this.removeProjectRows(pass, object, new Set(projectIds));
    this.finish(pass);
  }

  /** The projects `object` holds any confirmed row or pending transaction of. */
  projectsHeld(object: ObjectName): Set<string> {
    const ids = new Set<string>();
    for (const entity of PROJECT_ENTITIES) {
      for (const c of this.confirmed[entity].values()) {
        if (c.object === object) ids.add(projectOf(entity, c.row)!);
      }
    }
    for (const p of this.pending) if (p.tx.projectId !== null) ids.add(p.tx.projectId);
    return ids;
  }

  /**
   * Server changes from `object`, in order. Decision 0004 rule 10: an `update` or `delete` applies
   * only when the change's `projectId` equals the stored row's; an `insert` upserts (and so moves an
   * entity to its new project).
   *
   * Throws while `object` has an unfinished snapshot: the cursor must never pass a snapshot that has
   * not set it yet. The sync client sends `hello` only after the last page, so it never calls this then.
   */
  applyChanges(object: ObjectName, changes: Change[]): void {
    this.refuseDuringSnapshot(object);
    if (changes.length === 0) return;
    const pass = new Pass();
    let upTo = this.cursors[object] ?? 0;
    for (const c of changes) {
      const current = this.confirmed[c.entity].get(c.entityId);
      if (c.action === "insert") {
        this.putRow(pass, object, c.entity, c.entityId, { ...c.data });
      } else if (current !== undefined && projectOf(c.entity, current.row) === c.projectId) {
        if (c.action === "update") this.putRow(pass, current.object, c.entity, c.entityId, { ...current.row, ...c.data });
        else this.removeRow(pass, c.entity, c.entityId);
      }
      upTo = Math.max(upTo, c.syncId);
    }
    this.setCursor(pass, object, upTo);
    this.retireApplied(pass);
    this.finish(pass);
  }

  /**
   * Moves `lastSyncIds[object]` forward without rows: a catch-up batch with `upTo` whose changes
   * were all filtered out or buffered, or `caught-up`. Never moves it back. Persisted on the same
   * debounce as rows, so never ahead of them. Throws while `object` has an unfinished snapshot or no
   * cursor yet (a cursor without its snapshot would skip the snapshot on the next start).
   */
  advanceCursor(object: ObjectName, syncId: SyncId): void {
    this.refuseDuringSnapshot(object);
    const current = this.cursors[object];
    if (current === undefined) throw new Error(`no cursor for ${object}: its snapshot is not loaded`);
    if (syncId <= current) return;
    const pass = new Pass();
    this.setCursor(pass, object, syncId);
    this.retireApplied(pass);
    this.finish(pass);
  }

  /** Queues a local transaction, shows its effect at once and writes the outbox without the debounce. */
  applyLocal(tx: Transaction): void {
    if (this.pending.some((p) => p.tx.id === tx.id)) throw new Error(`transaction ${tx.id} is already pending`);
    const pass = new Pass();
    const p: PendingTx = { tx, at: Date.now(), ack: null };
    this.pending.push(p);
    pass.touchTx(p);
    pass.outboxPut.push(tx);
    this.finish(pass);
  }

  /**
   * The server applied the transaction. It leaves the outbox now, and the queue once the store has
   * applied changes up to `ack.syncId`; until then it stays visible, with the keys the ack assigned.
   */
  confirm(ack: AckMessage): void {
    const p = this.pending.find((x) => x.tx.id === ack.txId);
    if (p === undefined || p.ack !== null) return;
    const pass = new Pass();
    p.ack = ack;
    pass.touchTx(p);
    pass.outboxDelete.push(p.tx.id);
    this.retireApplied(pass);
    this.finish(pass);
  }

  /** The server rejected the transaction: drop it and show the confirmed rows it covered. */
  rollback(txId: TxId): void {
    const i = this.pending.findIndex((p) => p.tx.id === txId);
    if (i < 0) return;
    const pass = new Pass();
    const [p] = this.pending.splice(i, 1);
    pass.touchTx(p!);
    if (p!.ack === null) pass.outboxDelete.push(txId);
    this.finish(pass);
  }

  /** For `resnapshot`: clears only the rows `object` owns, its cursor and its `loadedProjects`. */
  clearObject(object: ObjectName): void {
    const pass = new Pass();
    this.clearObjectIn(pass, object);
    this.finish(pass);
  }

  /**
   * Drops the unacknowledged transactions that another tab settled: every tab adopts the shared
   * outbox, and the tab that gets a transaction's ack or reject deletes it there. A transaction this
   * tab knew was in the outbox when the read starts, and that is missing from it, is dropped and its
   * entities rebuilt from the confirmed rows, with no reject reported (the sync client calls this at
   * `caught-up`). A transaction whose own outbox write failed is never dropped: no other tab can
   * have it, so it stays pending (and is resent), and its write is retried here. Transactions
   * applied while the read runs are kept.
   */
  async reconcileOutbox(): Promise<void> {
    const unacked = this.pendingTransactions();
    for (const tx of unacked) if (!this.persisted.has(tx.id) && !this.writing.has(tx.id)) this.writeOutbox(tx);
    const candidates = new Set(unacked.filter((tx) => this.persisted.has(tx.id)).map((tx) => tx.id));
    if (candidates.size === 0) return;
    const persisted = new Set((await this.persistence.loadOutbox()).map((tx) => tx.id));
    runInAction(() => {
      const pass = new Pass();
      this.pending = this.pending.filter((p) => {
        if (p.ack !== null || !candidates.has(p.tx.id) || persisted.has(p.tx.id)) return true;
        pass.touchTx(p);
        this.persisted.delete(p.tx.id);
        return false;
      });
      this.finish(pass);
    });
  }

  /** Unacknowledged transactions, oldest first; each carries its `projectId` scope. */
  pendingTransactions(): Transaction[] {
    return this.pending.filter((p) => p.ack === null).map((p) => p.tx);
  }

  // --- confirmed state ---

  private putRow(pass: Pass, object: ObjectName, entity: EntityName, id: string, row: Row): void {
    this.confirmed[entity].set(id, { object, row });
    pass.dirty[entity].add(id);
    pass.touch(entity, id);
  }

  private removeRow(pass: Pass, entity: EntityName, id: string): void {
    if (!this.confirmed[entity].delete(id)) return;
    pass.dirty[entity].add(id);
    pass.touch(entity, id);
  }

  private removeProjectRows(pass: Pass, object: ObjectName, projectIds: ReadonlySet<string>): void {
    for (const entity of PROJECT_ENTITIES) {
      for (const [id, c] of this.confirmed[entity]) {
        if (c.object === object && projectIds.has(projectOf(entity, c.row)!)) this.removeRow(pass, entity, id);
      }
    }
  }

  private clearObjectIn(pass: Pass, object: ObjectName): void {
    for (const entity of ENTITIES) {
      for (const [id, c] of this.confirmed[entity]) if (c.object === object) this.removeRow(pass, entity, id);
    }
    if (Object.hasOwn(this.cursors, object)) this.cursors = without(this.cursors, object);
    if (Object.hasOwn(this.loaded, object)) this.loaded = without(this.loaded, object);
    pass.lastSyncIds[object] = null;
    pass.loadedProjects[object] = null;
    if (this.pendingSnapshot?.object === object) {
      this.pendingSnapshot = null;
      pass.pendingSnapshots[object] = null;
    }
  }

  private refuseDuringSnapshot(object: ObjectName): void {
    if (this.pendingSnapshot?.object === object) {
      throw new Error(`${object} has an unfinished snapshot: its changes cannot be applied yet`);
    }
  }

  private setCursor(pass: Pass, object: ObjectName, syncId: SyncId): void {
    if (this.cursors[object] !== syncId) this.cursors = { ...this.cursors, [object]: syncId };
    pass.lastSyncIds[object] = syncId;
  }

  private setLoaded(pass: Pass, object: ObjectName, projectIds: string[]): void {
    this.loaded = { ...this.loaded, [object]: projectIds };
    pass.loadedProjects[object] = projectIds;
  }

  /**
   * Drops acknowledged transactions whose changes the confirmed rows now hold. Phase 1 has one
   * object per workspace, so any cursor at or past the ack's syncId means that object's; Phase 4's
   * project objects must match the ack to its own object here.
   */
  private retireApplied(pass: Pass): void {
    const cursors = Object.values(this.cursors);
    this.pending = this.pending.filter((p) => {
      const ack = p.ack;
      if (ack === null || !cursors.some((s) => s >= ack.syncId)) return true;
      pass.touchTx(p);
      return false;
    });
  }

  // --- visible state ---

  /** Rebuilds each touched entity from its confirmed row plus the pending ops that touch it. */
  private rebuild(touched: EntitySets): void {
    /** Projects whose key changed (or that appeared or went): their issues' keys change too. */
    const rekeyed = new Set<string>();
    for (const entity of ENTITIES) {
      if (entity === "issue") {
        if (rekeyed.size > 0) {
          for (const issue of this.visible.issue.values()) if (rekeyed.has(issue.projectId)) touched.issue.add(issue.id);
        }
        for (const id of touched.issue) this.rebuildIssue(id);
      } else {
        for (const id of touched[entity]) this.rebuildRow(entity, id, rekeyed);
      }
    }
  }

  private rebuildRow(entity: Exclude<EntityName, "issue">, id: string, rekeyed: Set<string>): void {
    const { row } = this.replay(entity, id);
    const map = this.visible[entity] as unknown as ObservableMap<string, Row>;
    if (entity === "project" && map.get(id)?.key !== row?.key) rekeyed.add(id);
    if (row === undefined) map.delete(id);
    else map.set(id, row);
  }

  private rebuildIssue(id: string): void {
    const { row, pending } = this.replay("issue", id);
    if (row === undefined) {
      this.visible.issue.delete(id);
      return;
    }
    const issue = row as unknown as Omit<Issue, "number"> & { number: number | null };
    const project = this.visible.project.get(issue.projectId);
    const key = issue.number !== null && project !== undefined ? formatIssueKey(project.key, issue.number) : null;
    this.visible.issue.set(id, { ...issue, key, pending });
  }

  /** `pending`: an unacknowledged transaction changed the row. */
  private replay(entity: EntityName, id: string): { row: Row | undefined; pending: boolean } {
    let row = this.confirmed[entity].get(id)?.row;
    let pending = false;
    for (const p of this.pending) {
      for (const op of p.tx.ops) {
        if (!targetsOf(op).some(([e, i]) => e === entity && i === id)) continue;
        const next = this.applyOp(row, op, p);
        if (next !== row && p.ack === null) pending = true;
        row = next;
      }
    }
    return { row, pending };
  }

  /** One op over a row, as the server would apply it. Returns `row` itself when the op does nothing. */
  private applyOp(row: Row | undefined, op: Op, p: PendingTx): Row | undefined {
    switch (op.kind) {
      case "issue.create": {
        // The server's row for this create has arrived: it wins.
        if (row !== undefined) return row;
        const key = p.ack?.created?.find((c) => c.issueId === op.issueId)?.key;
        const issue: Omit<Issue, "number"> & { number: number | null } = {
          id: op.issueId,
          projectId: op.projectId,
          number: key === undefined ? null : numberOfKey(key),
          title: op.title,
          description: op.description ?? "",
          stateId: op.stateId ?? this.defaultStateId(op.projectId),
          assigneeId: op.assigneeId ?? null,
          creatorId: this.userId,
          createdAt: p.at,
          updatedAt: p.at,
        };
        return issue;
      }
      case "issue.update": {
        // The server rejects an update to an issue that is not in the transaction's project.
        if (row === undefined || row.projectId !== p.tx.projectId) return row;
        const patch: Row = {};
        for (const [field, value] of Object.entries(op.patch)) if (value !== undefined) patch[field] = value;
        return { ...row, ...patch, updatedAt: p.at };
      }
    }
  }

  /** The server's default: the project's first `unstarted` state by position. */
  private defaultStateId(projectId: string): string {
    let best: WorkflowState | undefined;
    for (const s of this.visible.workflow_state.values()) {
      if (s.projectId === projectId && s.category === "unstarted" && (best === undefined || s.position < best.position)) {
        best = s;
      }
    }
    return best?.id ?? "";
  }

  // --- persistence ---

  /** Rebuilds the visible rows, then queues the confirmed rows and cursors (debounced) and writes the outbox (now). */
  private finish(pass: Pass): void {
    this.rebuild(pass.touched);

    const put: StoredEntity[] = [];
    const del: [EntityName, string][] = [];
    for (const entity of ENTITIES) {
      for (const id of pass.dirty[entity]) {
        const c = this.confirmed[entity].get(id);
        if (c === undefined) del.push([entity, id]);
        else put.push({ entity, id, object: c.object, row: c.row });
      }
    }
    const delta: StoreDelta = {};
    if (put.length > 0) delta.put = put;
    if (del.length > 0) delta.delete = del;
    if (Object.keys(pass.lastSyncIds).length > 0) delta.lastSyncIds = pass.lastSyncIds;
    if (Object.keys(pass.loadedProjects).length > 0) delta.loadedProjects = pass.loadedProjects;
    if (Object.keys(pass.pendingSnapshots).length > 0) delta.pendingSnapshots = pass.pendingSnapshots;
    if (Object.keys(delta).length > 0) this.persistence.save(delta).catch(reportWriteError);

    for (const tx of pass.outboxPut) this.writeOutbox(tx);
    if (pass.outboxDelete.length > 0) {
      for (const id of pass.outboxDelete) this.persisted.delete(id);
      this.persistence.deleteOutbox(pass.outboxDelete).catch(reportWriteError);
    }
  }

  /** Adds `tx` to the IndexedDB outbox and, once that commits, records it as persisted (if still unacked). */
  private writeOutbox(tx: Transaction): void {
    this.writing.add(tx.id);
    this.persistence
      .putOutbox(tx)
      .then(() => {
        if (this.pending.some((p) => p.tx.id === tx.id && p.ack === null)) this.persisted.add(tx.id);
      }, reportWriteError)
      .finally(() => this.writing.delete(tx.id));
  }
}
