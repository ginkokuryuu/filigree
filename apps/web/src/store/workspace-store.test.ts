import "fake-indexeddb/auto";
import type { Issue, Member, Project, ProjectMember, WorkflowState } from "@filigree/domain";
import type { AckMessage, Change, EntityName, SnapshotPage, Transaction } from "@filigree/sync";
import { openDB } from "idb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DB_VERSION, databaseName, openPersistence, type Persistence } from "./persist";
import { WorkspaceStore } from "./workspace-store";

const W = "w1";
const ME = "u1";

const member: Member = { userId: ME, role: "member", name: "Ada", image: null, joinedAt: 1 };
const p1: Project = { id: "p1", key: "WEB", name: "Web", visibility: "workspace", createdAt: 1, archivedAt: null };
const p2: Project = { id: "p2", key: "API", name: "Api", visibility: "private", createdAt: 1, archivedAt: null };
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
  ...over,
});
const i1 = issue({ id: "i1" });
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
const update = (issueId: string, patch: Partial<Issue>, id = `tx-${issueId}`, projectId = "p1"): Transaction => ({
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
    close: () => inner.close(),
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
});
