// IndexedDB persistence for the workspace store (decision 0001): confirmed entity rows and sync
// cursors on a 200 ms debounce, the outbox immediately. One database per workspace.
import type { EntityName, ObjectName, SyncId, Transaction } from "@filigree/sync";
import { openDB, type DBSchema, type IDBPDatabase } from "idb";

export const SAVE_DEBOUNCE_MS = 200;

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
  /** Unacknowledged transactions, oldest first. */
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
  /** Replaces the outbox, at once (no debounce). */
  saveOutbox(pending: Transaction[]): Promise<void>;
  close(): void;
}

// Meta keys carry the object name after the first colon (object names may contain colons).
type MetaKind = "lastSyncId" | "loadedProjects" | "pendingSnapshot";
const metaKey = (kind: MetaKind, object: ObjectName): string => `${kind}:${object}`;

interface FiligreeDB extends DBSchema {
  entities: { key: [EntityName, string]; value: StoredEntity };
  /** Keyed by position, so `getAll` returns the outbox in order. */
  outbox: { key: number; value: Transaction };
  meta: { key: string; value: unknown };
}

export async function openPersistence(workspaceId: string): Promise<Persistence> {
  const db = await openDB<FiligreeDB>(`filigree:${workspaceId}`, 1, {
    upgrade(db) {
      db.createObjectStore("entities", { keyPath: ["entity", "id"] });
      db.createObjectStore("outbox");
      db.createObjectStore("meta");
    },
  });
  return new IdbPersistence(db);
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
    if (entities.length === 0 && outbox.length === 0 && metaKeys.length === 0) return null;

    const state: StoreState = { entities, lastSyncIds: {}, loadedProjects: {}, pendingSnapshots: {}, outbox };
    metaKeys.forEach((key, i) => {
      const sep = key.indexOf(":");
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
    addDelta((this.queued ??= emptyBatch()), delta);
    this.timer ??= setTimeout(() => {
      this.timer = null;
      this.writing = this.writing.then(() => this.flush());
    }, SAVE_DEBOUNCE_MS);
    return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
  }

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
      for (const w of waiters) w.resolve();
    } catch (e) {
      // Keep the batch under anything queued since, so the next save writes it again.
      this.queued = mergeBatch(batch, this.queued ?? emptyBatch());
      for (const w of waiters) w.reject(e);
    }
  }

  async saveOutbox(pending: Transaction[]): Promise<void> {
    const tx = this.db.transaction("outbox", "readwrite");
    const store = tx.objectStore("outbox");
    await Promise.all([store.clear(), ...pending.map((t, i) => store.put(t, i)), tx.done]);
  }

  close(): void {
    this.db.close();
  }
}
