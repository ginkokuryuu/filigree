import "fake-indexeddb/auto";
import type { Transaction } from "@filigree/sync";
import { openDB } from "idb";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installErrorReporting, type ClientErrorReport } from "@/perf/report-errors";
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
  vi.restoreAllMocks();
  await Promise.all(open.splice(0).map((p) => p.close()));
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

const projectRow = (id: string) => ({
  entity: "project" as const,
  id,
  object: WORKSPACE,
  row: { id, key: id.toUpperCase(), name: id, visibility: "workspace", createdAt: 1, archivedAt: null, color: null },
});

describe("display settings and writes (Task 2.5)", () => {
  it("a database with only display meta counts as empty", async () => {
    const p = await persistenceOf("x");
    const settings = { layout: "board", groupBy: "state", orderBy: "manual", properties: ["key"] };
    await p.saveDisplay("/w/acme/issues?project=WEB", settings);
    // Display settings are not workspace data: the first load still takes a full snapshot.
    expect(await p.load()).toBeNull();
    expect(await p.loadDisplay("/w/acme/issues?project=WEB")).toEqual(settings);
    expect(await p.loadDisplay("/w/acme/issues")).toBeUndefined();
  });

  it("display settings survive a store schema reset", async () => {
    const p = await persistenceOf("x");
    await p.saveDisplay("/w/acme/issues", { layout: "board" });
    await p.save({ put: [projectRow("p1")], lastSyncIds: { [WORKSPACE]: 3 } });
    await p.close();
    // An older bundle's rows: the reset clears entities and cursors, and keeps the display settings.
    const db = await openDB(databaseName("x", WORKSPACE));
    await db.put("meta", 1, "storeSchema");
    db.close();
    const again = await persistenceOf("x");
    expect(await again.load()).toBeNull();
    expect(await again.loadDisplay("/w/acme/issues")).toEqual({ layout: "board" });
  });

  it("a failed flush is retried", async () => {
    const p = await persistenceOf("x");
    // The first write transaction fails (a full disk, a closing connection); the next one works.
    const transaction = vi.spyOn(IDBDatabase.prototype, "transaction");
    transaction.mockImplementationOnce(() => {
      throw new DOMException("The quota was exceeded", "QuotaExceededError");
    });
    await expect(p.save({ put: [projectRow("p1")], lastSyncIds: { [WORKSPACE]: 3 } })).rejects.toThrow(/quota/);
    transaction.mockRestore();
    // No later save comes along to carry the batch: the persistence retries it on its own.
    await vi.waitFor(
      async () => {
        const db = await openDB(databaseName("x", WORKSPACE));
        const rows = await db.getAll("entities");
        db.close();
        expect(rows.map((r: { id: string }) => r.id)).toEqual(["p1"]);
      },
      { timeout: 3000, interval: 50 },
    );
    expect((await p.load())?.lastSyncIds).toEqual({ [WORKSPACE]: 3 });
  });

  it("close() flushes pending writes", async () => {
    const p = await persistenceOf("x");
    const saved = p.save({ put: [projectRow("p1")], lastSyncIds: { [WORKSPACE]: 5 } });
    // Closed inside the debounce: the queued batch is written first, then the database closes.
    await p.close();
    await saved;
    const again = await persistenceOf("x");
    const state = await again.load();
    expect(state?.entities.map((e) => e.id)).toEqual(["p1"]);
    expect(state?.lastSyncIds).toEqual({ [WORKSPACE]: 5 });
  });
});

describe("unsaved writes (Task 2.9)", () => {
  /** Reports sent through an installed reporter, and its uninstall. */
  function reports(): { sent: ClientErrorReport[]; stop: () => void } {
    const sent: ClientErrorReport[] = [];
    const stop = installErrorReporting({
      target: new EventTarget(),
      origin: "https://filigree.test",
      route: () => "/w/$slug/issues",
      release: "rel-1",
      send: (body) => (sent.push(JSON.parse(body) as ClientErrorReport), Promise.resolve()),
    });
    return { sent, stop };
  }

  it("a failed row write is unsaved, reported once, until its retry writes it", async () => {
    const { sent, stop } = reports();
    try {
      const p = await persistenceOf("x");
      expect(p.unsaved.any).toBe(false);
      // The write and its first retry fail; the second retry works.
      const transaction = vi.spyOn(IDBDatabase.prototype, "transaction");
      const full = () => {
        throw new DOMException("The quota was exceeded", "QuotaExceededError");
      };
      transaction.mockImplementationOnce(full).mockImplementationOnce(full);
      await expect(p.save({ put: [projectRow("p1")] })).rejects.toThrow(/quota/);
      expect(p.unsaved.any).toBe(true);
      await vi.waitFor(() => expect(p.unsaved.any).toBe(false), { timeout: 3000, interval: 20 });
      expect(sent).toEqual([{ message: "local store write failed (rows): QuotaExceededError", route: "/w/$slug/issues", release: "rel-1" }]);
    } finally {
      stop();
    }
  });

  it("a failed display write is unsaved until that page's settings are written", async () => {
    const { sent, stop } = reports();
    try {
      const p = await persistenceOf("x");
      vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementationOnce(() => {
        throw new DOMException("The quota was exceeded", "QuotaExceededError");
      });
      await expect(p.saveDisplay("/w/acme/issues", { layout: "board" })).rejects.toThrow(/quota/);
      expect(p.unsaved.any).toBe(true);
      // Another page's settings do not make it good; this page's do.
      await p.saveDisplay("/w/acme/my-issues", { layout: "list" });
      expect(p.unsaved.any).toBe(true);
      await p.saveDisplay("/w/acme/issues", { layout: "board" });
      expect(p.unsaved.any).toBe(false);
      // The page (with the workspace's slug) is not in the report.
      expect(sent).toEqual([expect.objectContaining({ message: "local store write failed (display settings): QuotaExceededError" })]);
    } finally {
      stop();
    }
  });

  it("an outbox write that failed is no longer unsaved once the transaction leaves the outbox", async () => {
    const { stop } = reports();
    try {
      const p = await persistenceOf("x");
      vi.spyOn(IDBDatabase.prototype, "transaction").mockImplementationOnce(() => {
        throw new DOMException("The quota was exceeded", "QuotaExceededError");
      });
      await expect(p.putOutbox(tx)).rejects.toThrow(/quota/);
      expect(p.unsaved.any).toBe(true);
      // Acknowledged (or rolled back) before any retry: nothing is left to save.
      await p.deleteOutbox([tx.id]);
      expect(p.unsaved.any).toBe(false);
    } finally {
      stop();
    }
  });
});
