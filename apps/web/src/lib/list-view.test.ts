import "fake-indexeddb/auto";
import type { Issue, WorkflowState } from "@filigree/domain";
import type { SnapshotPage } from "@filigree/sync";
import { autorun } from "mobx";
import { afterEach, describe, expect, it } from "vitest";
import { openPersistence, type Persistence } from "@/store/persist";
import { WorkspaceStore } from "@/store/workspace-store";
import { DEFAULT_DISPLAY, EMPTY_FILTER } from "./display";
import { listView, type ListInputs } from "./list-view";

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

async function storeWith(issues: Issue[]): Promise<WorkspaceStore> {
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
