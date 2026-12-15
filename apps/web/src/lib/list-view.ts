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
import { labelNameKey, type WorkflowState } from "@filigree/domain";
import {
  compileToPredicate,
  memberNameIndex,
  parseQuery,
  resolveQuery,
  type IssuePredicate,
  type QueryNode,
  type ResolveContext,
  type ResolvedQuery,
} from "@filigree/query";
import { observable, observe, reaction, runInAction, untracked, type IObservableValue, type ObservableMap } from "mobx";
import {
  comparator,
  effectiveOrder,
  groupIssueSteps,
  stateClauseNames,
  withoutClauses,
  type DisplayContext,
  type IssueDisplay,
  type IssueGroup,
} from "@/lib/display";
import { byOrder, legendSteps, runSteps, STEP_CHUNK, WORKFLOW, type StateEntry } from "@/lib/issue-groups";
import type { IssueView, WorkspaceStore } from "@/store/workspace-store";
import { narrows } from "./query-narrowing";

export interface ListInputs {
  /** My issues: the user's own; otherwise one project's (`projectId`) or every visible one's. */
  mine: boolean;
  userId: string;
  projectId: string | undefined;
  display: IssueDisplay;
  /**
   * The page's query (Task 3.7: the one filter model), as the query bar holds it. One that does not parse filters
   * nothing; the page passes the last query that parsed while the user is mid-way through typing one.
   */
  query: string;
}

export interface ListView {
  /** The states the page groups by (one project's, or every visible project's). */
  states: WorkflowState[];
  /** Whether the page has any issue before the filter. */
  hasIssues: boolean;
  /** The legend: each state's issues under the query without its top-level `state:` clauses, in workflow order. */
  entries: StateEntry[];
  /** The issues the query keeps. */
  shown: IssueView[];
  groups: IssueGroup[];
}

/** Views kept per store: a few pages and filters back, plus the pages `prepareListViews` keeps ready. */
const KEPT = 8;

interface Cache {
  version: IObservableValue<number>;
  views: Map<string, { version: number; view: ListView }>;
  /** Each page's issues before the query, per store version: a keystroke re-filters these, not the 10,000. */
  bases: Map<string, { version: number; base: IssueView[] }>;
  /** Each issue's label ids as a plain map, per store version: the predicate reads it per issue, and a MobX map's `get` costs several times a plain one's over 10,000 issues. */
  labelIds: { version: number; map: ReadonlyMap<string, ReadonlySet<string>> } | null;
  /**
   * Per page and order, the last query's legend set (`counted`) and its resolved query: a query that narrows it
   * (typing on the word being typed, another term) filters this set instead of the page's every issue.
   */
  lastCounted: Map<string, { version: number; restQuery: ResolvedQuery; counted: IssueView[] }>;
  /** What names resolve against (members, states, labels, project keys), per store version. */
  resolveContext: { version: number; ctx: Omit<ResolveContext, "now" | "me"> } | null;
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
    cache = { version, views: new Map(), bases: new Map(), labelIds: null, lastCounted: new Map(), resolveContext: null, byKey, prepared: 0 };
    caches.set(store, cache);
  }
  return cache;
}

/** Issues scanned between two yields of `deriveSteps`: well under a millisecond each. */
const SCAN_CHUNK = 1000;

/** What names in a query resolve against: the store's members, states, labels and project keys (one pass over each). */
function resolveContextOf(store: WorkspaceStore, cache: Cache, version: number): Omit<ResolveContext, "now" | "me"> {
  if (cache.resolveContext?.version === version) return cache.resolveContext.ctx;
  const statesByName = new Map<string, string[]>();
  for (const s of store.workflowStates.values()) {
    const name = s.name.toLowerCase();
    statesByName.set(name, [...(statesByName.get(name) ?? []), s.id]);
  }
  const ctx = {
    projectsByKey: new Map([...store.projects.values()].map((p) => [p.key, p.id])),
    membersByName: memberNameIndex([...store.members.values()].map((m) => ({ id: m.userId, name: m.name }))),
    statesByName,
    labelsByName: new Map([...store.labels.values()].map((l) => [labelNameKey(l.name), l.id])),
  };
  cache.resolveContext = { version, ctx };
  return ctx;
}

const MATCH_ALL: QueryNode = { kind: "and", children: [] };

/**
 * The query's two predicates: `rest` (every top-level term but the `state:` clauses: what the legend counts under)
 * and `states` (those clauses), null when there are none. `rest && states` is the whole query, since both are
 * parts of its top-level AND.
 */
function predicatesOf(
  store: WorkspaceStore,
  userId: string,
  query: string,
  version: number,
): { rest: IssuePredicate | null; restQuery: ResolvedQuery; states: IssuePredicate | null; ast: QueryNode } {
  const parsed = parseQuery(query);
  const ast = parsed.ok ? parsed.ast : MATCH_ALL;
  const stateClauses = (ast.kind === "and" ? ast.children : [ast]).filter((n) => n.kind === "field" && n.field === "state" && n.op === ":");
  const rest = stateClauses.length === 0 ? ast : withoutClauses(ast, ["state"]);
  const stateOnly: QueryNode | null =
    stateClauses.length === 0 ? null : stateClauses.length === 1 ? stateClauses[0]! : { kind: "and", children: stateClauses };
  const ctx: ResolveContext = { ...resolveContextOf(store, cacheOf(store), version), me: userId, now: Date.now() };
  // Archived and deleted issues never reach here (the base leaves them out), so the predicate's own checks pass.
  const compile = (q: ResolvedQuery) => compileToPredicate(q, { tokensOf: store.tokens.tokensOf });
  const empty = (node: QueryNode) => node.kind === "and" && node.children.length === 0;
  const restQuery = resolveQuery(rest, ctx);
  return {
    rest: empty(rest) ? null : compile(restQuery),
    restQuery,
    states: stateOnly === null || empty(stateOnly) ? null : compile(resolveQuery(stateOnly, ctx)),
    ast,
  };
}

/** The page's issues before the query: one project's, every visible one's, or the user's own. Kept per store version. */
function* baseSteps(store: WorkspaceStore, cache: Cache, version: number, mine: boolean, userId: string, projectId: string | undefined): Generator<void, IssueView[]> {
  const key = JSON.stringify([mine ? userId : null, projectId ?? null]);
  const hit = cache.bases.get(key);
  if (hit !== undefined && hit.version === version) return hit.base;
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
  // A few pages' bases at most (the sidebar's pages): older versions go.
  for (const [k, b] of cache.bases) if (b.version !== version) cache.bases.delete(k);
  cache.bases.set(key, { version, base });
  return base;
}

/**
 * A view's derivation as steps: it yields after each chunk of the issue scan and after each later phase (the query
 * and the legend, then the sort and groups), so idle-time preparation can stop at any yield and go on in the next
 * idle period. `listView` runs it through at once.
 */
/**
 * `base` in display order, kept per base array (so per store version) and order: a keystroke filters it and the
 * groups' own sort then meets issues already in order (a pass, not a sort of up to 10,000), Task 3.7.
 */
const sortedBases = new WeakMap<readonly IssueView[], Map<IssueDisplay["orderBy"], IssueView[]>>();
function* sortedBaseSteps(base: readonly IssueView[], order: IssueDisplay["orderBy"]): Generator<void, IssueView[]> {
  let byOrder = sortedBases.get(base);
  if (byOrder === undefined) sortedBases.set(base, (byOrder = new Map()));
  let sorted = byOrder.get(order);
  if (sorted === undefined) byOrder.set(order, (sorted = yield* sortSteps(base, comparator(order))));
  return sorted;
}

/**
 * A stable sort in steps (Phase 3 polish: one sort of 10,000 issues took about 29 ms at a 4x CPU slowdown, the longest
 * idle step): a bottom-up merge sort whose runs of `STEP_CHUNK` are each sorted in a step, then merged, yielding every
 * `STEP_CHUNK` items placed. The result equals `[...items].sort(compare)`.
 */
export function* sortSteps<T>(items: readonly T[], compare: (a: T, b: T) => number): Generator<void, T[]> {
  const n = items.length;
  let from: T[] = [];
  for (let start = 0; start < n; start += STEP_CHUNK) {
    const run = items.slice(start, start + STEP_CHUNK).sort(compare);
    for (const item of run) from.push(item);
    if (start + STEP_CHUNK < n) yield;
  }
  let into: T[] = new Array<T>(n);
  let placed = 0;
  for (let width = STEP_CHUNK; width < n; width *= 2) {
    for (let left = 0; left < n; left += 2 * width) {
      const mid = Math.min(left + width, n);
      const end = Math.min(left + 2 * width, n);
      let i = left;
      let j = mid;
      for (let k = left; k < end; k++) {
        // The left run first on a tie: stable.
        into[k] = i < mid && (j >= end || compare(from[i]!, from[j]!) <= 0) ? from[i++]! : from[j++]!;
        if (++placed % STEP_CHUNK === 0) yield;
      }
    }
    [from, into] = [into, from];
  }
  return from;
}

function* deriveSteps(store: WorkspaceStore, { mine, userId, projectId, display, query }: ListInputs): Generator<void, ListView> {
  const cache = cacheOf(store);
  const version = untracked(() => cache.version.get());
  const unsorted = yield* baseSteps(store, cache, version, mine, userId, projectId);
  // The sort of up to 10,000 issues, in steps (M3, Phase 3 polish: one idle step stays short on a phone), and every
  // pass after it yields each `STEP_CHUNK` issues.
  const base = yield* sortedBaseSteps(unsorted, effectiveOrder(display));
  yield;
  const states = [...store.workflowStates.values()].filter((s) => projectId === undefined || s.projectId === projectId);
  const { rest, restQuery, states: stateTest, ast } = predicatesOf(store, userId, query, version);
  if (cache.labelIds?.version !== version) {
    cache.labelIds = { version, map: new Map(store.labelIds) };
    yield;
  }
  const labelIds = cache.labelIds.map;
  // The legend counts every state under the rest of the query, so a state filtered out still shows its count. A
  // query that narrows the page's previous one filters that one's set (same order, a subset of the page's issues).
  const pageKey = JSON.stringify([mine ? userId : null, projectId ?? null, effectiveOrder(display)]);
  const last = cache.lastCounted.get(pageKey);
  const from = last !== undefined && last.version === version && narrows(last.restQuery, restQuery) ? last.counted : base;
  const counted = rest === null ? base : yield* filterSteps(from, (issue) => rest(issue, labelIds.get(issue.id)));
  if (cache.lastCounted.size > 16) cache.lastCounted.clear();
  cache.lastCounted.set(pageKey, { version, restQuery, counted });
  const entries = (yield* legendSteps(states, counted)).sort(byOrder(WORKFLOW));
  const shown = stateTest === null ? counted : yield* filterSteps(counted, (issue) => stateTest(issue, labelIds.get(issue.id)));
  yield;
  const ctx: DisplayContext = { states, members: store.members, labels: store.labels, labelIds, onlyStates: stateClauseNames(ast) };
  return { states, hasIssues: base.length > 0, entries, shown, groups: yield* groupIssueSteps(shown, display, ctx) };
}

/** `issues.filter(keep)` in steps of `STEP_CHUNK` issues. */
function* filterSteps(issues: readonly IssueView[], keep: (issue: IssueView) => boolean): Generator<void, IssueView[]> {
  const kept: IssueView[] = [];
  for (let i = 0; i < issues.length; i++) {
    if (keep(issues[i]!)) kept.push(issues[i]!);
    if ((i + 1) % STEP_CHUNK === 0) yield;
  }
  return kept;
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
  JSON.stringify([inputs.mine ? inputs.userId : null, inputs.projectId ?? null, inputs.display, inputs.query]);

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
    /** One page's preparation: its view, kept, then (for a list) its flat items, all in steps. */
    function* prepare(inputs: ListInputs): Generator<void, void> {
      const view = yield* deriveSteps(store, inputs);
      keep(cache, viewKey(inputs), version, view);
      if (inputs.display.layout === "board") return;
      yield;
      yield* flatSteps(view.groups, inputs.display.groupBy !== "none");
    }
    let current: Generator<void, void> | null = null;
    const work = (deadline: { timeRemaining(): number }) => {
      cancelIdle = null;
      if (cache.version.get() !== version) return;
      while (!busy() && deadline.timeRemaining() > IDLE_MARGIN_MS) {
        if (current === null) {
          const inputs = queue.shift();
          if (inputs === undefined) return;
          // Already current (a visit derived it): nothing to do for this page.
          if (cache.views.get(viewKey(inputs))?.version === version) continue;
          current = untracked(() => prepare(inputs));
        }
        const t0 = performance.now();
        const step = untracked(() => current!.next());
        measureIdleStep("prewarm-step", t0);
        if (step.done === true) current = null;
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

/** Issues tokenized between two deadline checks: about 2 ms on a desktop (70 µs an issue on the perf seed). */
const TOKEN_CHUNK = 25;

/**
 * Keeps the search tokens of every issue ready (Task 3.7), so typing in the query bar never tokenizes 10,000 issues
 * at once (about 700 ms, Task 3.3). Like `prepareListViews`: it starts once the store has been quiet for `SETTLE_MS`
 * and works only in idle periods, `TOKEN_CHUNK` issues at a time, stopping while less than `IDLE_MARGIN_MS` is left
 * or a navigation is in flight. It drains the store's `tokensDue` (new issues, a changed title or description, every
 * issue after a resnapshot); an issue it has not reached yet is tokenized when a search first needs it. Returns the
 * function that stops it.
 */
export function prewarmTokens(store: WorkspaceStore, busy: () => boolean = () => false): () => void {
  const cache = cacheOf(store);
  let settle: ReturnType<typeof setTimeout> | undefined;
  let cancelIdle: (() => void) | null = null;
  const work = (deadline: { timeRemaining(): number }) => {
    cancelIdle = null;
    const due = store.tokensDue;
    while (due.size > 0 && !busy() && deadline.timeRemaining() > IDLE_MARGIN_MS) {
      const t0 = performance.now();
      let n = 0;
      for (const id of due) {
        due.delete(id);
        const issue = untracked(() => store.issues.get(id));
        if (issue !== undefined) store.tokens.tokensOf(issue);
        if (++n === TOKEN_CHUNK) break;
      }
      measureIdleStep("token-chunk", t0);
    }
    if (due.size > 0) cancelIdle = whenIdle(work);
  };
  const start = () => {
    if (cancelIdle === null && store.tokensDue.size > 0) cancelIdle = whenIdle(work);
  };
  // The first fill starts at once (M4: a keystroke right after load meets fewer untokenized issues); later ones once the
  // store has been quiet for `SETTLE_MS`, as `prepareListViews` does.
  let first = true;
  const stop = reaction(
    () => cache.version.get(),
    () => {
      clearTimeout(settle);
      if (first && store.tokensDue.size > 0) {
        first = false;
        start();
        return;
      }
      settle = setTimeout(start, SETTLE_MS);
    },
    { fireImmediately: true },
  );
  return () => {
    stop();
    clearTimeout(settle);
    cancelIdle?.();
    cancelIdle = null;
  };
}

/**
 * One idle step's time as a `performance` measure, only when a test asked for it (`__filigreeIdleTiming`, set by the
 * perf spec before the app loads): the phone measurement of these steps (Task 3.7) reads them. Nothing otherwise.
 */
function measureIdleStep(name: "prewarm-step" | "token-chunk", start: number): void {
  if ((globalThis as { __filigreeIdleTiming?: boolean }).__filigreeIdleTiming === true) performance.measure(name, { start, end: performance.now() });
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
  return runSteps(flattenSteps(groups, collapsed, headers));
}

/** `flatten` in steps of `STEP_CHUNK` rows, for idle-time preparation (about 15 ms at once at a 4x CPU slowdown). */
function* flattenSteps(groups: readonly IssueGroup[], collapsed: ReadonlySet<string>, headers: boolean): Generator<void, ListFlat> {
  const items: ListItem[] = [];
  const keys: string[] = [];
  const headerIndexes: number[] = [];
  // An issue in two label groups counts once.
  const shown = new Set<string>();
  const present = new Set<string>();
  let done = 0;
  for (const group of groups) {
    if (headers) {
      headerIndexes.push(items.length);
      keys.push(`g:${group.groupId}`);
      items.push({ kind: "group", group });
    }
    const open = !collapsed.has(group.groupId);
    for (const id of group.issueIds) {
      present.add(id);
      if (open) {
        keys.push(`r:${group.groupId}:${id}`);
        items.push({ kind: "row", id, groupId: group.groupId });
        shown.add(id);
      }
      if (++done % STEP_CHUNK === 0) yield;
    }
  }
  return { items, keys, headerIndexes, shown: [...shown], present: [...present] };
}

/** `flatOf` with nothing collapsed, in steps, kept as `flatOf` keeps it. */
function* flatSteps(groups: readonly IssueGroup[], headers: boolean): Generator<void, void> {
  const hit = flatCache.get(groups);
  if (hit !== undefined && hit.headers === headers) return;
  const flat = yield* flattenSteps(groups, NOTHING_COLLAPSED, headers);
  flatCache.set(groups, { headers, flat });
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
