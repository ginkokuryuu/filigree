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
    // Everything a view reads: issues, states, labels (and links), members (assignee group names), projects (archived ones).
    const maps = [store.issues, store.workflowStates, store.labels, store.labelIds, store.members, store.projects] as unknown as ObservableMap[];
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

/** Issues scanned between two yields of `deriveSteps`: well under a millisecond each. */
const SCAN_CHUNK = 1000;

/**
 * A view's derivation as steps: it yields after each chunk of the issue scan and after each later phase (filters
 * and legend, then the sort and groups), so idle-time preparation can stop at any yield and go on in the next idle
 * period. `listView` runs it through at once.
 */
function* deriveSteps(store: WorkspaceStore, { mine, userId, projectId, display, filter }: ListInputs): Generator<void, ListView> {
  const base: IssueView[] = [];
  // A page across projects (All issues, My issues) leaves out the archived projects' issues; a project's own page keeps them.
  const archived = projectId === undefined ? archivedProjects(store) : NO_PROJECTS;
  let scanned = 0;
  for (const issue of store.issues.values()) {
    // Deleted (in the Trash) and archived issues are in no view (Task 3.8): two field checks per issue.
    if (issue.deletedAt == null && issue.archivedAt == null && (archived.size === 0 || !archived.has(issue.projectId))) {
      if (mine ? issue.assigneeId === userId : projectId === undefined || issue.projectId === projectId) base.push(issue);
    }
    if (++scanned % SCAN_CHUNK === 0) yield;
  }
  const states = [...store.workflowStates.values()].filter((s) => projectId === undefined || s.projectId === projectId);
  const ctx: DisplayContext = { states, members: store.members, labels: store.labels, labelIds: store.labelIds, filter };
  // The legend counts every state under the other clauses, so a state filtered out still shows its count.
  const withoutStates: IssueFilter = { text: filter.text, clauses: filter.clauses.filter((c) => c.field !== "state") };
  const entries = legendOf(states, filterIssues(base, withoutStates, ctx)).sort(byOrder(WORKFLOW));
  const shown = filterIssues(base, filter, ctx);
  yield;
  return { states, hasIssues: base.length > 0, entries, shown, groups: groupIssues(shown, display, ctx) };
}

const NO_PROJECTS: ReadonlySet<string> = new Set();

/** The archived projects' ids (a project scan: a workspace has few). */
function archivedProjects(store: WorkspaceStore): ReadonlySet<string> {
  let ids: Set<string> | undefined;
  for (const p of store.projects.values()) if (p.archivedAt !== null) (ids ??= new Set()).add(p.id);
  return ids ?? NO_PROJECTS;
}

/**
 * The issues client search looks through (the palette's Issues group, Task 3.8): none in the Trash, none archived,
 * none of an archived project. Server search finds archived ones with "Include archived" (Task 3.6).
 */
export function* searchableIssues(store: WorkspaceStore): Generator<IssueView> {
  const archived = archivedProjects(store);
  for (const issue of store.issues.values()) {
    if (issue.deletedAt == null && issue.archivedAt == null && !archived.has(issue.projectId)) yield issue;
  }
}

function derive(store: WorkspaceStore, inputs: ListInputs): ListView {
  const steps = deriveSteps(store, inputs);
  for (;;) {
    const step = steps.next();
    if (step.done === true) return step.value;
  }
}

const viewKey = (inputs: ListInputs) =>
  JSON.stringify([inputs.mine ? inputs.userId : null, inputs.projectId ?? null, inputs.display, inputs.filter]);

/** Keeps `view` as the current one for `key` (most recently used), dropping the least recently used beyond the cap. */
function keep(cache: Cache, key: string, version: number, view: ListView): void {
  cache.views.delete(key);
  cache.views.set(key, { version, view });
  for (const old of cache.views.keys()) {
    if (cache.views.size <= KEPT + cache.prepared) break;
    cache.views.delete(old);
  }
}

/**
 * The page's view for these inputs. Observes only the store's change counter, so a page re-renders when
 * the store changes and otherwise gets the same view object back.
 */
export function listView(store: WorkspaceStore, inputs: ListInputs): ListView {
  const cache = cacheOf(store);
  const version = cache.version.get();
  const key = viewKey(inputs);
  const hit = cache.views.get(key);
  // Re-inserted on each use, so the map's order is least recently used first.
  cache.views.delete(key);
  if (hit !== undefined && hit.version === version) {
    cache.views.set(key, hit);
    return hit.view;
  }
  const view = untracked(() => derive(store, inputs));
  keep(cache, key, version, view);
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
/** Idle time left below which preparation stops and waits for the next idle period: the largest single step (the
 * sort of 10,000 issues, a few milliseconds) still fits. */
const IDLE_MARGIN_MS = 6;
const NOTHING_COLLAPSED: ReadonlySet<string> = new Set();

/** Runs `run` in the browser's next idle period (`requestIdleCallback`, else a short timeout). Returns its cancel. */
function whenIdle(run: (deadline: { timeRemaining(): number }) => void): () => void {
  if (typeof requestIdleCallback === "function") {
    const handle = requestIdleCallback(run);
    return () => cancelIdleCallback(handle);
  }
  const timer = setTimeout(() => {
    const end = performance.now() + 8;
    run({ timeRemaining: () => Math.max(0, end - performance.now()) });
  }, 50);
  return () => clearTimeout(timer);
}

/**
 * Prepares what a first visit to these pages (the sidebar's list pages, as they open) would compute anyway: each
 * page's list view and the list's flat items. It starts once the store has been quiet for `SETTLE_MS` (after the
 * first snapshot lands, after a burst of changes) and works only in idle periods, in steps of well under a
 * millisecond (`deriveSteps`), stopping while less than `IDLE_MARGIN_MS` of the period is left or a navigation is in
 * flight (`busy()`) and going on in the next one, so it never delays a frame or a click. A store change meanwhile
 * drops the work in progress (the next quiet period starts over). Prepared views are kept on top of the cache's own.
 * Returns the function that stops it.
 */
export function prepareListViews(store: WorkspaceStore, pages: () => ListInputs[], busy: () => boolean = () => false): () => void {
  const cache = cacheOf(store);
  let settle: ReturnType<typeof setTimeout> | undefined;
  let cancelIdle: (() => void) | null = null;
  const run = (queue: ListInputs[], version: number) => {
    let current: { inputs: ListInputs; steps: Generator<void, ListView> } | null = null;
    const work = (deadline: { timeRemaining(): number }) => {
      cancelIdle = null;
      if (cache.version.get() !== version) return;
      while (!busy() && deadline.timeRemaining() > IDLE_MARGIN_MS) {
        if (current === null) {
          const inputs = queue.shift();
          if (inputs === undefined) return;
          // Already current (a visit derived it): nothing to do for this page.
          if (cache.views.get(viewKey(inputs))?.version === version) continue;
          current = { inputs, steps: untracked(() => deriveSteps(store, inputs)) };
        }
        const step = untracked(() => current!.steps.next());
        if (step.done !== true) continue;
        const { inputs } = current;
        current = null;
        keep(cache, viewKey(inputs), version, step.value);
        if (inputs.display.layout !== "board") flatOf(step.value.groups, NOTHING_COLLAPSED, inputs.display.groupBy !== "none");
      }
      cancelIdle = whenIdle(work);
    };
    cancelIdle = whenIdle(work);
  };
  const start = () => {
    const queue = pages();
    cache.prepared = queue.length;
    run(queue, cache.version.get());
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
  /** The issues as shown (J/K's order), and every issue the filter holds (a collapsed group's too); each once. */
  shown: string[];
  present: string[];
}

function flatten(groups: readonly IssueGroup[], collapsed: ReadonlySet<string>, headers: boolean): ListFlat {
  const items: ListItem[] = [];
  const keys: string[] = [];
  const headerIndexes: number[] = [];
  for (const group of groups) {
    if (headers) {
      headerIndexes.push(items.length);
      keys.push(`g:${group.groupId}`);
      items.push({ kind: "group", group });
    }
    if (collapsed.has(group.groupId)) continue;
    for (const id of group.issueIds) {
      keys.push(`r:${group.groupId}:${id}`);
      items.push({ kind: "row", id, groupId: group.groupId });
    }
  }
  // An issue in two label groups counts once.
  const shown = [...new Set(items.flatMap((item) => (item.kind === "row" ? [item.id] : [])))];
  const present = [...new Set(groups.flatMap((g) => g.issueIds))];
  return { items, keys, headerIndexes, shown, present };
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
