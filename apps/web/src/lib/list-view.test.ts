import "fake-indexeddb/auto";
import type { Issue, WorkflowState } from "@filigree/domain";
import type { SnapshotPage } from "@filigree/sync";
import { autorun } from "mobx";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openPersistence, type Persistence } from "@/store/persist";
import { WorkspaceStore } from "@/store/workspace-store";
import { DEFAULT_DISPLAY, EMPTY_FILTER } from "./display";
import { findIssue, listView, prepareListViews, type ListInputs } from "./list-view";

const ME = "u1";
const todo: WorkflowState = { id: "s1", projectId: "p1", name: "Todo", category: "unstarted", position: 0 };
const issue = (id: string, number: number, over: Partial<Issue> = {}): Issue => ({
  id,
  projectId: "p1",
  number,
  title: `Issue ${number}`,
  description: "",
  stateId: "s1",
  assigneeId: null,
  creatorId: ME,
  createdAt: number,
  updatedAt: number,
  priority: 0,
  sortOrder: null,
  ...over,
});

const opened: Persistence[] = [];
afterEach(async () => {
  for (const p of opened.splice(0)) await p.close();
});

async function storeWith(issues: Issue[], labels: Record<string, unknown>[] = []): Promise<WorkspaceStore> {
  const persistence = await openPersistence({ userId: ME, workspaceId: `w-${crypto.randomUUID()}` });
  opened.push(persistence);
  const store = new WorkspaceStore(persistence, { userId: ME });
  await store.load();
  const page: SnapshotPage = {
    object: "w1",
    syncId: 1,
    nextCursor: null,
    entities: [
      { entity: "member", rows: [{ userId: ME, role: "member", name: "Ada", image: null, joinedAt: 1 }] },
      { entity: "project", rows: [{ id: "p1", key: "WEB", name: "Web", visibility: "workspace", createdAt: 1, archivedAt: null, color: null }] },
      { entity: "workflow_state", rows: [{ ...todo }] },
      { entity: "issue", rows: issues.map((i) => ({ ...i })) },
      { entity: "label", rows: labels },
    ],
  };
  store.loadSnapshotPage(page);
  return store;
}

const inputs = (over: Partial<ListInputs> = {}): ListInputs => ({
  mine: false,
  userId: ME,
  projectId: "p1",
  display: DEFAULT_DISPLAY,
  filter: EMPTY_FILTER,
  ...over,
});

describe("listView", () => {
  it("derives the page's legend, shown issues and groups", async () => {
    const store = await storeWith([issue("a", 1), issue("b", 2, { assigneeId: ME })]);
    const view = listView(store, inputs());
    expect(view.hasIssues).toBe(true);
    expect(view.shown.map((i) => i.id).sort()).toEqual(["a", "b"]);
    expect(view.entries.map((e) => [e.name, e.issues.length])).toEqual([["Todo", 2]]);
    expect(view.groups.flatMap((g) => g.issueIds)).toHaveLength(2);
    expect(listView(store, inputs({ mine: true })).shown.map((i) => i.id)).toEqual(["b"]);
    expect(listView(store, inputs({ filter: { text: "issue 1", clauses: [] } })).shown.map((i) => i.id)).toEqual(["a"]);
  });

  it("hands the same view back until the inputs or the store change", async () => {
    const store = await storeWith([issue("a", 1)]);
    const first = listView(store, inputs());
    // Equal inputs in new objects: the same view, the same arrays (the list reuses what it built from them).
    expect(listView(store, inputs({ display: { ...DEFAULT_DISPLAY }, filter: { text: "", clauses: [] } }))).toBe(first);
    expect(listView(store, inputs({ filter: { text: "x", clauses: [] } }))).not.toBe(first);
    // Back to the first inputs: still cached.
    expect(listView(store, inputs())).toBe(first);

    store.applyLocal({ id: "tx1", projectId: "p1", ops: [{ kind: "issue.update", issueId: "a", patch: { title: "Renamed" } }] });
    const next = listView(store, inputs());
    expect(next).not.toBe(first);
    expect(next.shown[0]!.title).toBe("Renamed");
  });

  it("a label added to an issue and a cleared object each give a new view", async () => {
    const store = await storeWith([issue("a", 1)], [{ id: "l1", name: "Bug", color: "red", archivedAt: null }]);
    const byLabel = inputs({ filter: { text: "", clauses: [{ field: "label", values: ["l1"] }] } });
    expect(listView(store, byLabel).shown).toHaveLength(0);
    store.applyLocal({ id: "tx1", projectId: "p1", ops: [{ kind: "issue.addLabel", issueId: "a", labelId: "l1" }] });
    expect(listView(store, byLabel).shown.map((i) => i.id)).toEqual(["a"]);

    store.clearObject("w1");
    const cleared = listView(store, inputs());
    expect(cleared.hasIssues).toBe(false);
    expect(cleared.shown).toEqual([]);
  });

  it("a member's edit gives a new view (assignee groups are named by member)", async () => {
    const store = await storeWith([issue("a", 1, { assigneeId: ME })]);
    const byAssignee = inputs({ display: { ...DEFAULT_DISPLAY, groupBy: "assignee" } });
    const before = listView(store, byAssignee);
    expect(before.groups.map((g) => g.label)).toContain("Ada");
    store.applyChanges("w1", [
      { txId: "server-2", actor: { userId: "u2", via: null }, entity: "member", entityId: ME, projectId: null, action: "update", syncId: 2, data: { name: "Ada L." } },
    ]);
    const after = listView(store, byAssignee);
    expect(after).not.toBe(before);
    expect(after.groups.map((g) => g.label)).toContain("Ada L.");
  });

  it("a page observes the store's change counter, not each issue, and re-renders on a change", async () => {
    const store = await storeWith([issue("a", 1), issue("b", 2)]);
    const seen: number[] = [];
    const filter = { text: "issue", clauses: [] };
    const stop = autorun(() => seen.push(listView(store, inputs({ filter })).shown.length));
    store.applyLocal({ id: "tx1", projectId: "p1", ops: [{ kind: "issue.update", issueId: "a", patch: { title: "Renamed" } }] });
    stop();
    expect(seen).toEqual([2, 1]);
  });
});

describe("findIssue", () => {
  it("finds an issue by key or by id from the key index, and follows a key the server assigns", async () => {
    const store = await storeWith([issue("a", 1), issue("b", 2)]);
    expect(findIssue(store, "WEB-2")?.id).toBe("b");
    expect(findIssue(store, "a")?.id).toBe("a");
    expect(findIssue(store, "WEB-9")).toBeUndefined();
    // A pending create has no key until the server assigns one; it is found by id meanwhile.
    store.applyLocal({ id: "tx-c", projectId: "p1", ops: [{ kind: "issue.create", issueId: "c", projectId: "p1", title: "New" }] });
    expect(findIssue(store, "c")?.id).toBe("c");
    expect(store.issues.get("c")?.key).toBeNull();
    // The server's ack assigns the key: the index follows, and the id still works.
    store.confirm({ t: "ack", txId: "tx-c", syncId: 2, created: [{ issueId: "c", key: "WEB-9" }] });
    expect(store.issues.get("c")?.key).toBe("WEB-9");
    expect(findIssue(store, "WEB-9")?.id).toBe("c");
    expect(findIssue(store, "c")?.id).toBe("c");
  });

  it("an issue page waiting for its issue re-renders when it arrives", async () => {
    const store = await storeWith([issue("a", 1)]);
    const seen: (string | undefined)[] = [];
    const stop = autorun(() => seen.push(findIssue(store, "b")?.id));
    store.loadSnapshotPage({ object: "w1", syncId: 2, nextCursor: null, entities: [{ entity: "issue", rows: [{ ...issue("b", 2) }] }] });
    stop();
    expect(seen.at(-1)).toBe("b");
  });
});

describe("prepareListViews", () => {
  it("prepares the pages' views at idle time once the store is quiet, so a first visit gets the prepared view", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const store = await storeWith([issue("a", 1)]);
      const page = inputs({ projectId: undefined });
      let navigating = false;
      const stop = prepareListViews(store, () => [page], () => navigating);
      // From here (the key index is built when the cache is first made), each derive reads the issues once.
      const derive = vi.spyOn(store.issues, "values");
      expect(derive).not.toHaveBeenCalled();
      vi.advanceTimersByTime(400);
      expect(derive).toHaveBeenCalledTimes(1);
      const prepared = listView(store, page);
      expect(derive).toHaveBeenCalledTimes(1);
      expect(listView(store, { ...page, display: { ...DEFAULT_DISPLAY } })).toBe(prepared);
      // A change prepares it again, but not while a navigation is in flight.
      navigating = true;
      store.applyLocal({ id: "tx1", projectId: "p1", ops: [{ kind: "issue.update", issueId: "a", patch: { title: "Renamed" } }] });
      vi.advanceTimersByTime(400);
      expect(derive).toHaveBeenCalledTimes(1);
      navigating = false;
      vi.advanceTimersByTime(100);
      expect(derive).toHaveBeenCalledTimes(2);
      const next = listView(store, page);
      expect(next).not.toBe(prepared);
      expect(next.shown[0]!.title).toBe("Renamed");
      stop();
    } finally {
      vi.useRealTimers();
    }
  });
});
