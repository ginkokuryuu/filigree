// The client's local store (decision 0001). Reference design: Replicache's client side, ideas only.
// It keeps the confirmed server rows and an ordered queue of pending transactions. The visible maps
// are the confirmed rows with the pending ops replayed over them, rebuilt only for the entities a
// change touches. The server's result always wins: once a transaction is acknowledged and its
// changes are applied, it leaves the queue, which covers both rejects and server-assigned keys.
import {
  formatIssueKey,
  type Activity,
  type ActivityField,
  type Attachment,
  type Comment,
  type Issue,
  type IssueLabel,
  type Label,
  type Member,
  type Project,
  type ProjectMember,
  type SavedSearch,
  type WorkflowState,
} from "@filigree/domain";
import type {
  AckMessage,
  Change,
  EntityName,
  Notification,
  NotificationKey,
  NotificationPage,
  ObjectName,
  Op,
  SnapshotPage,
  SyncId,
  Transaction,
  TxId,
} from "@filigree/sync";
import { createTokenCache, type TokenCache } from "@filigree/query";
import { action, computed, makeObservable, observable, observableRef, runInAction, type ObservableMap, type ObservableSet } from "mobx";
import { computeStateLooks, type StateLook } from "@/lib/state-look";
import type { PendingSnapshot, Persistence, StoreDelta, StoredEntity } from "./persist";

/** An issue as the UI sees it. `number` and `key` are null until the server assigns them (`<KEY>-?`). */
export type IssueView = Omit<Issue, "number"> & { number: number | null; key: string | null; pending: boolean };

type VisibleRows = {
  project: Project;
  issue: IssueView;
  member: Member;
  workflow_state: WorkflowState;
  project_member: ProjectMember;
  label: Label;
  issue_label: IssueLabel;
  comment: Comment;
  activity: Activity;
  attachment: Attachment;
  saved_search: SavedSearch;
};

type Row = Record<string, unknown>;

/** The entities the issue page lists per issue (`commentsOf`, `activityOf`, `attachmentsOf`). */
type IssueListEntity = "comment" | "activity" | "attachment";
const ISSUE_LISTS: readonly IssueListEntity[] = ["comment", "activity", "attachment"];
const isIssueList = (entity: EntityName): entity is IssueListEntity => entity === "comment" || entity === "activity" || entity === "attachment";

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
const ENTITIES = [
  "member",
  "label",
  "project",
  "project_member",
  "workflow_state",
  "issue",
  "issue_label",
  "comment",
  "activity",
  "attachment",
  "saved_search",
] as const satisfies readonly EntityName[];
/** Every entity but the workspace-wide `member`, `label` and `saved_search`. */
const PROJECT_ENTITIES: readonly EntityName[] = [
  "project",
  "project_member",
  "workflow_state",
  "issue",
  "issue_label",
  "comment",
  "activity",
  "attachment",
];

/**
 * What a pending op can write: a synced entity, or one of the signed-in user's notifications (Task 2.4),
 * which live only in memory (the list route and the socket's push fill them) and are never persisted.
 */
type StoreEntity = EntityName | "notification";
type EntitySets = Record<StoreEntity, Set<string>>;
const entitySets = (): EntitySets =>
  Object.fromEntries([...ENTITIES, "notification"].map((e) => [e, new Set<string>()])) as EntitySets;

/** The issue fields `activity` records from an issue `update` change; `labels` comes from label links. */
const FIELD_LINES: readonly ActivityField[] = ["stateId", "assigneeId", "priority", "title", "description", "deletedAt", "archivedAt"];
/** The id of a line the store derived from a change (`<syncId>:<field>`), never a server row's UUID. */
const DERIVED_LINE_ID = /^\d+:/;

/** Entity identity (1.2): see `Change` in @filigree/sync. */
function identityOf(entity: EntityName, row: Row): string {
  switch (entity) {
    case "member":
      return String(row.userId);
    case "project_member":
      return `${String(row.projectId)}\u0000${String(row.userId)}`;
    case "issue_label":
      return linkId(String(row.issueId), String(row.labelId));
    case "activity":
      return `${String(row.issueId)}\u0000${String(row.createdAt)}\u0000${String(row.id)}`;
    default:
      return String(row.id);
  }
}

const linkId = (issueId: string, labelId: string): string => `${issueId}\u0000${labelId}`;

/**
 * The project a row belongs to, as `Change.projectId` names it: a project's own id, the `projectId`
 * of another project entity, null for a workspace entity (a member, a label, a saved search).
 */
export function projectOfRow(entity: EntityName, row: Row): string | null {
  if (!PROJECT_ENTITIES.includes(entity)) return null;
  return String(entity === "project" ? row.id : row.projectId);
}
const projectOf = projectOfRow;

/**
 * The entities an op writes optimistically. The issue's `updatedAt` bump of a comment or label op waits
 * for the server. `project.setMembers` names only the users it keeps: the rows it removes depend on the
 * store (`WorkspaceStore.targetsOf`), and `targets` tells whether it touches a row.
 */
function targetsOf(op: Op): [StoreEntity, string][] {
  switch (op.kind) {
    case "issue.create":
    case "issue.update":
    case "issue.delete":
    case "issue.restore":
    case "issue.archive":
      return [["issue", op.issueId]];
    case "issue.addLabel":
    case "issue.removeLabel":
      return [["issue_label", linkId(op.issueId, op.labelId)]];
    case "comment.create":
    case "comment.update":
      return [["comment", op.commentId]];
    case "label.create":
    case "label.update":
    case "label.archive":
      return [["label", op.labelId]];
    case "member.setRole":
    case "member.remove":
      return [["member", op.userId]];
    case "project.create":
    case "project.update":
    case "project.archive":
      return [["project", op.projectId]];
    case "project.setMembers":
      return op.userIds.map((userId) => ["project_member", projectMemberId(op.projectId, userId)]);
    case "notification.markRead":
      return [["notification", op.id]];
    case "attachment.add":
    case "attachment.remove":
      return [["attachment", op.attachmentId]];
    case "savedSearch.create":
    case "savedSearch.update":
    case "savedSearch.delete":
      return [["saved_search", op.savedSearchId]];
    case "issue.move":
      return [["issue", op.issueId]];
  }
}

const projectMemberId = (projectId: string, userId: string): string => `${projectId}\u0000${userId}`;

/** Whether `op` writes the row `entity`/`id`: a `project.setMembers` writes every membership row of its project. */
function targets(op: Op, entity: StoreEntity, id: string): boolean {
  if (op.kind === "project.setMembers") return entity === "project_member" && id.startsWith(`${op.projectId}\u0000`);
  return targetsOf(op).some(([e, i]) => e === entity && i === id);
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
  /** `targetsOf`: the rows an op writes, as the store reads them (`WorkspaceStore.targetsOf`). */
  constructor(private readonly targetsOf: (op: Op) => [StoreEntity, string][]) {}

  readonly dirty = entitySets();
  readonly touched = entitySets();
  readonly lastSyncIds: Record<ObjectName, SyncId | null> = {};
  readonly loadedProjects: Record<ObjectName, string[] | null> = {};
  readonly pendingSnapshots: Record<ObjectName, PendingSnapshot | null> = {};
  /** Outbox writes, one transaction each (every tab shares the outbox). */
  readonly outboxPut: Transaction[] = [];
  readonly outboxDelete: TxId[] = [];

  touch(entity: StoreEntity, id: string): void {
    this.touched[entity].add(id);
  }

  touchTx(p: PendingTx): void {
    for (const op of p.tx.ops) for (const [entity, id] of this.targetsOf(op)) this.touch(entity, id);
  }
}

export interface WorkspaceStoreOptions {
  /** The signed-in user: the `creatorId` of an optimistic create, the author of an optimistic comment. */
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
  /**
   * Per object, the issues the transaction being applied inserted without updating them (an `issue.move` into a
   * project this client did not see, `applyChanges`), and that transaction. Kept across `changes` frames, since a
   * frame can end inside a transaction; dropped once a change of another transaction arrives.
   */
  private readonly movedIn = new Map<ObjectName, { txId: TxId; issueIds: Set<string> }>();
  private readonly confirmed = Object.fromEntries(ENTITIES.map((e) => [e, new Map<string, ConfirmedRow>()])) as Record<
    EntityName,
    Map<string, ConfirmedRow>
  >;
  // Shallow: rows are replaced whole, never mutated, so they stay plain (and cloneable) objects.
  private readonly visible = Object.fromEntries(
    ENTITIES.map((e) => [e, observable.map(undefined, { deep: false })]),
  ) as unknown as { [E in EntityName]: ObservableMap<string, VisibleRows[E]> };
  /** Per issue, the IDs of its visible labels; each set is replaced whole on a change. */
  private readonly labelIndex: ObservableMap<string, ReadonlySet<string>> = observable.map(undefined, { deep: false });
  /**
   * Per issue, the IDs of its visible comments, activity lines and attachments (the issue page's lists,
   * Task 2.6), so a page reads its own rows instead of scanning every issue's. Plain sets changed in place:
   * `issueRevision` is what observers see change.
   */
  private readonly byIssue: Record<IssueListEntity, Map<string, Set<string>>> = {
    comment: new Map(),
    activity: new Map(),
    attachment: new Map(),
  };
  /** The ids of the issues in the Trash (`deletedAt` set, pending deletes and restores applied): what `trash` lists. */
  private readonly trashIndex: ObservableSet<string> = observable.set(undefined, { deep: false });
  /** Bumped once per rebuild for each issue whose `byIssue` sets changed. */
  private readonly issueRevision: ObservableMap<string, number> = observable.map(undefined, { deep: false });
  /** The issues whose `byIssue` sets changed in the current rebuild. */
  private readonly revised = new Set<string>();
  /** Attachments the store holds but hides (removed, or with a pending removal): `attachmentKnown`. */
  private readonly hiddenAttachments: ObservableSet<string> = observable.set(undefined, { deep: false });
  /** The user's notifications by id as the server last said (memory only), and as shown (pending reads applied). */
  private readonly confirmedNotifications = new Map<string, Notification>();
  private readonly visibleNotifications: ObservableMap<string, Notification> = observable.map(undefined, { deep: false });
  /** The server's last unread count (a push, or the first page). */
  private serverUnread = 0;
  /** undefined until the first page arrives; then the next older page's cursor, null at the end. */
  private olderNotifications: string | null | undefined = undefined;
  private readonly userId: string;
  /**
   * Each issue's FTS5 tokens, for client search (Task 3.3's cache; Task 3.7 owns it here). Filled at idle in small
   * chunks (`prewarmTokens`, list-view.ts) from `tokensDue`, and on demand for an issue not reached yet. A new
   * cache on every snapshot of the object (a resnapshot), since its interned vocabulary never shrinks otherwise.
   */
  tokens: TokenCache = createTokenCache();
  /** Issues whose tokens are missing or stale (new, or a changed title or description): the prewarm's queue. */
  readonly tokensDue = new Set<string>();

  constructor(
    private readonly persistence: Persistence,
    options: WorkspaceStoreOptions = {},
  ) {
    this.userId = options.userId ?? "";
    makeObservable<WorkspaceStore, "cursors" | "loaded" | "serverUnread" | "olderNotifications">(this, {
      cursors: observableRef,
      loaded: observableRef,
      serverUnread: observableRef,
      olderNotifications: observableRef,
      unreadCount: computed,
      stateLooks: computed,
      trash: computed,
      mergeNotifications: action,
      loadNotificationPage: action,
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

  private newPass(): Pass {
    return new Pass(this.targetsOf);
  }

  /**
   * `targetsOf`, plus, for a `project.setMembers`, every membership row of its project the store holds,
   * confirmed or visible: the ones it removes are rebuilt too.
   */
  private readonly targetsOf = (op: Op): [StoreEntity, string][] => {
    if (op.kind !== "project.setMembers") return targetsOf(op);
    const ids = new Set(op.userIds.map((userId) => projectMemberId(op.projectId, userId)));
    for (const [id, c] of this.confirmed.project_member) if (c.row.projectId === op.projectId) ids.add(id);
    for (const [id, row] of this.visible.project_member) if (row.projectId === op.projectId) ids.add(id);
    return [...ids].map((id) => ["project_member", id]);
  };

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
  /** Every state's symbol look, rebuilt only when the workflow states change. */
  get stateLooks(): ReadonlyMap<string, StateLook> {
    return computeStateLooks(this.visible.workflow_state.values());
  }
  /** The look of a state (a map lookup); undefined while the state is not in the store. */
  stateLook(stateId: string): StateLook | undefined {
    return this.stateLooks.get(stateId);
  }
  get labels(): ReadonlyMap<string, Label> {
    return this.visible.label;
  }
  /**
   * The Trash (Task 3.8): the deleted issues the store holds, newest `deletedAt` first. Every client keeps a
   * deleted issue (the snapshot includes it) and shows it only here and on its own page, read-only, until it is
   * restored or purged (Task 4.2). Observes the Trash's issues only, never the whole store.
   */
  get trash(): IssueView[] {
    const rows: IssueView[] = [];
    for (const id of this.trashIndex) {
      const issue = this.visible.issue.get(id);
      if (issue !== undefined) rows.push(issue);
    }
    return rows.sort((a, b) => (b.deletedAt ?? 0) - (a.deletedAt ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }
  /**
   * The saved searches this user sees (Task 3.7): their own, and the ones other members share. The sidebar's Views
   * list them, private ones first.
   */
  get savedSearches(): ReadonlyMap<string, SavedSearch> {
    return this.visible.saved_search;
  }
  /** Keyed `${issueId}\u0000${labelId}`. Per issue, see `labelIds`. */
  get issueLabels(): ReadonlyMap<string, IssueLabel> {
    return this.visible.issue_label;
  }
  get comments(): ReadonlyMap<string, Comment> {
    return this.visible.comment;
  }
  /**
   * The issues' attachments that are shown (Task 2.3): a row with `removedAt` set is hidden, and so is one
   * with a pending `attachment.remove`. Uploads arrive from the server (`attachment.add` is built by the
   * upload route, never here).
   */
  get attachments(): ReadonlyMap<string, Attachment> {
    return this.visible.attachment;
  }
  /**
   * The issues' activity lines (keyed by `Activity` identity): the snapshot's rows, plus the lines this
   * store derived from the changes it applied since (`applyChanges`).
   */
  get activity(): ReadonlyMap<string, Activity> {
    return this.visible.activity;
  }
  /** The issue's visible comments, pending ones included, in no particular order. Observable. */
  commentsOf(issueId: string): Comment[] {
    return this.listOf("comment", issueId);
  }
  /** The issue's activity lines (snapshot rows and derived lines), in no particular order. Observable. */
  activityOf(issueId: string): Activity[] {
    return this.listOf("activity", issueId);
  }
  /** The issue's shown attachments (never a removed one), in no particular order. Observable. */
  attachmentsOf(issueId: string): Attachment[] {
    return this.listOf("attachment", issueId);
  }

  private listOf<E extends IssueListEntity>(entity: E, issueId: string): VisibleRows[E][] {
    this.issueRevision.get(issueId);
    const ids = this.byIssue[entity].get(issueId);
    if (ids === undefined) return [];
    const map = this.visible[entity] as ObservableMap<string, VisibleRows[E]>;
    const rows: VisibleRows[E][] = [];
    for (const id of ids) {
      const row = map.get(id);
      if (row !== undefined) rows.push(row);
    }
    return rows;
  }

  /**
   * Whether the store holds the attachment's row, shown or removed: an upload's row has arrived (the
   * issue page then drops the upload's own row). Observable.
   */
  attachmentKnown(id: string): boolean {
    return this.visible.attachment.has(id) || this.hiddenAttachments.has(id);
  }

  /** Whether an unacknowledged transaction creates or edits the comment. Observable through its row. */
  commentPending(commentId: string): boolean {
    this.visible.comment.get(commentId);
    return this.pending.some(
      (p) => p.ack === null && p.tx.ops.some((op) => (op.kind === "comment.create" || op.kind === "comment.update") && op.commentId === commentId),
    );
  }

  /** The labels an unacknowledged transaction adds to or removes from the issue. Observable through the links. */
  pendingLabelIdsOf(issueId: string): ReadonlySet<string> {
    this.labelIndex.get(issueId);
    const ids = new Set<string>();
    for (const p of this.pending) {
      if (p.ack !== null) continue;
      for (const op of p.tx.ops) {
        if ((op.kind === "issue.addLabel" || op.kind === "issue.removeLabel") && op.issueId === issueId) ids.add(op.labelId);
      }
    }
    // Each link's row is rebuilt when its transaction is acknowledged.
    for (const labelId of ids) this.visible.issue_label.get(linkId(issueId, labelId));
    return ids;
  }

  /**
   * The issue's fields that an unacknowledged `issue.update` changes: values the server has not confirmed
   * yet (shown with the `unconfirmed` underline). Observable through the issue's row, which every pending
   * change, ack and rollback rebuilds.
   */
  pendingFieldsOf(issueId: string): ReadonlySet<string> {
    this.visible.issue.get(issueId);
    const fields = new Set<string>();
    for (const p of this.pending) {
      if (p.ack !== null) continue;
      for (const op of p.tx.ops) {
        if (op.kind !== "issue.update" || op.issueId !== issueId) continue;
        for (const [field, value] of Object.entries(op.patch)) if (value !== undefined) fields.add(field);
      }
    }
    return fields;
  }

  /**
   * Per issue, the IDs of its labels, pending adds and removes included (Task 3.3's predicate takes
   * `IssueView & { labelIds }`; Task 2.5 groups by label from it). An issue with no label has no entry.
   */
  get labelIds(): ReadonlyMap<string, ReadonlySet<string>> {
    return this.labelIndex;
  }

  /**
   * The signed-in user's notifications by id, pending `notification.markRead`s applied (Task 2.4). In
   * memory only: the first page of `GET /notifications` each time sync goes live, older pages on scroll,
   * new rows and read keys from the socket's `notifications` push. It may hold rows of a project the
   * user no longer sees; the Inbox shows only those whose project is in `projects`.
   */
  get notifications(): ReadonlyMap<string, Notification> {
    return this.visibleNotifications;
  }

  /**
   * Observable: the unread count as the server last said, less the pending reads of rows it counted unread, and
   * less the loaded unread rows whose issue is in the Trash (Task 3.8: the Inbox hides them, so nothing could clear
   * them; a restore counts them again). An unread row on a deleted issue that is not loaded yet (an older page)
   * still counts: a known limit until the purge (Task 4.2) deletes its issue's notifications.
   */
  get unreadCount(): number {
    let uncounted = 0;
    for (const [id, n] of this.visibleNotifications) {
      if (n.readAt !== null) {
        if (this.confirmedNotifications.get(id)?.readAt === null) uncounted++;
      } else if (this.visible.issue.get(n.issueId)?.deletedAt != null) {
        uncounted++;
      }
    }
    return Math.max(0, this.serverUnread - uncounted);
  }

  /** Observable: whether the first page of notifications has arrived. */
  get notificationsLoaded(): boolean {
    return this.olderNotifications !== undefined;
  }

  /** Observable: the cursor of the next older page of notifications; null when there is none, or before the first page. */
  get olderNotificationsCursor(): string | null {
    return this.olderNotifications ?? null;
  }

  /**
   * A `notifications` push: new rows (`items`), rows marked read in this tab or another (`read`) and the
   * unread count. `unread` undefined keeps the count.
   */
  mergeNotifications(update: {
    unread?: number | undefined;
    items?: readonly Notification[] | undefined;
    read?: readonly NotificationKey[] | undefined;
  }): void {
    const pass = this.newPass();
    for (const n of update.items ?? []) {
      // A row once read stays read: a page read before the markRead can arrive after its push.
      const readAt = this.confirmedNotifications.get(n.id)?.readAt ?? null;
      this.confirmedNotifications.set(n.id, readAt !== null && n.readAt === null ? { ...n, readAt } : n);
      pass.touch("notification", n.id);
    }
    const at = Date.now();
    for (const key of update.read ?? []) {
      const had = this.confirmedNotifications.get(key.id);
      if (had === undefined || had.readAt !== null) continue;
      this.confirmedNotifications.set(key.id, { ...had, readAt: at });
      pass.touch("notification", key.id);
    }
    if (update.unread !== undefined) this.serverUnread = update.unread;
    this.finish(pass);
  }

  /**
   * One page of `GET /notifications`. A first page sets where older pages start only once (a later first
   * page, after a reconnect, leaves a list scrolled further alone); an older page moves it on.
   * `keepUnread`: a push arrived while the page was in flight, so the push's count is the newer one.
   */
  loadNotificationPage(page: NotificationPage, opts: { older: boolean; keepUnread: boolean }): void {
    this.mergeNotifications({ items: page.items, unread: opts.keepUnread ? undefined : page.unread });
    if (opts.older || this.olderNotifications === undefined) this.olderNotifications = page.nextCursor;
  }

  /** Restores the persisted state. Call once, before anything else. */
  async load(): Promise<void> {
    const state = await this.persistence.load();
    if (state === null) return;
    runInAction(() => {
      const pass = this.newPass();
      for (const e of state.entities) {
        // An entity this bundle does not know cannot be stored: the store schema version (persist.ts) changes with the entities.
        const confirmed = this.confirmed[e.entity];
        if (confirmed === undefined) continue;
        confirmed.set(e.id, { object: e.object, row: e.row });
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
    const pass = this.newPass();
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
    const pass = this.newPass();
    for (const group of page.entities) {
      for (const row of group.rows) this.putRow(pass, object, group.entity, identityOf(group.entity, row), { ...row });
    }
    this.finish(pass);
  }

  markProjectsLoaded(object: ObjectName, projectIds: string[]): void {
    const pass = this.newPass();
    const current = this.loaded[object] ?? [];
    this.setLoaded(pass, object, [...current, ...projectIds.filter((id) => !current.includes(id))]);
    this.finish(pass);
  }

  /**
   * The project left this user's view: removes its rows (every project entity, and the project) and
   * its pending transactions, which the server would reject `forbidden`.
   */
  dropProject(object: ObjectName, projectId: string): void {
    const pass = this.newPass();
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
   * Removes the confirmed rows of these projects that `object` owns (every project entity, and the
   * project), so a restarted backfill drops rows that left a project between its attempts. Pending
   * transactions, the outbox and `loadedProjects` are left alone.
   */
  clearProjects(object: ObjectName, projectIds: readonly string[]): void {
    const pass = this.newPass();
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
   * `activity` is never logged, so the store derives its lines from the changes it applies: one per
   * field an issue `update` changes (`updatedAt` aside; the old value is the confirmed row's before
   * the change, the time `data.updatedAt`), and one `labels` line per label link added or removed (at
   * the issue's `updatedAt`, which the op's issue change, logged just before it, has set).
   *
   * Throws while `object` has an unfinished snapshot: the cursor must never pass a snapshot that has
   * not set it yet. The sync client sends `hello` only after the last page, so it never calls this then.
   */
  applyChanges(object: ObjectName, changes: Change[]): void {
    this.refuseDuringSnapshot(object);
    if (changes.length === 0) return;
    const pass = this.newPass();
    let upTo = this.cursors[object] ?? 0;
    /**
     * Issues inserted by a transaction that has not also updated them: an `issue.move` arriving in a project this client
     * did not see (Task 3.10). Its label links come as inserts too, and are not label changes: no line for them (an
     * `issue.create` with labels updates the issue's `updatedAt` before each link, so it still gets its lines, as the
     * server's activity has them). A transaction's changes are consecutive in the log, but a frame may end among them:
     * the marker lasts until a change of another transaction arrives (`this.movedIn`).
     */
    for (const c of changes) {
      const current = this.confirmed[c.entity].get(c.entityId);
      let moved = this.movedIn.get(object);
      if (moved !== undefined && moved.txId !== c.txId) {
        this.movedIn.delete(object);
        moved = undefined;
      }
      if (c.entity === "issue") {
        if (c.action === "insert") {
          if (moved === undefined) this.movedIn.set(object, (moved = { txId: c.txId, issueIds: new Set() }));
          moved.issueIds.add(c.entityId);
        } else moved?.issueIds.delete(c.entityId);
      }
      if (c.action === "insert") {
        // Task 4.1: ignore child inserts for issues not held in the store (e.g. comments on an archived/old issue).
        if (
          (c.entity === "comment" || c.entity === "issue_label" || c.entity === "attachment") &&
          !this.confirmed.issue.has(String(c.data.issueId))
        ) {
          upTo = Math.max(upTo, c.syncId);
          continue;
        }
        if (c.entity === "issue_label" && current === undefined && moved?.issueIds.has(String(c.data.issueId)) !== true) {
          this.deriveLabelLine(pass, object, c, { from: [], to: [String(c.data.labelId)] }, String(c.data.issueId));
        }
        this.putRow(pass, object, c.entity, c.entityId, { ...c.data });
      } else if (current !== undefined && projectOf(c.entity, current.row) === c.projectId) {
        if (c.action === "update") {
          if (c.entity === "issue") {
            const next = { ...current.row, ...c.data };
            // Task 4.1: an issue becoming archived (and not deleted) leaves the client's local store along with
            // its children. Deleted issues stay so Trash reads the local store and `issue.restore` applies.
            if (next.archivedAt != null && next.deletedAt == null) {
              this.evictIssue(pass, c.entityId);
            } else {
              this.deriveFieldLines(pass, current.object, c, current.row);
              this.putRow(pass, current.object, c.entity, c.entityId, next);
            }
          } else {
            this.putRow(pass, current.object, c.entity, c.entityId, { ...current.row, ...c.data });
          }
        } else {
          if (c.entity === "issue_label") {
            this.deriveLabelLine(pass, current.object, c, { from: [String(current.row.labelId)], to: [] }, String(current.row.issueId));
          }
          this.removeRow(pass, c.entity, c.entityId);
        }
      }
      upTo = Math.max(upTo, c.syncId);
    }
    this.setCursor(pass, object, upTo);
    this.retireApplied(pass);
    this.finish(pass);
  }

  /** Removes an issue and all of its confirmed child rows (`comment`, `issue_label`, `activity`, `attachment`). */
  private evictIssue(pass: Pass, issueId: string): void {
    this.removeRow(pass, "issue", issueId);
    for (const entity of ["comment", "issue_label", "activity", "attachment"] as const) {
      const toRemove: string[] = [];
      for (const [id, entry] of this.confirmed[entity]) {
        if (String(entry.row.issueId) === issueId) toRemove.push(id);
      }
      for (const id of toRemove) this.removeRow(pass, entity, id);
    }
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
    const pass = this.newPass();
    this.setCursor(pass, object, syncId);
    this.retireApplied(pass);
    this.finish(pass);
  }

  /** Queues a local transaction, shows its effect at once and writes the outbox without the debounce. */
  applyLocal(tx: Transaction): void {
    if (this.pending.some((p) => p.tx.id === tx.id)) throw new Error(`transaction ${tx.id} is already pending`);
    const pass = this.newPass();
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
    const pass = this.newPass();
    p.ack = ack;
    pass.touchTx(p);
    pass.outboxDelete.push(p.tx.id);
    this.confirmReads(p.tx);
    this.retireApplied(pass);
    this.finish(pass);
  }

  /**
   * The server applied these `notification.markRead`s, so their rows are read even if the push saying
   * so never came (it is sent before the ack, but a failure to send it is only logged): the row must not
   * show unread again once the transaction retires.
   */
  private confirmReads(tx: Transaction): void {
    const at = Date.now();
    for (const op of tx.ops) {
      if (op.kind !== "notification.markRead") continue;
      const had = this.confirmedNotifications.get(op.id);
      if (had === undefined || had.readAt !== null) continue;
      this.confirmedNotifications.set(op.id, { ...had, readAt: at });
      this.serverUnread = Math.max(0, this.serverUnread - 1);
    }
  }

  /** The server rejected the transaction: drop it and show the confirmed rows it covered. */
  rollback(txId: TxId): void {
    const i = this.pending.findIndex((p) => p.tx.id === txId);
    if (i < 0) return;
    const pass = this.newPass();
    const [p] = this.pending.splice(i, 1);
    pass.touchTx(p!);
    if (p!.ack === null) pass.outboxDelete.push(txId);
    this.finish(pass);
  }

  /** For `resnapshot`: clears only the rows `object` owns (derived activity lines too), its cursor and its `loadedProjects`. */
  clearObject(object: ObjectName): void {
    const pass = this.newPass();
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
      const pass = this.newPass();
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

  /**
   * One derived activity line (a confirmed row of `object`, so a resnapshot drops it with the rest), unless the
   * issue already holds the server's row for the same change. Snapshot pages are not one read: an edit that
   * commits after its issue's page but before the activity pages arrives in the snapshot as the server's row
   * and again in the catch-up as a change, which would derive a second line (final review 2026-12-14). The
   * server's `created_at` is the transaction's time, which is also the change's `updatedAt`, so the same field,
   * time, actor and values are the same change.
   */
  private putLine(pass: Pass, object: ObjectName, line: Activity): void {
    if (this.hasServerLine(line)) return;
    this.putRow(pass, object, "activity", identityOf("activity", line as unknown as Row), line as unknown as Row);
  }

  private hasServerLine(line: Activity): boolean {
    const ids = this.byIssue.activity.get(line.issueId);
    if (ids === undefined) return false;
    const actorOf = (json: string) => {
      try {
        return (JSON.parse(json) as { userId?: unknown }).userId;
      } catch {
        return undefined;
      }
    };
    for (const id of ids) {
      const row = this.confirmed.activity.get(id)?.row as Activity | undefined;
      if (
        row !== undefined &&
        // The server's rows only (a UUID); a derived line's id is `<syncId>:<field>`.
        !DERIVED_LINE_ID.test(row.id) &&
        row.field === line.field &&
        row.createdAt === line.createdAt &&
        row.fromValue === line.fromValue &&
        row.toValue === line.toValue &&
        actorOf(row.actor) === actorOf(line.actor)
      ) {
        return true;
      }
    }
    return false;
  }

  /** The lines of an issue `update` change: one per field whose value it changes. */
  private deriveFieldLines(pass: Pass, object: ObjectName, c: Change, before: Row): void {
    const at = c.data.updatedAt;
    if (typeof at !== "number" || c.projectId === null) return;
    for (const field of FIELD_LINES) {
      if (!Object.hasOwn(c.data, field)) continue;
      const next = c.data[field];
      const old = before[field] ?? null;
      if (old === next) continue;
      const text = field !== "description";
      this.putLine(pass, object, {
        id: `${c.syncId}:${field}`,
        issueId: c.entityId,
        projectId: c.projectId,
        actor: JSON.stringify(c.actor),
        field,
        fromValue: text ? JSON.stringify(old) : null,
        toValue: text ? JSON.stringify(next) : null,
        createdAt: at,
      });
    }
  }

  /** The `labels` line of a label link added (`to`) or removed (`from`). Label IDs, never names (rule 7). */
  private deriveLabelLine(pass: Pass, object: ObjectName, c: Change, labels: { from: string[]; to: string[] }, issueId: string): void {
    const at = this.confirmed.issue.get(issueId)?.row.updatedAt;
    if (typeof at !== "number" || c.projectId === null) return;
    this.putLine(pass, object, {
      id: `${c.syncId}:labels`,
      issueId,
      projectId: c.projectId,
      actor: JSON.stringify(c.actor),
      field: "labels",
      fromValue: JSON.stringify(labels.from),
      toValue: JSON.stringify(labels.to),
      createdAt: at,
    });
  }

  private removeProjectRows(pass: Pass, object: ObjectName, projectIds: ReadonlySet<string>): void {
    for (const entity of PROJECT_ENTITIES) {
      for (const [id, c] of this.confirmed[entity]) {
        if (c.object === object && projectIds.has(projectOf(entity, c.row)!)) this.removeRow(pass, entity, id);
      }
    }
  }

  private clearObjectIn(pass: Pass, object: ObjectName): void {
    this.movedIn.delete(object);
    for (const entity of ENTITIES) {
      for (const [id, c] of this.confirmed[entity]) if (c.object === object) this.removeRow(pass, entity, id);
    }
    // Its rows come back from the snapshot, each due again; the old vocabulary goes with the old cache.
    this.tokens = createTokenCache();
    for (const id of this.visible.issue.keys()) this.tokensDue.add(id);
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
    for (const id of touched.notification) {
      const { row } = this.replay("notification", id);
      if (row === undefined) this.visibleNotifications.delete(id);
      else this.visibleNotifications.set(id, row as unknown as Notification);
    }
    for (const issueId of this.revised) {
      // An issue with no rows left drops its entry (observers of it see the change all the same).
      if (ISSUE_LISTS.some((e) => this.byIssue[e].has(issueId))) this.issueRevision.set(issueId, (this.issueRevision.get(issueId) ?? 0) + 1);
      else this.issueRevision.delete(issueId);
    }
    this.revised.clear();
  }

  private rebuildRow(entity: Exclude<EntityName, "issue">, id: string, rekeyed: Set<string>): void {
    const { row } = this.replay(entity, id);
    const map = this.visible[entity] as unknown as ObservableMap<string, Row>;
    const before = map.get(id);
    if (entity === "project" && before?.key !== row?.key) rekeyed.add(id);
    if (entity === "issue_label") this.indexLink(before, row);
    // A removed attachment is kept as a confirmed row (its `removedAt` update) but never shown.
    const shown = row !== undefined && !(entity === "attachment" && row.removedAt != null);
    if (isIssueList(entity)) this.indexByIssue(entity, id, before, shown ? row : undefined);
    if (entity === "attachment") {
      if (row !== undefined && !shown) this.hiddenAttachments.add(id);
      else this.hiddenAttachments.delete(id);
    }
    if (shown) map.set(id, row);
    else map.delete(id);
  }

  /** Keeps `byIssue` in step with one visible row going (`before`) or coming (`after`). */
  private indexByIssue(entity: IssueListEntity, id: string, before: Row | undefined, after: Row | undefined): void {
    if ((before === undefined) === (after === undefined)) return; // it stays (rows never change issue) or stays away
    const issueId = String((after ?? before)!.issueId);
    let ids = this.byIssue[entity].get(issueId);
    if (after === undefined) {
      if (ids === undefined || !ids.delete(id)) return;
      if (ids.size === 0) this.byIssue[entity].delete(issueId);
    } else {
      if (ids === undefined) this.byIssue[entity].set(issueId, (ids = new Set()));
      ids.add(id);
    }
    this.revised.add(issueId);
  }

  /** Keeps `labelIds` in step with one visible label link going (`before`) or coming (`after`). */
  private indexLink(before: Row | undefined, after: Row | undefined): void {
    if ((before === undefined) === (after === undefined)) return; // the link stays (or stays away)
    const link = (after ?? before)!;
    const issueId = String(link.issueId);
    const labels = new Set(this.labelIndex.get(issueId));
    if (after === undefined) labels.delete(String(link.labelId));
    else labels.add(String(link.labelId));
    if (labels.size === 0) this.labelIndex.delete(issueId);
    else this.labelIndex.set(issueId, labels);
  }

  private rebuildIssue(id: string): void {
    const { row, pending } = this.replay("issue", id);
    if (row === undefined) {
      this.visible.issue.delete(id);
      this.trashIndex.delete(id);
      this.tokens.forget(id);
      this.tokensDue.delete(id);
      return;
    }
    const issue = row as unknown as Omit<Issue, "number"> & { number: number | null };
    const before = this.visible.issue.get(id);
    if (before === undefined || before.title !== issue.title || before.description !== issue.description) this.tokensDue.add(id);
    if (issue.deletedAt != null) this.trashIndex.add(id);
    else this.trashIndex.delete(id);
    const project = this.visible.project.get(issue.projectId);
    const key = issue.number !== null && project !== undefined ? formatIssueKey(project.key, issue.number) : null;
    this.visible.issue.set(id, { ...issue, key, pending });
  }

  /** `pending`: an unacknowledged transaction changed the row. */
  private replay(entity: StoreEntity, id: string): { row: Row | undefined; pending: boolean } {
    let row = entity === "notification" ? (this.confirmedNotifications.get(id) as Row | undefined) : this.confirmed[entity].get(id)?.row;
    let pending = false;
    for (const p of this.pending) {
      for (const op of p.tx.ops) {
        if (!targets(op, entity, id)) continue;
        const next = this.applyOp(row, op, p, id);
        if (next !== row && p.ack === null) pending = true;
        row = next;
      }
    }
    return { row, pending };
  }

  /** One op over the row `id`, as the server would apply it. Returns `row` itself when the op does nothing. */
  private applyOp(row: Row | undefined, op: Op, p: PendingTx, id: string): Row | undefined {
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
          priority: op.priority ?? 0,
          sortOrder: null,
          deletedAt: null,
          deletedBy: null,
          archivedAt: null,
        };
        return issue;
      }
      case "issue.update": {
        // The server rejects an update to an issue that is not in the transaction's project, or in the Trash.
        if (row === undefined || row.projectId !== p.tx.projectId || row.deletedAt != null) return row;
        const patch: Row = {};
        for (const [field, value] of Object.entries(op.patch)) if (value !== undefined) patch[field] = value;
        // `sortOrder` alone is a placement, not an edit: the server leaves `updatedAt` as it was (Task 2.5).
        const placementOnly = Object.keys(patch).every((field) => field === "sortOrder");
        return placementOnly ? { ...row, ...patch } : { ...row, ...patch, updatedAt: p.at };
      }
      case "issue.addLabel": {
        // Already on the issue: a no-op, as on the server.
        if (row !== undefined || p.tx.projectId === null) return row;
        const link: IssueLabel = { issueId: op.issueId, labelId: op.labelId, projectId: p.tx.projectId };
        return { ...link };
      }
      case "issue.removeLabel":
        // Not on the issue: a no-op.
        return row === undefined || row.projectId !== p.tx.projectId ? row : undefined;
      case "comment.create": {
        if (row !== undefined || p.tx.projectId === null) return row;
        const comment: Comment = {
          id: op.commentId,
          issueId: op.issueId,
          projectId: p.tx.projectId,
          authorId: this.userId,
          via: null,
          body: op.body,
          createdAt: p.at,
          updatedAt: p.at,
        };
        return { ...comment };
      }
      case "comment.update":
        // Only the author edits a comment; the server rejects anyone else.
        if (row === undefined || row.projectId !== p.tx.projectId || row.authorId !== this.userId) return row;
        return { ...row, body: op.body, updatedAt: p.at };
      case "label.create": {
        if (row !== undefined) return row;
        const label: Label = { id: op.labelId, name: op.name, color: op.color, archivedAt: null };
        return { ...label };
      }
      case "label.update":
      case "project.update": {
        if (row === undefined) return row;
        const patch: Row = {};
        for (const [field, value] of Object.entries(op.patch)) if (value !== undefined) patch[field] = value;
        return { ...row, ...patch };
      }
      case "member.setRole":
        return row === undefined ? row : { ...row, role: op.role };
      case "member.remove":
        return undefined;
      case "project.create": {
        if (row !== undefined) return row;
        // The server picks a default colour when none is given; the dialog always sends one.
        const project: Project = {
          id: op.projectId,
          key: op.key,
          name: op.name,
          visibility: op.visibility,
          createdAt: p.at,
          archivedAt: null,
          color: op.color ?? null,
        };
        return { ...project };
      }
      case "project.setMembers": {
        const userId = id.slice(id.indexOf("\u0000") + 1);
        if (!op.userIds.includes(userId)) return undefined;
        const link: ProjectMember = { projectId: op.projectId, userId };
        return row ?? { ...link };
      }
      case "notification.markRead":
        // Already read, or not loaded yet: a no-op, as on the server.
        return row === undefined || row.readAt !== null ? row : { ...row, readAt: p.at };
      case "attachment.add":
        // Never sent by a client: the upload route builds it, and its row arrives as a change.
        return row;
      case "attachment.remove":
        // The server rejects a removal outside the transaction's project; removing a removed one is a no-op.
        if (row === undefined || row.projectId !== p.tx.projectId || row.removedAt != null) return row;
        return { ...row, removedAt: p.at };
      case "issue.delete":
        // Soft: the row stays, in the Trash. A deleted issue again: the server rejects it.
        if (row === undefined || row.projectId !== p.tx.projectId || row.deletedAt != null) return row;
        return { ...row, deletedAt: p.at, deletedBy: this.userId, updatedAt: p.at };
      case "issue.restore":
        // A live issue: a no-op, as on the server.
        if (row === undefined || row.projectId !== p.tx.projectId || row.deletedAt == null) return row;
        return { ...row, deletedAt: null, deletedBy: null, updatedAt: p.at };
      case "issue.archive":
        // Already so: a no-op; a deleted issue: rejected.
        if (row === undefined || row.projectId !== p.tx.projectId || row.deletedAt != null || (row.archivedAt != null) === op.archived) return row;
        return { ...row, archivedAt: op.archived ? p.at : null, updatedAt: p.at };
      case "project.archive":
      case "label.archive":
        if (row === undefined || (row.archivedAt != null) === op.archived) return row;
        return { ...row, archivedAt: op.archived ? p.at : null };
      case "savedSearch.create": {
        if (row !== undefined) return row;
        const search: SavedSearch = { id: op.savedSearchId, ownerId: this.userId, name: op.name, query: op.query, shared: op.shared, createdAt: p.at };
        return { ...search };
      }
      case "savedSearch.update": {
        // Only the owner changes a saved search; an owner or admin may also unshare someone else's shared one.
        const unshare = Object.keys(op.patch).every((k) => k === "shared") && op.patch.shared === false;
        if (row === undefined || (row.ownerId !== this.userId && !(unshare && row.shared === true && this.managesViews()))) return row;
        const patch: Row = {};
        for (const [field, value] of Object.entries(op.patch)) if (value !== undefined) patch[field] = value;
        return { ...row, ...patch };
      }
      case "savedSearch.delete":
        if (row === undefined || (row.ownerId !== this.userId && !(row.shared === true && this.managesViews()))) return row;
        return undefined;
      case "issue.move":
        // Not applied optimistically: the issue's new number and its children come from the server, as an insert
        // under the target project and deletes under the source (rule 10). The web app sends none yet (Task 3.10).
        return row;
    }
  }

  /** Whether the signed-in user is an owner or admin, who may unshare or delete anyone's shared saved search (M2). */
  private managesViews(): boolean {
    const role = this.visible.member.get(this.userId)?.role;
    return role === "owner" || role === "admin";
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
