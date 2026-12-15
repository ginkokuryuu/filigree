import "fake-indexeddb/auto";
import type { Issue, WorkflowState } from "@filigree/domain";
import type { SnapshotPage } from "@filigree/sync";
import { autorun } from "mobx";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openPersistence, type Persistence } from "@/store/persist";
import { WorkspaceStore } from "@/store/workspace-store";
import { DEFAULT_DISPLAY, EMPTY_QUERY, liveQuery } from "./display";
import { searchIssues } from "@/components/command-palette";
import { inboxItems } from "@/routes/inbox";
import { findIssue, listView, prepareListViews, prewarmTokens, searchableIssues, sortSteps, type ListInputs } from "./list-view";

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
  deletedAt: null,
  deletedBy: null,
  archivedAt: null,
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
  query: EMPTY_QUERY,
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
    expect(listView(store, inputs({ query: '"issue 1"' })).shown.map((i) => i.id)).toEqual(["a"]);
  });

  it("hands the same view back until the inputs or the store change", async () => {
    const store = await storeWith([issue("a", 1)]);
    const first = listView(store, inputs());
    // Equal inputs in new objects: the same view, the same arrays (the list reuses what it built from them).
    expect(listView(store, inputs({ display: { ...DEFAULT_DISPLAY }, query: "" }))).toBe(first);
    expect(listView(store, inputs({ query: "x" }))).not.toBe(first);
    // Back to the first inputs: still cached.
    expect(listView(store, inputs())).toBe(first);

    store.applyLocal({ id: "tx1", projectId: "p1", ops: [{ kind: "issue.update", issueId: "a", patch: { title: "Renamed" } }] });
    const next = listView(store, inputs());
    expect(next).not.toBe(first);
    expect(next.shown[0]!.title).toBe("Renamed");
  });

  it("a label added to an issue and a cleared object each give a new view", async () => {
    const store = await storeWith([issue("a", 1)], [{ id: "l1", name: "Bug", color: "red", archivedAt: null }]);
    const byLabel = inputs({ query: "label: bug" });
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
    const stop = autorun(() => seen.push(listView(store, inputs({ query: "issue" })).shown.length));
    store.applyLocal({ id: "tx1", projectId: "p1", ops: [{ kind: "issue.update", issueId: "a", patch: { title: "Renamed" } }] });
    stop();
    expect(seen).toEqual([2, 1]);
  });
});

describe("Task 3.7: the query is the one filter model", () => {
  it("typing WEB-12 finds WEB-12", async () => {
    const store = await storeWith([issue("a", 12, { title: "Ship the fix" }), issue("b", 120, { title: "Other" }), issue("c", 3, { title: "Follow-up to WEB-12" })]);
    // The key finds its issue; the title that mentions it matches as text too.
    expect(listView(store, inputs({ query: "WEB-12" })).shown.map((i) => i.id).sort()).toEqual(["a", "c"]);
    expect(listView(store, inputs({ query: "web-12" })).shown.map((i) => i.id).sort()).toEqual(["a", "c"]);
    // A key prefix: every number that starts with its digits.
    expect(listView(store, inputs({ query: "web-12*" })).shown.map((i) => i.id).sort()).toEqual(["a", "b", "c"]);
  });

  it("typing cach finds the cache issue: the word being typed is a prefix in the live list only", async () => {
    const store = await storeWith([issue("a", 1, { title: "Cache headers" }), issue("b", 2, { title: "Login" }), issue("c", 3, { title: "Cached login" })]);
    const shown = (q: string) => listView(store, inputs({ query: q })).shown.map((i) => i.id).sort();
    // Exact, as saved or in the URL: whole words only.
    expect(shown("cach")).toEqual([]);
    // While typing, with the caret ending the word.
    expect(shown(liveQuery("cach", 4))).toEqual(["a", "c"]);
    // Narrowing as the word grows filters the previous result, with the same answer as from the start.
    expect(shown(liveQuery("cache", 5))).toEqual(["a", "c"]);
    expect(shown(liveQuery("cached l", 8))).toEqual(["c"]);
    // A space ends the word: it is exact again.
    expect(shown(liveQuery("cache ", 6))).toEqual(["a"]);
  });

  it("the legend counts under every clause but the state one, and a state clause narrows the list and the board", async () => {
    const done: WorkflowState = { id: "s2", projectId: "p1", name: "Done", category: "completed", position: 1 };
    const store = await storeWith([issue("a", 1, { title: "login" }), issue("b", 2, { title: "login", stateId: "s2" }), issue("c", 3)]);
    store.loadBackfillPage("w1", { object: null, syncId: null, nextCursor: null, entities: [{ entity: "workflow_state", rows: [{ ...done }] }] });
    const view = listView(store, inputs({ query: "login state: Done" }));
    expect(view.shown.map((i) => i.id)).toEqual(["b"]);
    expect(view.entries.map((e) => [e.name, e.issues.length])).toEqual([["Todo", 1], ["Done", 1]]);
    const board = listView(store, inputs({ query: "state: done", display: { ...DEFAULT_DISPLAY, layout: "board" } }));
    expect(board.groups.map((g) => g.label)).toEqual(["Done"]);
  });

  it("search tokens are prewarmed at idle, forgotten with their issue, made again for a changed title, and rebuilt on a resnapshot", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const store = await storeWith([issue("a", 1, { title: "Login bug" }), issue("b", 2, { title: "Cache" })]);
      expect([...store.tokensDue].sort()).toEqual(["a", "b"]);
      const tokenize = vi.spyOn(store.tokens, "tokensOf");
      const stop = prewarmTokens(store);
      vi.advanceTimersByTime(400);
      expect(store.tokensDue.size).toBe(0);
      expect(tokenize).toHaveBeenCalledTimes(2);
      // A keystroke then tokenizes nothing new: the cache answers.
      expect(listView(store, inputs({ query: "login" })).shown.map((i) => i.id)).toEqual(["a"]);
      // A changed title is due again; a deleted row is forgotten.
      store.applyLocal({ id: "tx1", projectId: "p1", ops: [{ kind: "issue.update", issueId: "b", patch: { title: "Login cache" } }] });
      expect([...store.tokensDue]).toEqual(["b"]);
      vi.advanceTimersByTime(400);
      expect(store.tokensDue.size).toBe(0);
      expect(listView(store, inputs({ query: "login" })).shown.map((i) => i.id).sort()).toEqual(["a", "b"]);
      // A resnapshot: a new cache (its vocabulary starts over), every issue due again.
      const before = store.tokens;
      store.clearObject("w1");
      expect(store.tokens).not.toBe(before);
      expect(store.tokensDue.size).toBe(0);
      store.loadSnapshotPage({ object: "w1", syncId: 3, nextCursor: null, entities: [{ entity: "issue", rows: [{ ...issue("a", 1, { title: "Login bug" }) }] }] });
      expect([...store.tokensDue]).toEqual(["a"]);
      stop();
    } finally {
      vi.useRealTimers();
    }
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

describe("sortSteps", () => {
  it("sorts as a stable Array sort does, in steps of at most 1,000 items (Phase 3 polish)", () => {
    let seed = 7;
    const random = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
    for (const n of [0, 1, 999, 1000, 1001, 2500, 10_000]) {
      // Few distinct keys, so ties are many: a stable sort keeps their input order.
      const items = Array.from({ length: n }, (_, i) => ({ key: Math.floor(random() * 20), at: i }));
      const compare = (a: { key: number }, b: { key: number }) => a.key - b.key;
      const steps = sortSteps(items, compare);
      let yields = 0;
      let step = steps.next();
      while (step.done !== true) {
        yields++;
        step = steps.next();
      }
      expect(step.value, String(n)).toEqual([...items].sort(compare));
      // Each step sorts one run or places 1,000 items: about n / 1,000 steps per merge level.
      expect(yields, String(n)).toBeLessThanOrEqual(Math.ceil(n / 1000) * (1 + Math.max(0, Math.ceil(Math.log2(n / 1000)))) + 1);
      if (n > 1000) expect(yields, String(n)).toBeGreaterThan(1);
    }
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

describe("Task 3.8: deleted and archived issues", () => {
  const board = { ...DEFAULT_DISPLAY, layout: "board" as const };
  const ids = (issues: readonly { id: string }[]) => issues.map((i) => i.id).sort();
  const deleteTx = (issueId: string) => ({ id: crypto.randomUUID(), projectId: "p1", ops: [{ kind: "issue.delete" as const, issueId }] });

  it("deleted issue leaves views and search", async () => {
    const store = await storeWith([
      issue("a", 1, { title: "Login bug", assigneeId: ME }),
      issue("b", 2, { title: "Login page", assigneeId: ME, deletedAt: 5, deletedBy: ME }),
    ]);
    for (const display of [DEFAULT_DISPLAY, board]) {
      for (const page of [inputs({ display }), inputs({ display, projectId: undefined }), inputs({ display, mine: true })]) {
        const view = listView(store, page);
        // The list and the board, the legend's counts, the groups.
        expect(ids(view.shown)).toEqual(["a"]);
        expect(view.entries.map((e) => [e.name, e.issues.length])).toEqual([["Todo", 1]]);
        expect(view.groups.flatMap((g) => g.issueIds)).toEqual(["a"]);
      }
    }
    // The query bar.
    expect(ids(listView(store, inputs({ query: "login" })).shown)).toEqual(["a"]);
    // The palette's Issues group, by title and by key.
    expect(ids(searchIssues(searchableIssues(store), "login"))).toEqual(["a"]);
    expect(searchIssues(searchableIssues(store), "WEB-2")).toEqual([]);

    // Deleted later (here, optimistically): it leaves every view at once, and the page then has no issue.
    store.applyLocal(deleteTx("a"));
    expect(listView(store, inputs()).shown).toEqual([]);
    expect(listView(store, inputs()).hasIssues).toBe(false);
    expect(searchIssues(searchableIssues(store), "login")).toEqual([]);
    // It still opens by its key (read-only, "In Trash").
    expect(findIssue(store, "WEB-2")?.id).toBe("b");

    // No notification targets it: the Inbox hides the deleted issues' rows (and shows them again on a restore).
    const notification = (id: string, issueId: string) => ({ id, createdAt: 1, projectId: "p1", issueId, kind: "assigned" as const, actor: { userId: "u2", via: null }, readAt: null });
    store.mergeNotifications({ items: [notification("n-b", "b")], unread: 1 });
    expect(inboxItems(store)).toEqual([]);
    store.applyLocal({ id: crypto.randomUUID(), projectId: "p1", ops: [{ kind: "issue.restore", issueId: "b" }] });
    expect(inboxItems(store).map((n) => n.id)).toEqual(["n-b"]);
  });

  it("archived issue leaves the list and comes back on unarchive", async () => {
    const store = await storeWith([issue("a", 1, { title: "Login bug" }), issue("b", 2)]);
    const archive = (archived: boolean) => store.applyLocal({ id: crypto.randomUUID(), projectId: "p1", ops: [{ kind: "issue.archive", issueId: "a", archived }] });
    archive(true);
    for (const display of [DEFAULT_DISPLAY, board]) expect(ids(listView(store, inputs({ display })).shown)).toEqual(["b"]);
    expect(searchIssues(searchableIssues(store), "login")).toEqual([]);
    expect(findIssue(store, "WEB-1")?.id).toBe("a");
    archive(false);
    expect(ids(listView(store, inputs()).shown)).toEqual(["a", "b"]);
    expect(ids(searchIssues(searchableIssues(store), "login"))).toEqual(["a"]);
  });

  it("an archived project's issues leave All issues, My issues and the palette, and stay on its own page", async () => {
    const store = await storeWith([issue("a", 1, { assigneeId: ME })]);
    store.applyLocal({ id: crypto.randomUUID(), projectId: null, ops: [{ kind: "project.archive", projectId: "p1", archived: true }] });
    expect(listView(store, inputs({ projectId: undefined })).shown).toEqual([]);
    expect(listView(store, inputs({ mine: true, projectId: undefined })).shown).toEqual([]);
    expect(searchIssues(searchableIssues(store), "WEB-1")).toEqual([]);
    expect(ids(listView(store, inputs()).shown)).toEqual(["a"]);
  });
});
