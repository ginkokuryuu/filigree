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

/** Views kept per store: a few pages and filters back, plus the pages `prepareListViews` keeps ready. */
const KEPT = 8;

interface Cache {
  version: IObservableValue<number>;
  views: Map<string, { version: number; view: ListView }>;
  /** Issue id by key, kept in step with the issues map change by change (the issue page's lookup). */
  byKey: Map<string, string>;
  /** How many pages `prepareListViews` keeps ready: kept on top of `KEPT`. */
  prepared: number;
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
    cache = { version, views: new Map(), byKey, prepared: 0 };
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
    if (cache.views.size <= KEPT + cache.prepared) break;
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

/** How long the store must be quiet before views are prepared: a snapshot's pages, a burst of pushed changes. */
const SETTLE_MS = 300;
/** The idle time a view's derivation needs (a few milliseconds over 10,000 issues); less, and it waits. */
const IDLE_NEEDED_MS = 8;
const NOTHING_COLLAPSED: ReadonlySet<string> = new Set();

/** Runs `run` in the browser's next idle period (`requestIdleCallback`, else a short timeout). Returns its cancel. */
function whenIdle(run: (deadline: { timeRemaining(): number }) => void): () => void {
  if (typeof requestIdleCallback === "function") {
    const handle = requestIdleCallback(run);
    return () => cancelIdleCallback(handle);
  }
  const timer = setTimeout(() => run({ timeRemaining: () => IDLE_NEEDED_MS }), 50);
  return () => clearTimeout(timer);
}

/**
 * Prepares what a first visit to these pages (the sidebar's list pages, as they open) would compute anyway: each
 * page's list view and the list's flat items. It starts once the store has been quiet for `SETTLE_MS` (after the
 * first snapshot lands, after a burst of changes), and does one page per idle period, only with enough idle time
 * left and never while `busy()` (a navigation in flight), so it never takes a frame's time. Those views are kept
 * on top of the cache's own. Returns the function that stops it.
 */
export function prepareListViews(store: WorkspaceStore, pages: () => ListInputs[], busy: () => boolean = () => false): () => void {
  const cache = cacheOf(store);
  let settle: ReturnType<typeof setTimeout> | undefined;
  let cancelIdle: (() => void) | null = null;
  const step = (queue: ListInputs[]) => {
    cancelIdle = whenIdle((deadline) => {
      cancelIdle = null;
      if (busy() || deadline.timeRemaining() < IDLE_NEEDED_MS) {
        step(queue);
        return;
      }
      const inputs = queue.shift();
      if (inputs === undefined) return;
      const view = listView(store, inputs);
      if (inputs.display.layout !== "board") flatOf(view.groups, NOTHING_COLLAPSED, inputs.display.groupBy !== "none");
      if (queue.length > 0) step(queue);
    });
  };
  const start = () => {
    const queue = pages();
    cache.prepared = queue.length;
    step(queue);
  };
  const stopIdle = () => {
    clearTimeout(settle);
    cancelIdle?.();
    cancelIdle = null;
  };
  const stop = reaction(
    () => cache.version.get(),
    () => {
      stopIdle();
      settle = setTimeout(start, SETTLE_MS);
    },
    { fireImmediately: true },
  );
  return () => {
    stop();
    stopIdle();
    cache.prepared = 0;
  };
}

// --- the list's flat items (VirtualIssueList) ---

/** One item of the virtualized list: a group's band, or a row. */
export type ListItem = { kind: "group"; group: IssueGroup } | { kind: "row"; id: string; groupId: string };

/** The groups as the list's flat items, and what the list derives from them, in one pass. */
export interface ListFlat {
  items: ListItem[];
  /** Each item's virtualizer key. */
  keys: string[];
  /** The bands' indexes, in order. */
  headerIndexes: number[];
  /** Each row's position among the rows (bands left out), for `aria-posinset`, by item index. */
  positions: Map<number, number>;
  /** The issues as shown (J/K's order), and every issue the filter holds (a collapsed group's too); each once. */
  shown: string[];
  present: string[];
}

function flatten(groups: readonly IssueGroup[], collapsed: ReadonlySet<string>, headers: boolean): ListFlat {
  const items: ListItem[] = [];
  const keys: string[] = [];
  const headerIndexes: number[] = [];
  const positions = new Map<number, number>();
  for (const group of groups) {
    if (headers) {
      headerIndexes.push(items.length);
      keys.push(`g:${group.groupId}`);
      items.push({ kind: "group", group });
    }
    if (collapsed.has(group.groupId)) continue;
    for (const id of group.issueIds) {
      positions.set(items.length, positions.size + 1);
      keys.push(`r:${group.groupId}:${id}`);
      items.push({ kind: "row", id, groupId: group.groupId });
    }
  }
  // An issue in two label groups counts once.
  const shown = [...new Set(items.flatMap((item) => (item.kind === "row" ? [item.id] : [])))];
  const present = [...new Set(groups.flatMap((g) => g.issueIds))];
  return { items, keys, headerIndexes, positions, shown, present };
}

/**
 * `flatten` with nothing collapsed, kept per groups array: `listView` hands the same
 * groups back until the store or the page's settings change, so opening a list again rebuilds nothing (Task 2.8).
 */
const flatCache = new WeakMap<readonly IssueGroup[], { headers: boolean; flat: ListFlat }>();

export function flatOf(groups: readonly IssueGroup[], collapsed: ReadonlySet<string>, headers: boolean): ListFlat {
  if (collapsed.size > 0) return flatten(groups, collapsed, headers);
  const hit = flatCache.get(groups);
  if (hit !== undefined && hit.headers === headers) return hit.flat;
  const flat = flatten(groups, collapsed, headers);
  flatCache.set(groups, { headers, flat });
  return flat;
}
