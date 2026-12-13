import "fake-indexeddb/auto";
import type { Transaction } from "@filigree/sync";
import { openDB } from "idb";
import { afterEach, describe, expect, it } from "vitest";
import { databaseName, deleteLocalDatabases, openPersistence, type Persistence } from "./persist";
import { WorkspaceStore } from "./workspace-store";

const WORKSPACE = "w1";
const open: Persistence[] = [];

async function persistenceOf(userId: string): Promise<Persistence> {
  const p = await openPersistence({ userId, workspaceId: WORKSPACE });
  open.push(p);
  return p;
}

const tx: Transaction = {
  id: "0190f000-0000-7000-8000-000000000001",
  projectId: "p1",
  ops: [{ kind: "issue.update", issueId: "i1", patch: { title: "X's unsent edit" } }],
};

/** User X's copy of the workspace: a project, a private issue, a cursor and an unsent transaction. */
async function seedUserX(): Promise<void> {
  const p = await persistenceOf("x");
  await p.save({
    put: [
      {
        entity: "project",
        id: "p1",
        object: WORKSPACE,
        row: { id: "p1", key: "PRIV", name: "Private", visibility: "private", createdAt: 1, archivedAt: null },
      },
      {
        entity: "issue",
        id: "i1",
        object: WORKSPACE,
        row: {
          id: "i1",
          projectId: "p1",
          number: 1,
          title: "X's private issue",
          description: "",
          stateId: "s1",
          assigneeId: null,
          creatorId: "x",
          createdAt: 1,
          updatedAt: 1,
        },
      },
    ],
    lastSyncIds: { [WORKSPACE]: 7 },
    loadedProjects: { [WORKSPACE]: ["p1"] },
  });
  await p.putOutbox(tx);
}

const filigreeDatabases = async () =>
  (await indexedDB.databases()).map((d) => d.name).filter((n) => n?.startsWith("filigree:"));

afterEach(async () => {
  for (const p of open.splice(0)) p.close();
  await deleteLocalDatabases();
});

describe("local databases", () => {
  it("a workspace opened as another user shows none of the first user's rows or outbox", async () => {
    await seedUserX();
    expect(databaseName("x", WORKSPACE)).not.toBe(databaseName("y", WORKSPACE));

    // X still finds their copy.
    const x = new WorkspaceStore(await persistenceOf("x"), { userId: "x" });
    await x.load();
    expect(x.issues.get("i1")?.title).toBe("X's unsent edit");
    expect(x.pendingTransactions().map((t) => t.id)).toEqual([tx.id]);

    // Y, on the same browser and workspace, starts empty: no rows, no cursor, no outbox.
    const yPersistence = await persistenceOf("y");
    expect(await yPersistence.load()).toBeNull();
    expect(await yPersistence.loadOutbox()).toEqual([]);
    const y = new WorkspaceStore(yPersistence, { userId: "y" });
    await y.load();
    expect(y.issues.size).toBe(0);
    expect(y.projects.size).toBe(0);
    expect(y.lastSyncIds).toEqual({});
    expect(y.pendingTransactions()).toEqual([]);
  });

  it("deleteLocalDatabases removes every Filigree database, open ones too", async () => {
    await seedUserX();
    await persistenceOf("y"); // left open: the deletion must not wait on it
    const other = await openDB("another-app", 1, {
      upgrade(db) {
        db.createObjectStore("kept");
      },
    });
    other.close();
    expect((await filigreeDatabases()).sort()).toEqual([databaseName("x", WORKSPACE), databaseName("y", WORKSPACE)]);

    await deleteLocalDatabases();

    expect(await filigreeDatabases()).toEqual([]);
    expect((await indexedDB.databases()).map((d) => d.name)).toContain("another-app");
    // A user who opens the workspace again starts from nothing.
    expect(await (await persistenceOf("x")).load()).toBeNull();
  });
});
