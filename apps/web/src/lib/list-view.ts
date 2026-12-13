// What a list or board page shows (Task 2.5's filter, legend and groups), derived from the local store and
// cached (Task 2.8): opening a list of 10,000 issues has two frames (the user's ruling), and deriving it (two
// filters, the legend, a sort and the groups) takes several milliseconds on its own. A page reads `listView`; the
// result is computed once per inputs and store change, and handed back unchanged (same arrays) until either
// changes, so going back to a list costs no recompute and its list can reuse what it built from the groups.
//
// `findIssue` gives the issue page the same: a key index kept in step with the store, no scan.
//
// The derivation runs untracked: a page observes one counter (`version`), bumped on every change to the maps
// it reads, instead of each of the 10,000 issues, which made mounting and unmounting a list page slow too.
import { observable, observe, reaction, runInAction, untracked, type IObservableValue, type ObservableMap } from "mobx";
import {
  filterIssues,
  groupIssues,
  type DisplayContext,
  type IssueDisplay,
  type IssueFilter,
  type IssueGroup,
} from "@/lib/display";
import { byOrder, legendOf, WORKFLOW, type StateEntry } from "@/lib/issue-groups";
import type { IssueView, WorkspaceStore } from "@/store/workspace-store";
import type { WorkflowState } from "@filigree/domain";

export interface ListInputs {
  /** My issues: the user's own; otherwise one project's (`projectId`) or every visible one's. */
  mine: boolean;
  userId: string;
  projectId: string | undefined;
  display: IssueDisplay;
  filter: IssueFilter;
}

export interface ListView {
  /** The states the page groups by (one project's, or every visible project's). */
  states: WorkflowState[];
  /** Whether the page has any issue before the filter. */
  hasIssues: boolean;
  /** The legend: each state's issues under every clause but the state one, in workflow order. */
  entries: StateEntry[];
  /** The issues the filter keeps. */
  shown: IssueView[];
  groups: IssueGroup[];
}

/** Views kept per store: a few pages and filters back. */
const KEPT = 8;

interface Cache {
  version: IObservableValue<number>;
  views: Map<string, { version: number; view: ListView }>;
  /** Issue id by key, kept in step with the issues map change by change (the issue page's lookup). */
  byKey: Map<string, string>;
}

const caches = new WeakMap<WorkspaceStore, Cache>();

function cacheOf(store: WorkspaceStore): Cache {
  let cache = caches.get(store);
  if (cache === undefined) {
    const version = observable.box(0);
    const bump = () => runInAction(() => version.set(version.get() + 1));
    // Everything a view reads: issues, states, labels (and links), members (assignee group names).
    const maps = [store.issues, store.workflowStates, store.labels, store.labelIds, store.members] as unknown as ObservableMap[];
    for (const map of maps) observe(map, bump);
    const byKey = new Map<string, string>();
    untracked(() => {
      for (const issue of store.issues.values()) if (issue.key !== null) byKey.set(issue.key, issue.id);
    });
    observe(store.issues as unknown as ObservableMap<string, IssueView>, (change) => {
      const before = change.type === "add" ? undefined : change.oldValue;
      const after = change.type === "delete" ? undefined : change.newValue;
      if (before?.key != null && byKey.get(before.key) === before.id) byKey.delete(before.key);
      if (after?.key != null) byKey.set(after.key, after.id);
    });
    cache = { version, views: new Map(), byKey };
    caches.set(store, cache);
  }
  return cache;
}

function derive(store: WorkspaceStore, { mine, userId, projectId, display, filter }: ListInputs): ListView {
  const base: IssueView[] = [];
  for (const issue of store.issues.values()) {
    if (mine ? issue.assigneeId === userId : projectId === undefined || issue.projectId === projectId) base.push(issue);
  }
  const states = [...store.workflowStates.values()].filter((s) => projectId === undefined || s.projectId === projectId);
  const ctx: DisplayContext = { states, members: store.members, labels: store.labels, labelIds: store.labelIds, filter };
  // The legend counts every state under the other clauses, so a state filtered out still shows its count.
  const withoutStates: IssueFilter = { text: filter.text, clauses: filter.clauses.filter((c) => c.field !== "state") };
  const entries = legendOf(states, filterIssues(base, withoutStates, ctx)).sort(byOrder(WORKFLOW));
  const shown = filterIssues(base, filter, ctx);
  return { states, hasIssues: base.length > 0, entries, shown, groups: groupIssues(shown, display, ctx) };
}

/**
 * The page's view for these inputs. Observes only the store's change counter, so a page re-renders when
 * the store changes and otherwise gets the same view object back.
 */
export function listView(store: WorkspaceStore, inputs: ListInputs): ListView {
  const cache = cacheOf(store);
  const version = cache.version.get();
  const key = JSON.stringify([inputs.mine ? inputs.userId : null, inputs.projectId ?? null, inputs.display, inputs.filter]);
  const hit = cache.views.get(key);
  // Re-inserted on each use, so the map's order is least recently used first.
  cache.views.delete(key);
  if (hit !== undefined && hit.version === version) {
    cache.views.set(key, hit);
    return hit.view;
  }
  const view = untracked(() => derive(store, inputs));
  cache.views.set(key, { version, view });
  for (const old of cache.views.keys()) {
    if (cache.views.size <= KEPT) break;
    cache.views.delete(old);
  }
  return view;
}

/**
 * The issue a route names: by id, or by key (an id while the key is provisional). From the key index, not a scan
 * of every issue: a page that scanned the store observed all 10,000 issues, which made opening and leaving it slow
 * (Task 2.8). Observes the found issue only, or, while none is found, the store's change counter (it may arrive).
 */
export function findIssue(store: WorkspaceStore, param: string): IssueView | undefined {
  const cache = cacheOf(store);
  const id = store.issues.has(param) ? param : untracked(() => cache.byKey.get(param));
  const issue = id === undefined ? undefined : store.issues.get(id);
  if (issue === undefined || (issue.id !== param && issue.key !== param)) {
    cache.version.get();
    return undefined;
  }
  return issue;
}

/** Views `prepareListViews` keeps ready: half the cache, so the pages the user filtered stay cached too. */
const PREPARED = KEPT / 2;

/**
 * Derives the views of these pages (the sidebar's destinations, as they open) whenever the browser is idle after
 * a store change, so a first visit finds its view ready instead of deriving it inside the click's frames. At most
 * `PREPARED` pages. Returns the function that stops it.
 */
export function prepareListViews(store: WorkspaceStore, pages: () => ListInputs[]): () => void {
  const idle = (run: () => void): (() => void) => {
    if (typeof requestIdleCallback === "function") {
      const handle = requestIdleCallback(run, { timeout: 2000 });
      return () => cancelIdleCallback(handle);
    }
    const timer = setTimeout(run, 200);
    return () => clearTimeout(timer);
  };
  let cancel = () => {};
  const stop = reaction(
    () => cacheOf(store).version.get(),
    () => {
      cancel();
      cancel = idle(() => {
        for (const inputs of pages().slice(0, PREPARED)) listView(store, inputs);
      });
    },
    { fireImmediately: true },
  );
  return () => {
    stop();
    cancel();
  };
}
