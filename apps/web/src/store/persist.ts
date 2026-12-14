// IndexedDB persistence for the workspace store (decision 0001): confirmed entity rows and sync
// cursors on a 200 ms debounce (a failed write is retried on a backoff), the outbox immediately, and
// each page's display settings (Task 2.5) outside the store's state. One database per user and workspace, shared by
// every tab of it, so the outbox is written one transaction at a time and never cleared and rewritten.
// Another user of the same browser never opens it, and sign-out deletes them all
// (`deleteLocalDatabases`).
//
// A write that fails is tracked (`UnsavedWrites`, Task 2.9) until it is made good, and reported once
// (`reportClientError`); the sync status says "Changes could not be saved on this device" meanwhile.
import type { EntityName, ObjectName, SyncId, Transaction, TxId } from "@filigree/sync";
import { deleteDB, openDB, type DBSchema, type IDBPDatabase } from "idb";
import { observable, runInAction, type ObservableSet } from "mobx";
import { reportClientError } from "@/perf/report-errors";

export const SAVE_DEBOUNCE_MS = 200;
/** Retries of a failed debounced write: 250 ms, doubling to at most 10 s (the sync client's backoff). */
export const SAVE_RETRY_MIN_MS = 250;
export const SAVE_RETRY_MAX_MS = 10_000;

/** One confirmed entity row (a 1.1 domain shape) and the sync object it came from. */
export interface StoredEntity {
  entity: EntityName;
  /** Entity identity (1.2). */
  id: string;
  object: ObjectName;
  row: Record<string, unknown>;
}

/** A full snapshot whose last page has not been applied yet: page 1's object and syncId. */
export interface PendingSnapshot {
  object: ObjectName;
  syncId: SyncId;
  /** The projects the pages applied so far returned. */
  projectIds: string[];
}

export interface StoreState {
  entities: StoredEntity[];
  lastSyncIds: Record<ObjectName, SyncId>;
  loadedProjects: Record<ObjectName, string[]>;
  pendingSnapshots: Record<ObjectName, PendingSnapshot>;
  /** Unacknowledged transactions of every tab of the workspace, oldest first. */
  outbox: Transaction[];
}

/** Changes to the persisted state. For the per-object records, `null` deletes the entry. */
export interface StoreDelta {
  put?: StoredEntity[];
  delete?: [EntityName, string][];
  lastSyncIds?: Record<ObjectName, SyncId | null>;
  loadedProjects?: Record<ObjectName, string[] | null>;
  pendingSnapshots?: Record<ObjectName, PendingSnapshot | null>;
}

export interface Persistence {
  /** null: nothing stored for this workspace yet. */
  load(): Promise<StoreState | null>;
  /**
   * Queues `delta`; queued deltas are written together, in one IndexedDB transaction, at most
   * `SAVE_DEBOUNCE_MS` after the first of them. Resolves once that transaction commits.
   */
  save(delta: StoreDelta): Promise<void>;
  /** The persisted outbox of every tab, oldest first. */
  loadOutbox(): Promise<Transaction[]>;
  /** Appends one transaction to the outbox, at once (no debounce). */
  putOutbox(tx: Transaction): Promise<void>;
  /** Removes these transactions from the outbox, at once. IDs not in it are ignored. */
  deleteOutbox(txIds: TxId[]): Promise<void>;
  /**
   * A page's display settings (Task 2.5), keyed by page (`/w/<slug>/issues?project=KEY`): what
   * `saveDisplay` stored, unparsed (the caller validates it), or undefined. Not part of `StoreState`:
   * a database holding only display settings still loads as empty, and a store schema reset keeps them.
   */
  loadDisplay(page: string): Promise<unknown>;
  /** Every page's display settings, by page: read once when the workspace opens, so no page waits for them. */
  loadDisplays(): Promise<Map<string, unknown>>;
  /** Stores a page's display settings, at once (no debounce). */
  saveDisplay(page: string, value: unknown): Promise<void>;
  /** Writes any queued delta (and stops retrying), then closes the database. */
  close(): Promise<void>;
  /** The writes that failed and are not made good yet. Observable. */
  readonly unsaved: UnsavedWrites;
}

/** An error's name only (`QuotaExceededError`): its message may quote what was being written. */
const errorName = (e: unknown): string => (e instanceof Error || e instanceof DOMException ? e.name : "UnknownError");

/**
 * Local writes that failed and have not been made good since (Task 2.9; carried from Tasks 1.10 and 1.11),
 * by what they were writing: `rows` (the debounced entity rows and cursors, retried on a backoff until they
 * are written), `outbox:<txId>` (one transaction, written again at the next `caught-up`; nothing is left to
 * save once it leaves the outbox) and `display:<page>` (made good by that page's next write). A failed
 * outbox delete is reported but not tracked: it loses no change (the next start resends the transaction,
 * and the object answers a replay with its original ack).
 *
 * Each key is reported once per failure (`reportClientError`), with the error's name only: a write's rows,
 * a display page (which holds the workspace's slug) and an exception's text stay on the device.
 */
export class UnsavedWrites {
  private readonly keys: ObservableSet<string> = observable.set(undefined, { deep: false });

  /** Observable: whether any write is unsaved. */
  get any(): boolean {
    return this.keys.size > 0;
  }

  failed(key: string, what: string, error: unknown): void {
    if (this.keys.has(key)) return;
    runInAction(() => this.keys.add(key));
    reportClientError(`local store write failed (${what}): ${errorName(error)}`);
  }

  saved(key: string): void {
    if (this.keys.has(key)) runInAction(() => this.keys.delete(key));
  }
}

// Meta keys carry the object name after the first colon (object names may contain colons). Display
// settings are kept under `display:<page>`, outside the store's state.
type MetaKind = "lastSyncId" | "loadedProjects" | "pendingSnapshot";
const metaKey = (kind: MetaKind, object: ObjectName): string => `${kind}:${object}`;
const DISPLAY_PREFIX = "display:";
const isDisplayKey = (key: string): boolean => key.startsWith(DISPLAY_PREFIX);

interface FiligreeDB extends DBSchema {
  entities: { key: [EntityName, string]; value: StoredEntity };
  /**
   * Keyed by an auto-increment number, which the database hands out in order across every tab, so
   * `getAll` returns the outbox in the order it was written. The `id` index finds a transaction.
   */
  outbox: { key: number; value: Transaction; indexes: { id: TxId } };
  meta: { key: string; value: unknown };
}

export const DB_VERSION = 2;

/** Every Filigree database name starts with this. */
const DB_PREFIX = "filigree:";

/** The database of one user's copy of one workspace. */
export function databaseName(userId: string, workspaceId: string): string {
  return `${DB_PREFIX}${encodeURIComponent(userId)}:${encodeURIComponent(workspaceId)}`;
}

export async function openPersistence({ userId, workspaceId }: { userId: string; workspaceId: string }): Promise<Persistence> {
  const db = await openDB<FiligreeDB>(databaseName(userId, workspaceId), DB_VERSION, {
    // Another connection wants to delete or upgrade the database (sign-out in another tab): let it.
    // This tab's later writes fail and are logged; its session has ended.
    blocking(_current, _blocked, event) {
      (event.target as IDBDatabase).close();
    },
    async upgrade(db, oldVersion, _newVersion, transaction) {
      if (oldVersion < 1) {
        db.createObjectStore("entities", { keyPath: ["entity", "id"] });
        db.createObjectStore("meta");
      }
      // Version 2: the outbox is keyed by an auto-increment number with an `id` index (version 1
      // keyed it by position). Its transactions are carried over, in order.
      let carried: Transaction[] = [];
      if (oldVersion === 1) {
        carried = await transaction.objectStore("outbox").getAll();
        db.deleteObjectStore("outbox");
      }
      const outbox = db.createObjectStore("outbox", { autoIncrement: true });
      outbox.createIndex("id", "id", { unique: true });
      for (const tx of carried) await outbox.add(tx);
    },
  });
  await resetOutdatedRows(db);
  return new IdbPersistence(db);
}

/**
 * The shape of the stored entity rows (not the IndexedDB structure, which `DB_VERSION` versions).
 * Bump it whenever an entity is added or an entity's shape changes (the Phase 2 rule that bumps
 * `PROTOCOL_VERSION`): rows stored by the previous bundle lack the new fields. A database without the
 * key was written before Task 2.1 (version 1). History: 2, Task 2.1 (priority, labels, comments, activity);
 * 3, Task 2.2 (a project's `color`); 4, Task 2.3 (attachments); 5, Task 2.5 (an issue's `sortOrder`);
 * 6, Task 3.8 (an issue's `deletedAt`, `deletedBy` and `archivedAt`); 7, Task 3.7 (saved searches).
 */
export const STORE_SCHEMA_VERSION = 7;
/** The `meta` key holding `STORE_SCHEMA_VERSION`. It has no colon, so `load` never reads it as an object's record. */
const SCHEMA_KEY = "storeSchema";

/**
 * When the stored rows are another store schema version's, clears the entities and every cursor
 * (`lastSyncId`, `loadedProjects`, `pendingSnapshot`) and records the current version, in one
 * transaction. The outbox stays: its transactions are resent after the resnapshot the missing cursor
 * makes the next start load. Display settings stay too: they describe pages, not rows.
 */
async function resetOutdatedRows(db: IDBPDatabase<FiligreeDB>): Promise<void> {
  const tx = db.transaction(["entities", "meta"], "readwrite");
  const meta = tx.objectStore("meta");
  if ((await meta.get(SCHEMA_KEY)) !== STORE_SCHEMA_VERSION) {
    const cursors = (await meta.getAllKeys()).filter((key) => !isDisplayKey(key));
    await Promise.all([tx.objectStore("entities").clear(), ...cursors.map((key) => meta.delete(key))]);
    await meta.put(STORE_SCHEMA_VERSION, SCHEMA_KEY);
  }
  await tx.done;
}

/** Queued writes: the last write to a key wins. `undefined` values delete. */
interface Batch {
  entities: Map<string, { key: [EntityName, string]; value: StoredEntity | undefined }>;
  meta: Map<string, unknown>;
}

const emptyBatch = (): Batch => ({ entities: new Map(), meta: new Map() });

/** Applies `newer` over `older` (in place) and returns it. */
function mergeBatch(older: Batch, newer: Batch): Batch {
  for (const [k, v] of newer.entities) older.entities.set(k, v);
  for (const [k, v] of newer.meta) older.meta.set(k, v);
  return older;
}

function addDelta(batch: Batch, delta: StoreDelta): void {
  for (const [entity, id] of delta.delete ?? []) {
    batch.entities.set(`${entity}\u0000${id}`, { key: [entity, id], value: undefined });
  }
  for (const e of delta.put ?? []) {
    batch.entities.set(`${e.entity}\u0000${e.id}`, { key: [e.entity, e.id], value: e });
  }
  const meta = (kind: MetaKind, record: Record<ObjectName, unknown> | undefined): void => {
    for (const [object, value] of Object.entries(record ?? {})) {
      batch.meta.set(metaKey(kind, object), value ?? undefined);
    }
  };
  meta("lastSyncId", delta.lastSyncIds);
  meta("loadedProjects", delta.loadedProjects);
  meta("pendingSnapshot", delta.pendingSnapshots);
}

class IdbPersistence implements Persistence {
  private queued: Batch | null = null;
  private waiters: { resolve: () => void; reject: (e: unknown) => void }[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Flushes run one at a time, so a failed batch is requeued before any newer one is written. */
  private writing: Promise<void> = Promise.resolve();
  /** Failed flushes in a row: the next retry's backoff. */
  private failures = 0;
  private closed = false;
  readonly unsaved = new UnsavedWrites();

  constructor(private readonly db: IDBPDatabase<FiligreeDB>) {}

  async load(): Promise<StoreState | null> {
    const tx = this.db.transaction(["entities", "outbox", "meta"], "readonly");
    const [entities, outbox, metaKeys, metaValues] = await Promise.all([
      tx.objectStore("entities").getAll(),
      tx.objectStore("outbox").getAll(),
      tx.objectStore("meta").getAllKeys(),
      tx.objectStore("meta").getAll(),
    ]);
    await tx.done;
    const records = metaKeys.filter((key) => key !== SCHEMA_KEY && !isDisplayKey(key));
    if (entities.length === 0 && outbox.length === 0 && records.length === 0) return null;

    const state: StoreState = { entities, lastSyncIds: {}, loadedProjects: {}, pendingSnapshots: {}, outbox };
    metaKeys.forEach((key, i) => {
      const sep = key.indexOf(":");
      if (sep < 0) return; // not an object's record (the store schema version)
      const kind = key.slice(0, sep);
      const object = key.slice(sep + 1);
      const value = metaValues[i];
      if (kind === "lastSyncId") state.lastSyncIds[object] = value as SyncId;
      else if (kind === "loadedProjects") state.loadedProjects[object] = value as string[];
      else if (kind === "pendingSnapshot") state.pendingSnapshots[object] = value as PendingSnapshot;
    });
    return state;
  }

  save(delta: StoreDelta): Promise<void> {
    if (this.closed) return Promise.reject(new Error("the local database is closed"));
    addDelta((this.queued ??= emptyBatch()), delta);
    this.schedule(SAVE_DEBOUNCE_MS);
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }

  /** Flushes the queue after `ms`, unless a flush is already scheduled (or the database is closing). */
  private schedule(ms: number): void {
    if (this.closed) return;
    this.timer ??= setTimeout(() => {
      this.timer = null;
      this.writing = this.writing.then(() => this.flush());
    }, ms);
  }

  /**
   * Writes the queued batch. A failure rejects that batch's waiters (the store reports it), keeps the
   * batch queued under anything newer, and retries the queue on a backoff even if nothing else is saved:
   * otherwise the rows and cursors would wait for the next change, which may never come.
   */
  private async flush(): Promise<void> {
    const batch = this.queued;
    const waiters = this.waiters;
    this.queued = null;
    this.waiters = [];
    if (batch === null) return;
    try {
      // Entity rows and the cursors that describe them commit together, never the cursor first.
      const tx = this.db.transaction(["entities", "meta"], "readwrite");
      const entities = tx.objectStore("entities");
      const meta = tx.objectStore("meta");
      const requests: Promise<unknown>[] = [];
      for (const { key, value } of batch.entities.values()) {
        requests.push(value === undefined ? entities.delete(key) : entities.put(value));
      }
      for (const [key, value] of batch.meta) {
        requests.push(value === undefined ? meta.delete(key) : meta.put(value, key));
      }
      await Promise.all([...requests, tx.done]);
      this.failures = 0;
      // Any batch that failed before was merged into this one: it is written now.
      this.unsaved.saved("rows");
      for (const w of waiters) w.resolve();
    } catch (e) {
      // Keep the batch under anything queued since, so the retry (or the next save) writes it again.
      this.queued = mergeBatch(batch, this.queued ?? emptyBatch());
      this.unsaved.failed("rows", "rows", e);
      for (const w of waiters) w.reject(e);
      this.schedule(Math.min(SAVE_RETRY_MAX_MS, SAVE_RETRY_MIN_MS * 2 ** this.failures++));
    }
  }

  loadOutbox(): Promise<Transaction[]> {
    return this.db.getAll("outbox");
  }

  async putOutbox(transaction: Transaction): Promise<void> {
    const key = `outbox:${transaction.id}`;
    try {
      const tx = this.db.transaction("outbox", "readwrite");
      await Promise.all([tx.store.add(transaction), tx.done]);
    } catch (e) {
      this.unsaved.failed(key, `outbox, tx ${transaction.id}`, e);
      throw e;
    }
    this.unsaved.saved(key);
  }

  async deleteOutbox(txIds: TxId[]): Promise<void> {
    try {
      const tx = this.db.transaction("outbox", "readwrite");
      const byId = tx.store.index("id");
      const deletes = txIds.map(async (id) => {
        const key = await byId.getKey(id);
        if (key !== undefined) await tx.store.delete(key);
      });
      await Promise.all([...deletes, tx.done]);
    } catch (e) {
      // Reported, not tracked: no change is lost (`UnsavedWrites`).
      reportClientError(`local store write failed (outbox delete): ${errorName(e)}`);
      throw e;
    }
    // Settled: whatever was not saved of them no longer needs saving.
    for (const id of txIds) this.unsaved.saved(`outbox:${id}`);
  }

  async loadDisplay(page: string): Promise<unknown> {
    return this.db.get("meta", `${DISPLAY_PREFIX}${page}`);
  }

  async loadDisplays(): Promise<Map<string, unknown>> {
    const range = IDBKeyRange.bound(DISPLAY_PREFIX, `${DISPLAY_PREFIX}￿`);
    const tx = this.db.transaction("meta", "readonly");
    const [keys, values] = await Promise.all([tx.store.getAllKeys(range), tx.store.getAll(range)]);
    await tx.done;
    return new Map(keys.map((key, i) => [key.slice(DISPLAY_PREFIX.length), values[i]]));
  }

  async saveDisplay(page: string, value: unknown): Promise<void> {
    const key = `${DISPLAY_PREFIX}${page}`;
    try {
      await this.db.put("meta", value, key);
    } catch (e) {
      this.unsaved.failed(key, "display settings", e);
      throw e;
    }
    this.unsaved.saved(key);
  }

  /**
   * Stops the debounce and any retry, writes what is queued (one last attempt: a failure rejects its
   * waiters and is not retried), then closes the database.
   */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.writing = this.writing.then(() => this.flush());
    await this.writing;
    this.db.close();
  }
}

/**
 * Deletes every Filigree database in this browser (every user's, every workspace's): sign-out and an
 * ended session leave no rows and no outbox for the next user. Close this tab's connections first;
 * other tabs close theirs when asked (`blocking`). Resolves once each deletion has succeeded or is
 * waiting only on a connection that has not closed yet.
 */
export async function deleteLocalDatabases(): Promise<void> {
  const names = (await indexedDB.databases()).map((d) => d.name).filter((n): n is string => n?.startsWith(DB_PREFIX) ?? false);
  await Promise.all(
    names.map(
      (name) =>
        new Promise<void>((resolve, reject) => {
          deleteDB(name, { blocked: () => resolve() }).then(() => resolve(), reject);
        }),
    ),
  );
}
