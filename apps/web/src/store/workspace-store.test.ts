import "fake-indexeddb/auto";
import type { Activity, Attachment, Issue, IssuePatch, Label, Member, Project, ProjectMember, WorkflowState } from "@filigree/domain";
import type { AckMessage, Change, EntityName, Notification, SnapshotPage, Transaction } from "@filigree/sync";
import { openDB } from "idb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DB_VERSION, STORE_SCHEMA_VERSION, databaseName, openPersistence, type Persistence } from "./persist";
import { WorkspaceStore } from "./workspace-store";

const W = "w1";
const ME = "u1";

const member: Member = { userId: ME, role: "member", name: "Ada", image: null, joinedAt: 1 };
const p1: Project = { id: "p1", key: "WEB", name: "Web", visibility: "workspace", createdAt: 1, archivedAt: null, color: "red" };
const p2: Project = { id: "p2", key: "API", name: "Api", visibility: "private", createdAt: 1, archivedAt: null, color: null };
const pm2: ProjectMember = { projectId: "p2", userId: ME };
const s1Backlog: WorkflowState = { id: "s1", projectId: "p1", name: "Backlog", category: "backlog", position: 0 };
const s1Todo: WorkflowState = { id: "s2", projectId: "p1", name: "Todo", category: "unstarted", position: 1 };
const s2Todo: WorkflowState = { id: "s3", projectId: "p2", name: "Todo", category: "unstarted", position: 1 };
const issue = (over: Partial<Issue> & Pick<Issue, "id">): Issue => ({
  projectId: "p1",
  number: 1,
  title: "Old title",
  description: "Old description",
  stateId: "s2",
  assigneeId: null,
  creatorId: ME,
  createdAt: 1,
  updatedAt: 1,
  priority: 0,
  sortOrder: null,
  deletedAt: null,
  deletedBy: null,
  archivedAt: null,
  ...over,
});
const i1 = issue({ id: "i1" });
const bug: Label = { id: "l1", name: "Bug", color: "red", archivedAt: null };
const docs: Label = { id: "l2", name: "Docs", color: "grey", archivedAt: null };
const i2 = issue({ id: "i2", projectId: "p2", number: 1, stateId: "s3" });

type Rows = { entity: EntityName; rows: Record<string, unknown>[] }[];
const page = (over: Partial<SnapshotPage> & { entities: Rows }): SnapshotPage => ({
  object: null,
  syncId: null,
  nextCursor: null,
  ...over,
});
const fullSnapshot = (): SnapshotPage =>
  page({
    object: W,
    syncId: 10,
    entities: [
      { entity: "member", rows: [{ ...member }] },
      { entity: "project", rows: [{ ...p1 }, { ...p2 }] },
      { entity: "project_member", rows: [{ ...pm2 }] },
      { entity: "workflow_state", rows: [{ ...s1Backlog }, { ...s1Todo }, { ...s2Todo }] },
      { entity: "issue", rows: [{ ...i1 }, { ...i2 }] },
    ],
  });

const change = (over: Partial<Change> & Pick<Change, "syncId" | "action" | "data">): Change => ({
  txId: `server-${over.syncId}`,
  actor: { userId: "u2", via: null },
  entity: "issue",
  entityId: "i1",
  projectId: "p1",
  ...over,
});
const update = (issueId: string, patch: IssuePatch, id = `tx-${issueId}`, projectId = "p1"): Transaction => ({
  id,
  projectId,
  ops: [{ kind: "issue.update", issueId, patch }],
});
const ack = (txId: string, syncId: number, created?: AckMessage["created"]): AckMessage =>
  created === undefined ? { t: "ack", txId, syncId } : { t: "ack", txId, syncId, created };

/** Wraps a real persistence so a test can wait for the writes the store started. */
type Tracked = Persistence & { writes: Promise<void>[]; outboxWrites: Promise<void>[] };
function track(inner: Persistence): Tracked {
  const writes: Promise<void>[] = [];
  const outboxWrites: Promise<void>[] = [];
  return {
    writes,
    outboxWrites,
    load: () => inner.load(),
    loadOutbox: () => inner.loadOutbox(),
    save: (delta) => {
      const p = inner.save(delta);
      writes.push(p);
      return p;
    },
    putOutbox: (tx) => {
      const p = inner.putOutbox(tx);
      outboxWrites.push(p);
      return p;
    },
    deleteOutbox: (txIds) => {
      const p = inner.deleteOutbox(txIds);
      outboxWrites.push(p);
      return p;
    },
    loadDisplay: (page) => inner.loadDisplay(page),
    loadDisplays: () => inner.loadDisplays(),
    saveDisplay: (page, value) => inner.saveDisplay(page, value),
    close: () => inner.close(),
    unsaved: inner.unsaved,
  };
}

let workspaceId = "";
let seq = 0;
const open: Persistence[] = [];

async function newStore(): Promise<{ store: WorkspaceStore; persistence: Tracked }> {
  const persistence = track(await openPersistence({ userId: ME, workspaceId }));
  open.push(persistence);
  const store = new WorkspaceStore(persistence, { userId: ME });
  await store.load();
  return { store, persistence };
}

async function outboxInDb(): Promise<Transaction[]> {
  const db = await openDB(databaseName(ME, workspaceId));
  const outbox = (await db.getAll("outbox")) as Transaction[];
  db.close();
  return outbox;
}

/** Lets the 200 ms debounce fire, then waits for every write the store started. */
async function settle(persistence: Tracked): Promise<void> {
  await vi.advanceTimersByTimeAsync(200);
  await Promise.all([...persistence.writes, ...persistence.outboxWrites]);
}

beforeEach(() => {
  // fake-indexeddb schedules with setImmediate, so only the timers the debounce uses are faked.
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  workspaceId = `ws-${++seq}`;
});

afterEach(() => {
  for (const p of open.splice(0)) p.close();
  vi.useRealTimers();
});

describe("workspace store", () => {
  it("optimistic update is visible immediately", async () => {
    const { store } = await newStore();
    store.loadSnapshotPage(fullSnapshot());

    store.applyLocal(update("i1", { title: "New title" }));

    expect(store.issues.get("i1")).toMatchObject({ title: "New title", pending: true, key: "WEB-1" });
    expect(store.pendingTransactions().map((t) => t.id)).toEqual(["tx-i1"]);
  });

  it("rollback restores confirmed value", async () => {
    const { store } = await newStore();
    store.loadSnapshotPage(fullSnapshot());
    store.applyLocal(update("i1", { title: "New title" }));
    store.applyLocal({
      id: "tx-create",
      projectId: "p1",
      ops: [{ kind: "issue.create", issueId: "i9", projectId: "p1", title: "Draft" }],
    });

    store.rollback("tx-i1");
    store.rollback("tx-create");

    expect(store.issues.get("i1")).toMatchObject({ title: "Old title", pending: false });
    expect(store.issues.has("i9")).toBe(false);
    expect(store.pendingTransactions()).toEqual([]);
  });

  it("server change to another field keeps the pending local edit", async () => {
    const { store } = await newStore();
    store.loadSnapshotPage(fullSnapshot());
    store.applyLocal(update("i1", { title: "Local title" }));

    store.applyChanges(W, [change({ syncId: 11, action: "update", data: { description: "Server description", updatedAt: 5 } })]);

    expect(store.issues.get("i1")).toMatchObject({
      title: "Local title",
      description: "Server description",
      pending: true,
    });
  });

  it("server change to the same field is overridden by the pending edit until confirm", async () => {
    const { store } = await newStore();
    store.loadSnapshotPage(fullSnapshot());
    store.applyLocal(update("i1", { title: "Mine" }));

    // The server applied our transaction first (11), then another client's edit of the same field (12).
    store.applyChanges(W, [
      change({ syncId: 11, txId: "tx-i1", actor: { userId: ME, via: null }, action: "update", data: { title: "Mine" } }),
      change({ syncId: 12, action: "update", data: { title: "Theirs" } }),
    ]);
    expect(store.issues.get("i1")).toMatchObject({ title: "Mine", pending: true });

    store.confirm(ack("tx-i1", 11));

    expect(store.issues.get("i1")).toMatchObject({ title: "Theirs", pending: false });
    expect(store.pendingTransactions()).toEqual([]);
  });

  it("optimistic create shows provisional key until ack", async () => {
    const { store, persistence } = await newStore();
    store.loadSnapshotPage(fullSnapshot());

    store.applyLocal({
      id: "tx-create",
      projectId: "p1",
      ops: [{ kind: "issue.create", issueId: "i7", projectId: "p1", title: "Fresh" }],
    });
    expect(store.issues.get("i7")).toMatchObject({
      title: "Fresh",
      number: null,
      key: null,
      pending: true,
      stateId: "s2", // the first unstarted state, as the server picks it
      creatorId: ME,
    });

    // The ack can arrive before the change itself (a socket still catching up).
    store.confirm(ack("tx-create", 11, [{ issueId: "i7", key: "WEB-7" }]));
    expect(store.issues.get("i7")).toMatchObject({ title: "Fresh", number: 7, key: "WEB-7", pending: false });
    expect(store.pendingTransactions()).toEqual([]);

    store.applyChanges(W, [
      change({
        syncId: 11,
        txId: "tx-create",
        entityId: "i7",
        action: "insert",
        data: { ...issue({ id: "i7", number: 7, title: "Fresh", createdAt: 9, updatedAt: 9 }) },
      }),
    ]);
    expect(store.issues.get("i7")).toMatchObject({ number: 7, key: "WEB-7", createdAt: 9, pending: false });

    // Nothing is left to resend after a reload.
    await settle(persistence);
    const reloaded = await newStore();
    expect(reloaded.store.pendingTransactions()).toEqual([]);
    expect(reloaded.store.issues.get("i7")).toMatchObject({ key: "WEB-7" });
  });

  it("persisted state reloads with lastSyncIds, loadedProjects and outbox", async () => {
    const { store, persistence } = await newStore();
    store.loadSnapshotPage(fullSnapshot());
    store.applyChanges(W, [change({ syncId: 12, action: "update", data: { description: "Server" } })]);
    const tx = update("i1", { title: "Pending" });
    store.applyLocal(tx);
    await settle(persistence);

    const { store: reloaded } = await newStore();

    expect(reloaded.lastSyncIds).toEqual({ [W]: 12 });
    expect(reloaded.loadedProjects).toEqual({ [W]: ["p1", "p2"] });
    expect(reloaded.pendingTransactions()).toEqual([tx]);
    expect(reloaded.issues.get("i1")).toMatchObject({ title: "Pending", description: "Server", pending: true });
    expect(reloaded.members.get(ME)).toEqual(member);
    expect(reloaded.projectMembers.get("p2\u0000u1")).toEqual(pm2);
    expect([...reloaded.workflowStates.keys()].sort()).toEqual(["s1", "s2", "s3"]);
    expect(reloaded.projects.get("p2")).toEqual(p2);
  });

  it("cursor is never persisted ahead of rows", async () => {
    const { store, persistence } = await newStore();
    store.loadSnapshotPage(fullSnapshot());
    await settle(persistence);

    store.applyChanges(W, [change({ syncId: 11, action: "update", data: { title: "Newer" } })]);
    store.loadBackfillPage(
      W,
      page({
        syncId: 11,
        entities: [
          { entity: "project", rows: [{ ...p1, id: "p3", key: "OPS" }] },
          { entity: "issue", rows: [{ ...issue({ id: "i3", projectId: "p3" }) }] },
        ],
      }),
    );
    store.markProjectsLoaded(W, ["p3"]);

    // Reload before the debounced write: the old cursor, with the old rows.
    const early = await newStore();
    expect(early.store.lastSyncIds).toEqual({ [W]: 10 });
    expect(early.store.loadedProjects).toEqual({ [W]: ["p1", "p2"] });
    expect(early.store.issues.get("i1")?.title).toBe("Old title");
    expect(early.store.issues.has("i3")).toBe(false);

    await settle(persistence);
    const late = await newStore();
    expect(late.store.lastSyncIds).toEqual({ [W]: 11 });
    expect(late.store.loadedProjects).toEqual({ [W]: ["p1", "p2", "p3"] });
    expect(late.store.issues.get("i1")?.title).toBe("Newer");
    expect(late.store.issues.get("i3")).toMatchObject({ key: "OPS-1" });
  });

  it("outbox is written without the debounce", async () => {
    const { store, persistence } = await newStore();
    store.loadSnapshotPage(fullSnapshot());
    const tx = update("i1", { title: "Now" });

    store.applyLocal(tx);
    await Promise.all(persistence.outboxWrites); // timers not advanced

    const db = await openDB(databaseName(ME, workspaceId));
    const outbox = await db.getAll("outbox");
    const entities = await db.count("entities");
    db.close();
    expect(outbox).toEqual([tx]);
    expect(entities).toBe(0); // the snapshot rows are still waiting on the debounce
  });

  it("update with another projectId is ignored", async () => {
    const { store } = await newStore();
    store.loadSnapshotPage(fullSnapshot());

    store.applyChanges(W, [
      change({ syncId: 11, projectId: "p2", action: "update", data: { title: "Wrong project" } }),
      change({ syncId: 12, projectId: "p2", action: "delete", data: {} }),
    ]);

    expect(store.issues.get("i1")).toMatchObject({ title: "Old title", projectId: "p1" });
    expect(store.lastSyncIds[W]).toBe(12);
  });

  it("insert moves an entity to its new project", async () => {
    const { store } = await newStore();
    store.loadSnapshotPage(fullSnapshot());

    store.applyChanges(W, [
      change({ syncId: 11, projectId: "p2", action: "insert", data: { ...i1, projectId: "p2", number: 4, stateId: "s3" } }),
      // The old project's late update no longer applies.
      change({ syncId: 12, projectId: "p1", action: "update", data: { title: "Stale" } }),
    ]);

    expect(store.issues.get("i1")).toMatchObject({ projectId: "p2", number: 4, key: "API-4", title: "Old title" });
  });

  it("lastSyncId is stored per object", async () => {
    const { store, persistence } = await newStore();
    store.loadSnapshotPage(fullSnapshot());
    const projectObject = `${W}:p2`;

    store.applyChanges(projectObject, [change({ syncId: 3, entityId: "i2", projectId: "p2", action: "update", data: { title: "A" } })]);
    store.applyChanges(W, [change({ syncId: 11, action: "update", data: { title: "B" } })]);

    expect(store.lastSyncIds).toEqual({ [W]: 11, [projectObject]: 3 });
    await settle(persistence);
    expect((await newStore()).store.lastSyncIds).toEqual({ [W]: 11, [projectObject]: 3 });
  });

  it("interrupted snapshot restarts on next start", async () => {
    const { store, persistence } = await newStore();
    store.loadSnapshotPage(
      page({
        object: W,
        syncId: 10,
        nextCursor: "c1",
        entities: [{ entity: "project", rows: [{ ...p1 }, { ...p2 }] }],
      }),
    );
    store.loadSnapshotPage(page({ nextCursor: "c2", entities: [{ entity: "issue", rows: [{ ...i1 }] }] }));
    await settle(persistence);

    const { store: restarted, persistence: again } = await newStore();
    expect(restarted.lastSyncIds[W]).toBeUndefined();
    expect(restarted.loadedProjects[W]).toBeUndefined();

    // The restart replaces whatever the interrupted pages left behind.
    restarted.loadSnapshotPage(
      page({ object: W, syncId: 14, nextCursor: "d1", entities: [{ entity: "project", rows: [{ ...p1 }] }] }),
    );
    restarted.loadSnapshotPage(page({ entities: [{ entity: "issue", rows: [{ ...i1, title: "Fresh" }] }] }));
    expect(restarted.lastSyncIds).toEqual({ [W]: 14 });
    expect(restarted.loadedProjects).toEqual({ [W]: ["p1"] });
    expect(restarted.projects.has("p2")).toBe(false);
    expect(restarted.issues.get("i1")?.title).toBe("Fresh");

    await settle(again);
    const done = await newStore();
    expect(done.store.lastSyncIds).toEqual({ [W]: 14 });
    expect(done.store.loadedProjects).toEqual({ [W]: ["p1"] });
  });

  it("dropProject removes the project's rows and outbox txs", async () => {
    const { store, persistence } = await newStore();
    store.loadSnapshotPage(fullSnapshot());
    const keep = update("i1", { title: "Kept" });
    const drop = update("i2", { title: "Dropped" }, "tx-i2", "p2");
    store.applyLocal(keep);
    store.applyLocal(drop);
    store.applyLocal({
      id: "tx-new",
      projectId: "p2",
      ops: [{ kind: "issue.create", issueId: "i8", projectId: "p2", title: "Unsent" }],
    });

    store.dropProject(W, "p2");

    expect(store.projects.has("p2")).toBe(false);
    expect(store.issues.has("i2")).toBe(false);
    expect(store.issues.has("i8")).toBe(false);
    expect(store.projectMembers.size).toBe(0);
    expect([...store.workflowStates.keys()].sort()).toEqual(["s1", "s2"]);
    expect(store.projects.has("p1")).toBe(true);
    expect(store.members.has(ME)).toBe(true);
    expect(store.issues.get("i1")).toMatchObject({ title: "Kept" });
    expect(store.pendingTransactions()).toEqual([keep]);
    expect(store.loadedProjects).toEqual({ [W]: ["p1"] });

    await settle(persistence);
    const { store: reloaded } = await newStore();
    expect(reloaded.pendingTransactions()).toEqual([keep]);
    expect(reloaded.issues.has("i2")).toBe(false);
    expect(reloaded.loadedProjects).toEqual({ [W]: ["p1"] });
  });

  it("backfill pages leave the cursor alone", async () => {
    const { store } = await newStore();
    store.loadSnapshotPage(fullSnapshot());

    store.loadBackfillPage(
      W,
      page({
        syncId: 20,
        nextCursor: "b1",
        entities: [
          { entity: "project", rows: [{ ...p1, id: "p3", key: "OPS" }] },
          { entity: "issue", rows: [{ ...issue({ id: "i3", projectId: "p3", number: 2 }) }] },
        ],
      }),
    );
    store.loadBackfillPage(W, page({ entities: [] }));

    expect(store.lastSyncIds).toEqual({ [W]: 10 });
    expect(store.loadedProjects).toEqual({ [W]: ["p1", "p2"] });
    expect(store.issues.get("i3")).toMatchObject({ key: "OPS-2" });

    store.markProjectsLoaded(W, ["p3"]);
    expect(store.loadedProjects).toEqual({ [W]: ["p1", "p2", "p3"] });
  });

  it("clearObject clears only that object's entities and cursor", async () => {
    const { store } = await newStore();
    store.loadSnapshotPage(fullSnapshot());
    const projectObject = `${W}:p2`;
    store.applyChanges(projectObject, [
      change({ syncId: 4, entityId: "i5", projectId: "p2", action: "insert", data: { ...issue({ id: "i5", projectId: "p2" }) } }),
    ]);

    store.clearObject(W);

    expect(store.lastSyncIds).toEqual({ [projectObject]: 4 });
    expect(store.loadedProjects).toEqual({});
    expect([...store.issues.keys()]).toEqual(["i5"]);
    expect(store.projects.size).toBe(0);
    expect(store.members.size).toBe(0);
  });

  it("a project key change rekeys its issues", async () => {
    const { store } = await newStore();
    store.loadSnapshotPage(fullSnapshot());

    store.applyChanges(W, [change({ syncId: 11, entity: "project", entityId: "p1", action: "update", data: { key: "APP" } })]);

    expect(store.issues.get("i1")?.key).toBe("APP-1");
    expect(store.issues.get("i2")?.key).toBe("API-1");
  });

  it("a resent transaction's ack retires it when its changes arrived first", async () => {
    const { store } = await newStore();
    store.loadSnapshotPage(fullSnapshot());
    store.applyLocal(update("i1", { title: "Mine" }));
    // Catch-up after a reconnect delivers the transaction's change before the replayed ack.
    store.applyChanges(W, [change({ syncId: 11, txId: "tx-i1", action: "update", data: { title: "Mine" } })]);
    store.applyChanges(W, [change({ syncId: 12, action: "update", data: { title: "Later" } })]);

    store.confirm(ack("tx-i1", 11));

    expect(store.issues.get("i1")).toMatchObject({ title: "Later", pending: false });
  });

  it("two stores on the same database keep each other's outbox txs", async () => {
    // Two tabs of one workspace share its database.
    const a = await newStore();
    const b = await newStore();
    a.store.loadSnapshotPage(fullSnapshot());
    b.store.loadSnapshotPage(fullSnapshot());
    const mine = update("i1", { title: "A" }, "tx-a");
    const theirs = update("i2", { title: "B" }, "tx-b", "p2");
    const third = update("i1", { title: "C" }, "tx-c");

    a.store.applyLocal(mine);
    b.store.applyLocal(theirs);
    a.store.applyLocal(third);
    await Promise.all([...a.persistence.outboxWrites, ...b.persistence.outboxWrites]);
    expect(await outboxInDb()).toEqual([mine, theirs, third]);

    a.store.confirm(ack("tx-a", 11));
    await Promise.all(a.persistence.outboxWrites);
    expect(await outboxInDb()).toEqual([theirs, third]);

    // A tab opened now adopts every persisted transaction, in order, whichever tab made it.
    const c = await newStore();
    expect(c.store.pendingTransactions()).toEqual([theirs, third]);

    b.store.rollback("tx-b");
    a.store.dropProject(W, "p1");
    await Promise.all([...a.persistence.outboxWrites, ...b.persistence.outboxWrites]);
    expect(await outboxInDb()).toEqual([]);
  });

  it("advanceCursor moves the cursor forward only", async () => {
    const { store, persistence } = await newStore();
    expect(() => store.advanceCursor(W, 5)).toThrow(/no cursor/);
    store.loadSnapshotPage(fullSnapshot());
    await settle(persistence);

    store.advanceCursor(W, 15);
    store.advanceCursor(W, 12);
    expect(store.lastSyncIds).toEqual({ [W]: 15 });

    // Persisted on the same debounce as rows, so never ahead of them.
    expect((await newStore()).store.lastSyncIds).toEqual({ [W]: 10 });
    await settle(persistence);
    expect((await newStore()).store.lastSyncIds).toEqual({ [W]: 15 });
  });

  it("changes are refused while the object's snapshot is unfinished", async () => {
    const { store, persistence } = await newStore();
    store.loadSnapshotPage(
      page({ object: W, syncId: 10, nextCursor: "c1", entities: [{ entity: "project", rows: [{ ...p1 }] }] }),
    );
    const early = [change({ syncId: 11, action: "update", data: { title: "Early" } })];

    // Applying these would set the cursor before the snapshot's last page.
    expect(() => store.applyChanges(W, early)).toThrow(/snapshot/);
    expect(() => store.advanceCursor(W, 11)).toThrow(/snapshot/);
    expect(store.lastSyncIds).toEqual({});

    // Also after a reload that finds the unfinished snapshot.
    await settle(persistence);
    const { store: reloaded } = await newStore();
    expect(() => reloaded.applyChanges(W, early)).toThrow(/snapshot/);

    store.loadSnapshotPage(page({ entities: [{ entity: "issue", rows: [{ ...i1 }] }] }));
    expect(store.lastSyncIds).toEqual({ [W]: 10 });
    store.applyChanges(W, [change({ syncId: 11, action: "update", data: { title: "After" } })]);
    expect(store.issues.get("i1")?.title).toBe("After");
    expect(store.lastSyncIds).toEqual({ [W]: 11 });
  });

  it("clearProjects removes those projects' rows and keeps their pending txs", async () => {
    const { store, persistence } = await newStore();
    store.loadSnapshotPage(fullSnapshot());
    const pendingTx = update("i2", { title: "Pending" }, "tx-i2", "p2");
    store.applyLocal(pendingTx);

    store.clearProjects(W, ["p2"]);

    expect(store.projects.has("p2")).toBe(false);
    expect(store.issues.has("i2")).toBe(false);
    expect(store.projectMembers.size).toBe(0);
    expect([...store.workflowStates.keys()].sort()).toEqual(["s1", "s2"]);
    expect(store.members.has(ME)).toBe(true);
    expect(store.issues.get("i1")).toMatchObject({ title: "Old title" });
    expect(store.pendingTransactions()).toEqual([pendingTx]);
    expect(store.loadedProjects).toEqual({ [W]: ["p1", "p2"] }); // the caller decides what is loaded
    await settle(persistence);
    expect(await outboxInDb()).toEqual([pendingTx]);
  });

  it("projectsHeld lists the projects with rows or pending txs", async () => {
    const { store } = await newStore();
    expect(store.projectsHeld(W)).toEqual(new Set());
    store.loadSnapshotPage(
      page({ object: W, syncId: 10, entities: [{ entity: "member", rows: [{ ...member }] }, { entity: "issue", rows: [{ ...i1 }] }] }),
    );
    store.applyLocal({ id: "tx-new", projectId: "p9", ops: [{ kind: "issue.create", issueId: "i9", projectId: "p9", title: "N" }] });

    expect(store.projectsHeld(W)).toEqual(new Set(["p1", "p9"]));
    expect(store.projectsHeld(`${W}:p1`)).toEqual(new Set(["p9"])); // pending txs are not per object
  });

  it("reconcileOutbox drops txs another tab settled", async () => {
    const a = await newStore();
    a.store.loadSnapshotPage(fullSnapshot());
    const settled = update("i1", { title: "Settled elsewhere" }, "tx-settled");
    const open = update("i2", { title: "Still open" }, "tx-open", "p2");
    a.store.applyLocal(settled);
    a.store.applyLocal(open);
    await Promise.all(a.persistence.outboxWrites);

    // Another tab (here: a second store on the database) adopted both, then got tx-settled's reject.
    const b = await newStore();
    b.store.rollback("tx-settled");
    await Promise.all(b.persistence.outboxWrites);

    const reconciling = a.store.reconcileOutbox();
    const later = update("i1", { title: "Made during the read" }, "tx-later");
    a.store.applyLocal(later);
    await reconciling;

    expect(a.store.pendingTransactions()).toEqual([open, later]);
    expect(a.store.issues.get("i1")).toMatchObject({ title: "Made during the read", pending: true });
    expect(a.store.issues.get("i2")).toMatchObject({ title: "Still open", pending: true });
    a.store.rollback("tx-later");
    expect(a.store.issues.get("i1")).toMatchObject({ title: "Old title", pending: false });
  });

  it("a version 1 outbox is carried into version 2", async () => {
    const tx1 = update("i1", { title: "One" }, "tx-1");
    const tx2 = update("i1", { title: "Two" }, "tx-2");
    const v1 = await openDB(databaseName(ME, workspaceId), 1, {
      upgrade(db) {
        db.createObjectStore("entities", { keyPath: ["entity", "id"] });
        db.createObjectStore("outbox");
        db.createObjectStore("meta");
      },
    });
    await v1.put("outbox", tx1, 0);
    await v1.put("outbox", tx2, 1);
    v1.close();

    const { store, persistence } = await newStore();
    expect(DB_VERSION).toBe(2);
    expect(store.pendingTransactions()).toEqual([tx1, tx2]);
    store.loadSnapshotPage(fullSnapshot());
    store.confirm(ack("tx-1", 11));
    await settle(persistence);
    expect(await outboxInDb()).toEqual([tx2]);
  });
  it("the snapshot carries activity, and the store derives lines for later field and label changes", async () => {
    const { store, persistence } = await newStore();
    const actor = JSON.stringify({ userId: "u2", via: null });
    const snapshotLine: Activity = {
      id: "a1",
      issueId: "i1",
      projectId: "p1",
      actor,
      field: "stateId",
      fromValue: JSON.stringify("s1"),
      toValue: JSON.stringify("s2"),
      createdAt: 5,
    };
    const snap = fullSnapshot();
    snap.entities.push(
      { entity: "label", rows: [{ ...bug }, { ...docs }] },
      { entity: "issue_label", rows: [{ issueId: "i1", labelId: "l1", projectId: "p1" }] },
      { entity: "activity", rows: [{ ...snapshotLine }] },
    );
    store.loadSnapshotPage(snap);
    const key = (a: Pick<Activity, "issueId" | "createdAt" | "id">) => `${a.issueId}\u0000${a.createdAt}\u0000${a.id}`;
    expect([...store.activity.values()]).toEqual([snapshotLine]);

    const via = { userId: "u3", via: "Claude Code" };
    store.applyChanges(W, [
      // `description` is set to its current value: no line for it. `updatedAt` never gives one.
      change({ syncId: 11, action: "update", data: { title: "New title", priority: 2, description: "Old description", updatedAt: 50 } }),
      // addLabel: the issue's updatedAt, then the link.
      change({ syncId: 12, action: "update", data: { updatedAt: 60 }, actor: via }),
      change({
        syncId: 13,
        action: "insert",
        entity: "issue_label",
        entityId: "i1\u0000l2",
        data: { issueId: "i1", labelId: "l2", projectId: "p1" },
        actor: via,
      }),
      // removeLabel.
      change({ syncId: 14, action: "update", data: { updatedAt: 70 } }),
      change({ syncId: 15, action: "delete", entity: "issue_label", entityId: "i1\u0000l1", data: {} }),
    ]);
    const line = (over: Partial<Activity> & Pick<Activity, "id" | "field" | "createdAt">): Activity => ({
      issueId: "i1",
      projectId: "p1",
      actor,
      fromValue: null,
      toValue: null,
      ...over,
    });
    const expected = [
      snapshotLine,
      line({ id: "11:priority", field: "priority", fromValue: "0", toValue: "2", createdAt: 50 }),
      line({ id: "11:title", field: "title", fromValue: JSON.stringify("Old title"), toValue: JSON.stringify("New title"), createdAt: 50 }),
      line({ id: "13:labels", field: "labels", fromValue: "[]", toValue: JSON.stringify(["l2"]), createdAt: 60, actor: JSON.stringify(via) }),
      line({ id: "15:labels", field: "labels", fromValue: JSON.stringify(["l1"]), toValue: "[]", createdAt: 70 }),
    ];
    const lines = [...store.activity.values()].sort((a, b) => a.createdAt - b.createdAt || a.field.localeCompare(b.field));
    expect(lines).toEqual(expected);
    expect([...store.activity.keys()].sort()).toEqual(expected.map(key).sort());
    expect(store.labelIds.get("i1")).toEqual(new Set(["l2"]));

    // Derived lines are stored like rows: they survive a reload...
    await settle(persistence);
    const reloaded = await newStore();
    expect([...reloaded.store.activity.keys()].sort()).toEqual(expected.map(key).sort());
    // ...and a resnapshot drops them with the rows.
    store.clearObject(W);
    expect(store.activity.size).toBe(0);
    expect(store.labelIds.size).toBe(0);
  });

  it("an issue moved in from a project this client did not see derives no label lines (Task 3.10)", async () => {
    const { store } = await newStore();
    store.loadSnapshotPage(fullSnapshot());
    const moved = { ...issue({ id: "i9", number: 7 }) };
    store.applyChanges(W, [
      // An issue.move into p1: the issue and its label link as inserts, under one transaction, no issue update.
      change({ syncId: 21, txId: "move-1", action: "insert", entityId: "i9", data: { ...moved } as Change["data"] }),
      change({ syncId: 22, txId: "move-1", action: "insert", entity: "issue_label", entityId: "i9\u0000l1", data: { issueId: "i9", labelId: "l1", projectId: "p1" } }),
    ]);
    expect(store.issues.get("i9")).toBeDefined();
    expect(store.labelIds.get("i9")).toEqual(new Set(["l1"]));
    expect(store.activityOf("i9")).toEqual([]);
    // A create with a label (an MCP create_issue): the link follows the issue's updatedAt, so its line is derived.
    store.applyChanges(W, [
      change({ syncId: 23, txId: "create-1", action: "insert", entityId: "i8", data: { ...moved, id: "i8", number: 8 } as Change["data"] }),
      change({ syncId: 24, txId: "create-1", action: "update", entityId: "i8", data: { updatedAt: 90 } }),
      change({ syncId: 25, txId: "create-1", action: "insert", entity: "issue_label", entityId: "i8\u0000l1", data: { issueId: "i8", labelId: "l1", projectId: "p1" } }),
    ]);
    expect(store.activityOf("i8").map((a) => a.field)).toEqual(["labels"]);
  });

  it("a move whose changes arrive in two frames still derives no label lines", async () => {
    const { store } = await newStore();
    store.loadSnapshotPage(fullSnapshot());
    const moved = { ...issue({ id: "i9", number: 7 }) };
    // The frame ends after the issue's insert; its label links come in the next one.
    store.applyChanges(W, [change({ syncId: 21, txId: "move-1", action: "insert", entityId: "i9", data: { ...moved } as Change["data"] })]);
    store.applyChanges(W, [
      change({ syncId: 22, txId: "move-1", action: "insert", entity: "issue_label", entityId: "i9\u0000l1", data: { issueId: "i9", labelId: "l1", projectId: "p1" } }),
      change({ syncId: 23, txId: "move-1", action: "insert", entity: "issue_label", entityId: "i9\u0000l2", data: { issueId: "i9", labelId: "l2", projectId: "p1" } }),
    ]);
    expect(store.labelIds.get("i9")).toEqual(new Set(["l1", "l2"]));
    expect(store.activityOf("i9")).toEqual([]);
    // Once another transaction starts, the marker is gone: a later label add on the issue gets its line.
    store.applyChanges(W, [
      change({ syncId: 24, txId: "edit-1", action: "update", entityId: "i9", data: { updatedAt: 95 } }),
      change({ syncId: 25, txId: "edit-1", action: "insert", entity: "issue_label", entityId: "i9\u0000l3", data: { issueId: "i9", labelId: "l3", projectId: "p1" } }),
    ]);
    expect(store.activityOf("i9").map((a) => a.field)).toEqual(["labels"]);
  });

  it("a change the snapshot already holds as the server's activity row derives no second line", async () => {
    const { store } = await newStore();
    const actor = JSON.stringify({ userId: "u2", via: null });
    // An edit and a label add committed after i1's issue page but before its activity pages: the snapshot
    // holds the old issue row and links, and the server's rows for both changes (random ids).
    const stateRow: Activity = { id: crypto.randomUUID(), issueId: "i1", projectId: "p1", actor, field: "stateId", fromValue: JSON.stringify("s2"), toValue: JSON.stringify("s3"), createdAt: 50 };
    const labelRow: Activity = { id: crypto.randomUUID(), issueId: "i1", projectId: "p1", actor, field: "labels", fromValue: "[]", toValue: JSON.stringify(["l2"]), createdAt: 60 };
    const snap = fullSnapshot();
    snap.entities.push({ entity: "label", rows: [{ ...bug }, { ...docs }] }, { entity: "activity", rows: [{ ...stateRow }, { ...labelRow }] });
    store.loadSnapshotPage(snap);
    // The catch-up from page 1's syncId brings the same changes.
    store.applyChanges(W, [
      change({ syncId: 11, action: "update", data: { stateId: "s3", updatedAt: 50 } }),
      change({ syncId: 12, action: "update", data: { updatedAt: 60 } }),
      change({ syncId: 13, action: "insert", entity: "issue_label", entityId: "i1\u0000l2", data: { issueId: "i1", labelId: "l2", projectId: "p1" } }),
      // A later change the snapshot does not hold still gets its line.
      change({ syncId: 14, action: "update", data: { stateId: "s2", updatedAt: 70 } }),
    ]);
    const lines = store.activityOf("i1").sort((a, b) => a.createdAt - b.createdAt);
    expect(lines.map((l) => [l.id, l.field, l.createdAt])).toEqual([
      [stateRow.id, "stateId", 50],
      [labelRow.id, "labels", 60],
      ["14:stateId", "stateId", 70],
    ]);
  });

  it("the store derives no line and keeps updatedAt for a sortOrder-only patch", async () => {
    const { store } = await newStore();
    store.loadSnapshotPage(fullSnapshot());

    // Optimistic: the placement shows at once, and updatedAt stays (a drag never reorders "updated" lists).
    store.applyLocal(update("i1", { sortOrder: 2.5 }, "tx-place"));
    expect(store.issues.get("i1")).toMatchObject({ sortOrder: 2.5, updatedAt: 1, pending: true });
    store.confirm(ack("tx-place", 11));

    // The server's change carries sortOrder alone: no activity line, updatedAt kept.
    store.applyChanges(W, [change({ syncId: 11, action: "update", data: { sortOrder: 2.5 }, actor: { userId: ME, via: null } })]);
    expect(store.issues.get("i1")).toMatchObject({ sortOrder: 2.5, updatedAt: 1, pending: false });
    expect(store.activity.size).toBe(0);

    // A mixed patch: a line for the state, none for the placement; an optimistic mixed patch bumps updatedAt.
    store.applyChanges(W, [change({ syncId: 12, action: "update", data: { stateId: "s1", sortOrder: -1, updatedAt: 40 } })]);
    expect([...store.activity.values()].map((a) => a.field)).toEqual(["stateId"]);
    expect(store.issues.get("i1")).toMatchObject({ sortOrder: -1, updatedAt: 40 });
    vi.spyOn(Date, "now").mockReturnValue(1000);
    store.applyLocal(update("i1", { priority: 3, sortOrder: 9 }, "tx-mixed"));
    expect(store.issues.get("i1")).toMatchObject({ sortOrder: 9, priority: 3, updatedAt: 1000 });
    vi.restoreAllMocks();
  });

  it("labelIds indexes each issue's labels, pending adds and removes included", async () => {
    const { store } = await newStore();
    const snap = fullSnapshot();
    snap.entities.push(
      { entity: "label", rows: [{ ...bug }, { ...docs }] },
      { entity: "issue_label", rows: [{ issueId: "i1", labelId: "l1", projectId: "p1" }] },
    );
    store.loadSnapshotPage(snap);
    expect(store.labelIds.get("i1")).toEqual(new Set(["l1"]));
    expect(store.labelIds.has("i2")).toBe(false);

    const add: Transaction = { id: "tx-add", projectId: "p1", ops: [{ kind: "issue.addLabel", issueId: "i1", labelId: "l2" }] };
    store.applyLocal(add);
    expect(store.labelIds.get("i1")).toEqual(new Set(["l1", "l2"]));
    expect(store.issueLabels.get("i1\u0000l2")).toEqual({ issueId: "i1", labelId: "l2", projectId: "p1" });
    store.rollback("tx-add");
    expect(store.labelIds.get("i1")).toEqual(new Set(["l1"]));

    store.applyLocal({ id: "tx-rm", projectId: "p1", ops: [{ kind: "issue.removeLabel", issueId: "i1", labelId: "l1" }] });
    expect(store.labelIds.has("i1")).toBe(false);
    // Removing a label the issue does not have changes nothing.
    store.applyLocal({ id: "tx-rm2", projectId: "p2", ops: [{ kind: "issue.removeLabel", issueId: "i2", labelId: "l1" }] });
    expect(store.labelIds.has("i2")).toBe(false);
  });

  it("comments and labels show at once, as the server would apply them", async () => {
    const { store } = await newStore();
    const snap = fullSnapshot();
    snap.entities.push(
      { entity: "label", rows: [{ ...bug }] },
      {
        entity: "comment",
        rows: [{ id: "c-other", issueId: "i1", projectId: "p1", authorId: "u2", via: null, body: "Theirs", createdAt: 1, updatedAt: 1 }],
      },
    );
    store.loadSnapshotPage(snap);

    store.applyLocal({ id: "tx-c", projectId: "p1", ops: [{ kind: "comment.create", commentId: "c1", issueId: "i1", body: "Mine" }] });
    expect(store.comments.get("c1")).toMatchObject({ issueId: "i1", projectId: "p1", authorId: ME, via: null, body: "Mine" });
    store.applyLocal({ id: "tx-e", projectId: "p1", ops: [{ kind: "comment.update", commentId: "c1", body: "Mine, edited" }] });
    expect(store.comments.get("c1")?.body).toBe("Mine, edited");
    // Only the author edits a comment.
    store.applyLocal({ id: "tx-e2", projectId: "p1", ops: [{ kind: "comment.update", commentId: "c-other", body: "Hijacked" }] });
    expect(store.comments.get("c-other")?.body).toBe("Theirs");

    store.applyLocal({ id: "tx-l", projectId: null, ops: [{ kind: "label.create", labelId: "l9", name: "New", color: "teal" }] });
    expect(store.labels.get("l9")).toEqual({ id: "l9", name: "New", color: "teal", archivedAt: null });
    store.applyLocal({ id: "tx-l2", projectId: null, ops: [{ kind: "label.update", labelId: "l1", patch: { color: "blue" } }] });
    expect(store.labels.get("l1")).toEqual({ ...bug, color: "blue" });
    store.applyLocal(update("i1", { priority: 1 }, "tx-p"));
    expect(store.issues.get("i1")).toMatchObject({ priority: 1, pending: true });
  });

  it("a store written by the previous schema resnapshots and keeps its outbox", async () => {
    const tx1 = update("i1", { title: "Unsent" }, "tx-unsent");
    // A Phase 1 database: IndexedDB version 2, rows without `priority`, no store schema version.
    const old = await openDB(databaseName(ME, workspaceId), DB_VERSION, {
      upgrade(db) {
        db.createObjectStore("entities", { keyPath: ["entity", "id"] });
        db.createObjectStore("meta");
        db.createObjectStore("outbox", { autoIncrement: true }).createIndex("id", "id", { unique: true });
      },
    });
    const phase1Issue: Record<string, unknown> = { ...i1 };
    delete phase1Issue.priority;
    await old.put("entities", { entity: "issue", id: "i1", object: W, row: phase1Issue });
    await old.put("meta", 10, `lastSyncId:${W}`);
    await old.put("meta", ["p1"], `loadedProjects:${W}`);
    await old.add("outbox", tx1);
    old.close();

    const { store, persistence } = await newStore();
    expect(store.lastSyncIds).toEqual({});
    expect(store.loadedProjects).toEqual({});
    expect(store.issues.size).toBe(0);
    expect(store.pendingTransactions()).toEqual([tx1]);
    expect(await outboxInDb()).toEqual([tx1]);
    expect(STORE_SCHEMA_VERSION).toBe(8);

    // The resnapshot it now needs; the next start keeps what it loads.
    store.loadSnapshotPage(fullSnapshot());
    await settle(persistence);
    const next = await newStore();
    expect(next.store.lastSyncIds).toEqual({ [W]: 10 });
    expect(next.store.issues.get("i1")).toMatchObject({ priority: 0, title: "Unsent", pending: true });
  });

  it("a store written by the previous schema (3, before attachments) resnapshots and keeps its outbox", async () => {
    const tx1 = update("i1", { title: "Unsent" }, "tx-unsent");
    const old = await openDB(databaseName(ME, workspaceId), DB_VERSION, {
      upgrade(db) {
        db.createObjectStore("entities", { keyPath: ["entity", "id"] });
        db.createObjectStore("meta");
        db.createObjectStore("outbox", { autoIncrement: true }).createIndex("id", "id", { unique: true });
      },
    });
    await old.put("entities", { entity: "issue", id: "i1", object: W, row: { ...i1 } });
    await old.put("meta", 3, "storeSchema");
    await old.put("meta", 10, `lastSyncId:${W}`);
    await old.add("outbox", tx1);
    old.close();

    const { store } = await newStore();
    // Its catch-up would never carry the attachments it missed: it loads a snapshot again.
    expect(store.lastSyncIds).toEqual({});
    expect(store.issues.size).toBe(0);
    expect(store.pendingTransactions()).toEqual([tx1]);
    expect(await outboxInDb()).toEqual([tx1]);
  });

  it("a store written by the previous schema (4, before sortOrder) resnapshots and keeps its outbox", async () => {
    const tx1 = update("i1", { title: "Unsent" }, "tx-unsent");
    const old = await openDB(databaseName(ME, workspaceId), DB_VERSION, {
      upgrade(db) {
        db.createObjectStore("entities", { keyPath: ["entity", "id"] });
        db.createObjectStore("meta");
        db.createObjectStore("outbox", { autoIncrement: true }).createIndex("id", "id", { unique: true });
      },
    });
    const v4Issue: Record<string, unknown> = { ...i1 };
    delete v4Issue.sortOrder;
    await old.put("entities", { entity: "issue", id: "i1", object: W, row: v4Issue });
    await old.put("meta", 4, "storeSchema");
    await old.put("meta", 10, `lastSyncId:${W}`);
    await old.add("outbox", tx1);
    old.close();

    const { store } = await newStore();
    // Its rows lack sortOrder and its catch-up would never carry it: it loads a snapshot again.
    expect(store.lastSyncIds).toEqual({});
    expect(store.issues.size).toBe(0);
    expect(store.pendingTransactions()).toEqual([tx1]);
    expect(await outboxInDb()).toEqual([tx1]);
  });

  it("attachments: a removed one is hidden, a pending removal hides it at once, a rollback shows it again", async () => {
    const { store, persistence } = await newStore();
    const file = (id: string, over: Partial<Attachment> = {}): Attachment => ({
      id,
      issueId: "i1",
      projectId: "p1",
      name: `${id}.png`,
      contentType: "image/png",
      size: 10,
      uploaderId: "u2",
      createdAt: 1,
      removedAt: null,
      ...over,
    });
    const snap = fullSnapshot();
    snap.entities.push({ entity: "attachment", rows: [{ ...file("a1") }, { ...file("a2") }] });
    store.loadSnapshotPage(snap);
    expect([...store.attachments.keys()].sort()).toEqual(["a1", "a2"]);

    // Another client removed a2: the logged update hides it.
    store.applyChanges(W, [change({ syncId: 11, entity: "attachment", entityId: "a2", action: "update", data: { removedAt: 5 } })]);
    expect([...store.attachments.keys()]).toEqual(["a1"]);
    // An upload elsewhere arrives as an insert.
    store.applyChanges(W, [change({ syncId: 12, entity: "attachment", entityId: "a3", action: "insert", data: { ...file("a3") } })]);
    expect([...store.attachments.keys()].sort()).toEqual(["a1", "a3"]);

    store.applyLocal({ id: "tx-rm", projectId: "p1", ops: [{ kind: "attachment.remove", attachmentId: "a1" }] });
    expect([...store.attachments.keys()]).toEqual(["a3"]);
    store.rollback("tx-rm");
    expect(store.attachments.get("a1")).toEqual(file("a1"));

    // Removed rows survive a reload hidden.
    await settle(persistence);
    const next = await newStore();
    expect([...next.store.attachments.keys()].sort()).toEqual(["a1", "a3"]);
  });

  it("per issue, the visible comments, activity lines and attachments, kept in step", async () => {
    const { store } = await newStore();
    const snap = fullSnapshot();
    const line: Activity = { id: "a-1", issueId: "i1", projectId: "p1", actor: '{"userId":"u2","via":null}', field: "priority", fromValue: "0", toValue: "2", createdAt: 3 };
    const file: Attachment = { id: "f1", issueId: "i1", projectId: "p1", name: "f.png", contentType: "image/png", size: 1, uploaderId: "u2", createdAt: 2, removedAt: null };
    snap.entities.push(
      { entity: "comment", rows: [{ id: "c0", issueId: "i2", projectId: "p2", authorId: "u2", via: null, body: "Other issue", createdAt: 1, updatedAt: 1 }] },
      { entity: "activity", rows: [{ ...line }] },
      { entity: "attachment", rows: [{ ...file }] },
    );
    store.loadSnapshotPage(snap);
    expect(store.commentsOf("i1")).toEqual([]);
    expect(store.commentsOf("i2").map((c) => c.id)).toEqual(["c0"]);
    expect(store.activityOf("i1")).toEqual([line]);
    expect(store.attachmentsOf("i1")).toEqual([file]);

    // A pending comment shows at once, and an edit replaces it in place.
    store.applyLocal({ id: "tx-c", projectId: "p1", ops: [{ kind: "comment.create", commentId: "c1", issueId: "i1", body: "Mine" }] });
    store.applyLocal({ id: "tx-e", projectId: "p1", ops: [{ kind: "comment.update", commentId: "c1", body: "Mine, edited" }] });
    expect(store.commentsOf("i1").map((c) => c.body)).toEqual(["Mine, edited"]);
    store.rollback("tx-c");
    expect(store.commentsOf("i1")).toEqual([]);

    // A derived line joins the issue's activity; a removed attachment leaves its list.
    store.applyChanges(W, [change({ syncId: 11, action: "update", data: { title: "New title", updatedAt: 5 } })]);
    expect(store.activityOf("i1").map((a) => a.field).sort()).toEqual(["priority", "title"]);
    store.applyChanges(W, [change({ syncId: 12, entity: "attachment", entityId: "f1", action: "update", data: { removedAt: 6 } })]);
    expect(store.attachmentsOf("i1")).toEqual([]);

    store.clearObject(W);
    expect(store.activityOf("i1")).toEqual([]);
    expect(store.commentsOf("i2")).toEqual([]);
  });

  it("pendingFieldsOf names the fields an unacknowledged update changes", async () => {
    const { store } = await newStore();
    store.loadSnapshotPage(fullSnapshot());
    expect(store.pendingFieldsOf("i1").size).toBe(0);
    store.applyLocal(update("i1", { priority: 1, title: "Edited" }, "tx-a"));
    store.applyLocal(update("i1", { assigneeId: ME }, "tx-b"));
    expect([...store.pendingFieldsOf("i1")].sort()).toEqual(["assigneeId", "priority", "title"]);
    store.confirm(ack("tx-a", 11));
    expect([...store.pendingFieldsOf("i1")]).toEqual(["assigneeId"]);
    store.rollback("tx-b");
    expect(store.pendingFieldsOf("i1").size).toBe(0);
  });

  it("a pending comment and pending label adds are named until acknowledged", async () => {
    const { store } = await newStore();
    const snap = fullSnapshot();
    snap.entities.push({ entity: "label", rows: [{ ...bug }, { ...docs }] });
    store.loadSnapshotPage(snap);
    store.applyLocal({ id: "tx-c", projectId: "p1", ops: [{ kind: "comment.create", commentId: "c1", issueId: "i1", body: "Mine" }] });
    store.applyLocal({ id: "tx-l", projectId: "p1", ops: [{ kind: "issue.addLabel", issueId: "i1", labelId: "l1" }] });
    expect(store.commentPending("c1")).toBe(true);
    expect([...store.pendingLabelIdsOf("i1")]).toEqual(["l1"]);
    store.confirm(ack("tx-c", 11));
    store.confirm(ack("tx-l", 12));
    expect(store.commentPending("c1")).toBe(false);
    expect(store.pendingLabelIdsOf("i1").size).toBe(0);
  });

  it("attachmentKnown says whether the store holds the row, shown or removed", async () => {
    const { store } = await newStore();
    store.loadSnapshotPage(fullSnapshot());
    const row: Attachment = { id: "f1", issueId: "i1", projectId: "p1", name: "f.png", contentType: "image/png", size: 1, uploaderId: ME, createdAt: 2, removedAt: null };
    expect(store.attachmentKnown("f1")).toBe(false);
    store.applyChanges(W, [change({ syncId: 11, entity: "attachment", entityId: "f1", action: "insert", data: { ...row } })]);
    expect(store.attachmentKnown("f1")).toBe(true);
    // Removed (here optimistically): hidden from the list, still known.
    store.applyLocal({ id: "tx-rm", projectId: "p1", ops: [{ kind: "attachment.remove", attachmentId: "f1" }] });
    expect(store.attachmentsOf("i1")).toEqual([]);
    expect(store.attachmentKnown("f1")).toBe(true);
    // An upload removed elsewhere before this client saw it arrives already removed: known too.
    store.applyChanges(W, [change({ syncId: 12, entity: "attachment", entityId: "f2", action: "insert", data: { ...row, id: "f2", removedAt: 9 } })]);
    expect(store.attachmentKnown("f2")).toBe(true);
  });

  it("member and project ops show at once, as the server would apply them", async () => {
    const { store } = await newStore();
    const snap = fullSnapshot();
    const other: Member = { userId: "u2", role: "member", name: "Bo", image: null, joinedAt: 2 };
    snap.entities[0]!.rows.push({ ...other });
    snap.entities[2]!.rows.push({ projectId: "p2", userId: "u2" });
    store.loadSnapshotPage(snap);

    store.applyLocal({ id: "tx-role", projectId: null, ops: [{ kind: "member.setRole", userId: "u2", role: "admin" }] });
    expect(store.members.get("u2")?.role).toBe("admin");

    store.applyLocal({
      id: "tx-new",
      projectId: null,
      ops: [{ kind: "project.create", projectId: "p9", key: "OPS", name: "Ops", visibility: "private", color: "teal" }],
    });
    expect(store.projects.get("p9")).toMatchObject({ id: "p9", key: "OPS", name: "Ops", visibility: "private", color: "teal", archivedAt: null });

    store.applyLocal({ id: "tx-upd", projectId: null, ops: [{ kind: "project.update", projectId: "p1", patch: { key: "SITE", color: "olive" } }] });
    expect(store.projects.get("p1")).toMatchObject({ key: "SITE", name: "Web", color: "olive" });
    // Its issues are rekeyed with it.
    expect(store.issues.get("i1")?.key).toBe("SITE-1");

    // The whole set is replaced: u2 leaves p2, ME stays, u3 joins.
    store.applyLocal({ id: "tx-pm", projectId: null, ops: [{ kind: "project.setMembers", projectId: "p2", userIds: [ME, "u3"] }] });
    const membersOf = (projectId: string) =>
      [...store.projectMembers.values()].filter((m) => m.projectId === projectId).map((m) => m.userId).sort();
    expect(membersOf("p2")).toEqual([ME, "u3"]);

    // Rolled back, the confirmed rows show again.
    for (const id of ["tx-role", "tx-new", "tx-upd", "tx-pm"]) store.rollback(id);
    expect(store.members.get("u2")?.role).toBe("member");
    expect(store.projects.has("p9")).toBe(false);
    expect(store.projects.get("p1")).toMatchObject({ key: "WEB", color: "red" });
    expect(store.issues.get("i1")?.key).toBe("WEB-1");
    expect(membersOf("p2")).toEqual([ME, "u2"]);
  });

  it("a pending project.setMembers still applies over a server change to the set", async () => {
    const { store } = await newStore();
    store.loadSnapshotPage(fullSnapshot());
    store.applyLocal({ id: "tx-pm", projectId: null, ops: [{ kind: "project.setMembers", projectId: "p2", userIds: ["u3"] }] });
    // Another admin adds u4 meanwhile: the pending set wins until the server answers.
    store.applyChanges(W, [
      change({ syncId: 11, entity: "project_member", entityId: "p2\u0000u4", projectId: "p2", action: "insert", data: { projectId: "p2", userId: "u4" } }),
    ]);
    const membersOf = () => [...store.projectMembers.values()].filter((m) => m.projectId === "p2").map((m) => m.userId).sort();
    expect(membersOf()).toEqual(["u3"]);
    store.rollback("tx-pm");
    expect(membersOf()).toEqual([ME, "u4"]);
  });
});

describe("notifications", () => {
  const note = (id: string, over: Partial<Notification> = {}): Notification => ({
    id,
    createdAt: 100,
    projectId: "p1",
    issueId: "i1",
    kind: "assigned",
    actor: { userId: "u2", via: null },
    readAt: null,
    ...over,
  });
  const read = (id: string, txId = `tx-read-${id}`): Transaction => ({
    id: txId,
    projectId: null,
    ops: [{ kind: "notification.markRead", createdAt: 100, id }],
  });

  it("the unread count leaves out a loaded notification whose issue is deleted, and counts it again on restore", async () => {
    const { store } = await newStore();
    store.loadSnapshotPage(fullSnapshot());
    store.loadNotificationPage({ items: [note("n1"), note("n2", { issueId: "i2", projectId: "p2" }), note("n3", { readAt: 50 })], nextCursor: null, unread: 2 }, { older: false, keepUnread: false });
    expect(store.unreadCount).toBe(2);
    // Deleted (here optimistically, then confirmed): its unread notification no longer counts; a read one never did.
    store.applyLocal({ id: "tx-del", projectId: "p1", ops: [{ kind: "issue.delete", issueId: "i1" }] });
    expect(store.unreadCount).toBe(1);
    store.confirm(ack("tx-del", 11));
    store.applyChanges(W, [change({ syncId: 11, txId: "tx-del", action: "update", data: { deletedAt: 70, deletedBy: ME, updatedAt: 70 } })]);
    expect(store.unreadCount).toBe(1);
    // Restored: it counts again.
    store.applyChanges(W, [change({ syncId: 12, action: "update", data: { deletedAt: null, deletedBy: null, updatedAt: 80 } })]);
    expect(store.unreadCount).toBe(2);
  });

  it("a page and a push merge by id, and a pending markRead shows at once and rolls back", async () => {
    const { store } = await newStore();
    expect(store.notificationsLoaded).toBe(false);
    store.loadNotificationPage({ items: [note("n1"), note("n2", { readAt: 50 })], nextCursor: "100:n2", unread: 1 }, { older: false, keepUnread: false });
    expect(store.notificationsLoaded).toBe(true);
    expect(store.olderNotificationsCursor).toBe("100:n2");
    expect(store.unreadCount).toBe(1);

    store.mergeNotifications({ unread: 2, items: [note("n3", { createdAt: 200 })] });
    expect([...store.notifications.keys()].sort()).toEqual(["n1", "n2", "n3"]);
    expect(store.unreadCount).toBe(2);

    store.applyLocal(read("n3"));
    expect(store.notifications.get("n3")?.readAt).not.toBeNull();
    expect(store.unreadCount).toBe(1);
    // Marking an already read row changes nothing.
    store.applyLocal(read("n2"));
    expect(store.notifications.get("n2")?.readAt).toBe(50);
    expect(store.unreadCount).toBe(1);

    store.rollback("tx-read-n3");
    expect(store.notifications.get("n3")?.readAt).toBeNull();
    expect(store.unreadCount).toBe(2);
  });

  it("the read push and the ack settle a markRead without a flicker; the ack alone also keeps it read", async () => {
    const { store } = await newStore();
    store.loadSnapshotPage(fullSnapshot());
    store.mergeNotifications({ unread: 2, items: [note("n1"), note("n2")] });

    // The usual order: the push (to every tab of the user), then the ack.
    store.applyLocal(read("n1"));
    store.mergeNotifications({ unread: 1, read: [{ createdAt: 100, id: "n1" }] });
    expect(store.unreadCount).toBe(1);
    store.confirm(ack("tx-read-n1", 10));
    expect(store.pendingTransactions()).toEqual([]);
    expect(store.notifications.get("n1")?.readAt).not.toBeNull();
    expect(store.unreadCount).toBe(1);

    // A push that never came: the ack keeps the row read and the count down.
    store.applyLocal(read("n2"));
    store.confirm(ack("tx-read-n2", 10));
    expect(store.notifications.get("n2")?.readAt).not.toBeNull();
    expect(store.unreadCount).toBe(0);
  });

  it("another tab's read arrives as a push; a later page never makes a read row unread", async () => {
    const { store } = await newStore();
    store.mergeNotifications({ unread: 1, items: [note("n1")] });
    store.mergeNotifications({ unread: 0, read: [{ createdAt: 100, id: "n1" }] });
    expect(store.notifications.get("n1")?.readAt).not.toBeNull();
    // A first page fetched before that read: its row is still unread, and a push overtook its count.
    store.loadNotificationPage({ items: [note("n1")], nextCursor: null, unread: 1 }, { older: false, keepUnread: true });
    expect(store.notifications.get("n1")?.readAt).not.toBeNull();
    expect(store.unreadCount).toBe(0);
  });

  it("older pages move the cursor on; a later first page leaves it", async () => {
    const { store } = await newStore();
    store.loadNotificationPage({ items: [note("n9", { createdAt: 900 })], nextCursor: "900:n9", unread: 0 }, { older: false, keepUnread: false });
    store.loadNotificationPage({ items: [note("n8", { createdAt: 800 })], nextCursor: "800:n8", unread: 0 }, { older: true, keepUnread: false });
    expect(store.olderNotificationsCursor).toBe("800:n8");
    // A reconnect asks for the first page again.
    store.loadNotificationPage({ items: [note("n9", { createdAt: 900 })], nextCursor: "900:n9", unread: 0 }, { older: false, keepUnread: false });
    expect(store.olderNotificationsCursor).toBe("800:n8");
    store.loadNotificationPage({ items: [note("n7", { createdAt: 700 })], nextCursor: null, unread: 0 }, { older: true, keepUnread: false });
    expect(store.olderNotificationsCursor).toBeNull();
    expect(store.notifications.size).toBe(3);
  });

  it("a pending markRead waits in the outbox and applies once its row is loaded", async () => {
    const first = await newStore();
    first.store.applyLocal(read("n1"));
    await settle(first.persistence);
    const { store } = await newStore();
    expect(store.pendingTransactions().map((t) => t.id)).toEqual(["tx-read-n1"]);
    store.loadNotificationPage({ items: [note("n1")], nextCursor: null, unread: 1 }, { older: false, keepUnread: false });
    expect(store.notifications.get("n1")?.readAt).not.toBeNull();
    expect(store.unreadCount).toBe(0);
  });
});

describe("Task 3.8: soft delete, trash and restore", () => {
  const op = (id: string, ops: Transaction["ops"], projectId: string | null = "p1"): Transaction => ({ id, projectId, ops });
  const trash = (store: WorkspaceStore) => store.trash.map((i) => i.id);

  it("a client that snapshots while an issue is deleted shows it in Trash and restores it", async () => {
    const { store } = await newStore();
    const snapshot = fullSnapshot();
    const deleted = { ...i1, deletedAt: 50, deletedBy: "u2", updatedAt: 50 };
    snapshot.entities = snapshot.entities.map((g) => (g.entity === "issue" ? { ...g, rows: [{ ...deleted }, { ...i2 }] } : g));
    store.loadSnapshotPage(snapshot);
    // The store holds the deleted issue (with its key) and lists it in the Trash only.
    expect(store.issues.get("i1")).toMatchObject({ key: "WEB-1", deletedAt: 50, deletedBy: "u2" });
    expect(trash(store)).toEqual(["i1"]);

    store.applyLocal(op("tx-restore", [{ kind: "issue.restore", issueId: "i1" }]));
    expect(store.issues.get("i1")).toMatchObject({ deletedAt: null, deletedBy: null, pending: true, key: "WEB-1" });
    expect(trash(store)).toEqual([]);

    store.confirm(ack("tx-restore", 11));
    store.applyChanges(W, [change({ syncId: 11, txId: "tx-restore", actor: { userId: ME, via: null }, action: "update", data: { deletedAt: null, deletedBy: null, updatedAt: 60 } })]);
    expect(store.issues.get("i1")).toMatchObject({ deletedAt: null, pending: false, key: "WEB-1", updatedAt: 60 });
    expect(store.pendingTransactions()).toEqual([]);
    expect(trash(store)).toEqual([]);
    // The restore's activity line, derived from the change.
    expect(store.activityOf("i1")).toEqual([expect.objectContaining({ field: "deletedAt", fromValue: "50", toValue: "null", createdAt: 60 })]);
  });

  it("restore brings it back with its key", async () => {
    const { store } = await newStore();
    store.loadSnapshotPage(fullSnapshot());
    store.applyLocal(op("tx-del", [{ kind: "issue.delete", issueId: "i1" }]));
    expect(store.issues.get("i1")).toMatchObject({ deletedBy: ME, deletedAt: expect.any(Number), pending: true, key: "WEB-1" });
    expect(trash(store)).toEqual(["i1"]);
    store.confirm(ack("tx-del", 11));
    store.applyChanges(W, [change({ syncId: 11, txId: "tx-del", action: "update", data: { deletedAt: 70, deletedBy: ME, updatedAt: 70 } })]);
    expect(store.issues.get("i1")).toMatchObject({ deletedAt: 70, pending: false, key: "WEB-1" });

    store.applyLocal(op("tx-restore", [{ kind: "issue.restore", issueId: "i1" }]));
    store.confirm(ack("tx-restore", 12));
    store.applyChanges(W, [change({ syncId: 12, txId: "tx-restore", action: "update", data: { deletedAt: null, deletedBy: null, updatedAt: 80 } })]);
    expect(store.issues.get("i1")).toMatchObject({ id: "i1", key: "WEB-1", number: 1, deletedAt: null, pending: false });
    expect(trash(store)).toEqual([]);
  });

  it("the Trash lists the newest deletion first, and a rejected delete puts the issue back", async () => {
    const { store } = await newStore();
    store.loadSnapshotPage(fullSnapshot());
    store.applyChanges(W, [change({ syncId: 11, action: "update", data: { deletedAt: 100, deletedBy: "u2", updatedAt: 100 } })]);
    store.applyChanges(W, [change({ syncId: 12, entityId: "i2", projectId: "p2", action: "update", data: { deletedAt: 200, deletedBy: "u2", updatedAt: 200 } })]);
    expect(trash(store)).toEqual(["i2", "i1"]);
    store.applyChanges(W, [change({ syncId: 13, action: "update", data: { deletedAt: null, deletedBy: null, updatedAt: 300 } })]);
    expect(trash(store)).toEqual(["i2"]);

    store.applyLocal(op("tx-del", [{ kind: "issue.delete", issueId: "i1" }]));
    expect(trash(store)).toEqual(["i1", "i2"]);
    store.rollback("tx-del");
    expect(trash(store)).toEqual(["i2"]);
    expect(store.issues.get("i1")).toMatchObject({ deletedAt: null, pending: false });
  });

  it("archive ops apply optimistically to issues, projects and labels", async () => {
    const { store } = await newStore();
    const snapshot = fullSnapshot();
    snapshot.entities.push({ entity: "label", rows: [{ ...bug }] });
    store.loadSnapshotPage(snapshot);
    store.applyLocal(op("tx-a", [{ kind: "issue.archive", issueId: "i1", archived: true }]));
    expect(store.issues.get("i1")).toMatchObject({ archivedAt: expect.any(Number), pending: true });
    store.applyLocal(op("tx-p", [{ kind: "project.archive", projectId: "p2", archived: true }], null));
    store.applyLocal(op("tx-l", [{ kind: "label.archive", labelId: "l1", archived: true }], null));
    expect(store.projects.get("p2")?.archivedAt).toEqual(expect.any(Number));
    expect(store.labels.get("l1")?.archivedAt).toEqual(expect.any(Number));
    store.applyLocal(op("tx-a2", [{ kind: "issue.archive", issueId: "i1", archived: false }]));
    expect(store.issues.get("i1")?.archivedAt).toBeNull();
    // Archiving is not deleting.
    expect(trash(store)).toEqual([]);
  });
});

describe("saved searches (Task 3.7)", () => {
  const search = { id: "ss1", ownerId: ME, name: "My bugs", query: "assignee: me label: bug", shared: false, createdAt: 5 };
  const ssChange = (over: Partial<Change> & Pick<Change, "syncId" | "action" | "data">): Change =>
    change({ entity: "saved_search", entityId: "ss1", projectId: null, ...over });

  it("a create shows at once, an update and a delete apply, and the server's rows win", async () => {
    const { store } = await newStore();
    store.loadSnapshotPage(fullSnapshot());
    store.applyLocal({ id: "tx-c", projectId: null, ops: [{ kind: "savedSearch.create", savedSearchId: "ss1", name: "My bugs", query: search.query, shared: false }] });
    expect(store.savedSearches.get("ss1")).toMatchObject({ id: "ss1", ownerId: ME, name: "My bugs", query: search.query, shared: false });
    store.confirm(ack("tx-c", 11));
    store.applyChanges(W, [ssChange({ syncId: 11, txId: "tx-c", action: "insert", data: { ...search } })]);
    expect(store.savedSearches.get("ss1")).toEqual(search);

    store.applyLocal({ id: "tx-u", projectId: null, ops: [{ kind: "savedSearch.update", savedSearchId: "ss1", patch: { name: "Bugs", shared: true } }] });
    expect(store.savedSearches.get("ss1")).toMatchObject({ name: "Bugs", shared: true });
    store.rollback("tx-u");
    expect(store.savedSearches.get("ss1")).toEqual(search);

    store.applyLocal({ id: "tx-d", projectId: null, ops: [{ kind: "savedSearch.delete", savedSearchId: "ss1" }] });
    expect(store.savedSearches.has("ss1")).toBe(false);
    store.rollback("tx-d");
    expect(store.savedSearches.has("ss1")).toBe(true);
  });

  it("another member's shared search arrives as an insert and leaves with a delete when unshared", async () => {
    const { store } = await newStore();
    store.loadSnapshotPage(fullSnapshot());
    const theirs = { ...search, ownerId: "u2", shared: true };
    store.applyChanges(W, [ssChange({ syncId: 11, action: "insert", data: theirs })]);
    expect(store.savedSearches.get("ss1")).toEqual(theirs);
    // Only its owner edits it: an optimistic edit of someone else's search changes nothing.
    store.applyLocal({ id: "tx-x", projectId: null, ops: [{ kind: "savedSearch.update", savedSearchId: "ss1", patch: { name: "Mine" } }] });
    expect(store.savedSearches.get("ss1")?.name).toBe("My bugs");
    store.rollback("tx-x");
    store.applyChanges(W, [ssChange({ syncId: 12, action: "delete", data: {} })]);
    expect(store.savedSearches.has("ss1")).toBe(false);
    // An owner or admin may unshare or delete someone else's shared view (M2): optimistically too.
    store.applyChanges(W, [ssChange({ syncId: 20, action: "insert", data: theirs }), change({ syncId: 21, entity: "member", entityId: ME, projectId: null, action: "update", data: { role: "admin" } })]);
    store.applyLocal({ id: "tx-u2", projectId: null, ops: [{ kind: "savedSearch.update", savedSearchId: "ss1", patch: { shared: false } }] });
    expect(store.savedSearches.get("ss1")?.shared).toBe(false);
    store.rollback("tx-u2");
    store.applyLocal({ id: "tx-d2", projectId: null, ops: [{ kind: "savedSearch.delete", savedSearchId: "ss1" }] });
    expect(store.savedSearches.has("ss1")).toBe(false);
    store.rollback("tx-d2");
    store.applyChanges(W, [ssChange({ syncId: 22, action: "delete", data: {} })]);
    // An update for a row this store does not hold is not applied (a client applies an update only to a row it holds).
    store.applyChanges(W, [ssChange({ syncId: 13, action: "update", data: { name: "Ghost" } })]);
    expect(store.savedSearches.has("ss1")).toBe(false);
  });
});
