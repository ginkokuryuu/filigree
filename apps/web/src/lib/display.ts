// How a list or board page shows its issues (UI layout spec §2–§4): the Display menu's settings, the one
// filter model (the Filter menu, the legend strip and, from Phase 3, the query bar write the same clauses),
// the grouping and the order, and the board's manual order. Pure functions over store rows, unit-tested
// without rendering. Grouping returns issue ids: each row reads its own issue from the store, so a MobX
// row observes only that issue and one edit re-renders one row, not the list.
import type { Label, Member, Priority, WorkflowState, WorkflowStateCategory } from "@filigree/domain";
import { observable, runInAction, type ObservableMap } from "mobx";
import type { IssueView } from "@/store/workspace-store";
import { byOrder, GROUP_ORDER, legendOf, UNKNOWN_STATE, WORKFLOW } from "./issue-groups";

// --- display settings ---

export const LAYOUTS = ["list", "board"] as const;
export const GROUP_BYS = ["state", "assignee", "priority", "label", "none"] as const;
export const ORDER_BYS = ["priority", "updated", "created", "manual"] as const;
/** The properties a row or card may show, in the order the Display menu lists them. */
export const PROPERTIES = ["key", "priority", "labels", "assignee", "created", "updated"] as const;

export type IssueDisplay = {
  layout: (typeof LAYOUTS)[number];
  groupBy: (typeof GROUP_BYS)[number];
  orderBy: (typeof ORDER_BYS)[number];
  properties: (typeof PROPERTIES)[number][];
};
export type DisplayProperty = IssueDisplay["properties"][number];

/** The list grouped by state, highest priority first, with §3's row: every property but the update date. */
export const DEFAULT_DISPLAY: IssueDisplay = {
  layout: "list",
  groupBy: "state",
  orderBy: "priority",
  properties: ["key", "priority", "labels", "assignee", "created"],
};

const oneOf = <T extends string>(options: readonly T[], value: unknown, fallback: T): T =>
  typeof value === "string" && (options as readonly string[]).includes(value) ? (value as T) : fallback;

/**
 * Saved settings as read back from the local store (or another bundle's): each field kept only when it
 * is a known option, else the default's, so a malformed or older value never breaks the page.
 */
export function parseDisplay(value: unknown): IssueDisplay {
  if (typeof value !== "object" || value === null) return { ...DEFAULT_DISPLAY };
  const v = value as Record<string, unknown>;
  const properties = Array.isArray(v.properties)
    ? PROPERTIES.filter((p) => (v.properties as unknown[]).includes(p))
    : [...DEFAULT_DISPLAY.properties];
  return {
    layout: oneOf(LAYOUTS, v.layout, DEFAULT_DISPLAY.layout),
    groupBy: oneOf(GROUP_BYS, v.groupBy, DEFAULT_DISPLAY.groupBy),
    orderBy: oneOf(ORDER_BYS, v.orderBy, DEFAULT_DISPLAY.orderBy),
    properties,
  };
}

/** Whether `d` is the default (the Display button shows a dot when it is not). */
export function isDefaultDisplay(d: IssueDisplay): boolean {
  const shown = new Set(d.properties);
  return (
    d.layout === DEFAULT_DISPLAY.layout &&
    d.groupBy === DEFAULT_DISPLAY.groupBy &&
    d.orderBy === DEFAULT_DISPLAY.orderBy &&
    shown.size === DEFAULT_DISPLAY.properties.length &&
    DEFAULT_DISPLAY.properties.every((p) => shown.has(p))
  );
}

/** The key a page's settings are saved under: `/w/<slug>/issues?project=KEY`, `/w/<slug>/my-issues`. */
export function displayKey(slug: string, page: "issues" | "my-issues", projectKey?: string): string {
  const path = `/w/${slug}/${page}`;
  return projectKey === undefined ? path : `${path}?project=${projectKey}`;
}

// --- the filter model ---

export type FilterField = "state" | "assignee" | "priority" | "label";
export const FILTER_FIELDS: readonly FilterField[] = ["state", "assignee", "priority", "label"];

/**
 * One structured clause: the issue matches any of `values` (they are alternatives). Values are a state
 * legend entry's id (`<category>:<name>`, so one value covers that state in every project), a member's
 * id or `none`, a priority `0`–`4`, a label's id or `none`.
 */
export interface FilterClause {
  field: FilterField;
  values: string[];
}

/** Every clause must match (they combine), and the title or key must contain `text`. */
export interface IssueFilter {
  text: string;
  clauses: FilterClause[];
}

export const EMPTY_FILTER: IssueFilter = { text: "", clauses: [] };
/** The `assignee` and `label` value for "none". */
export const NONE = "none";

export function hasFilterValue(filter: IssueFilter, field: FilterField, value: string): boolean {
  return filter.clauses.some((c) => c.field === field && c.values.includes(value));
}

/** The values of `field`'s clause, or none. */
export function filterValues(filter: IssueFilter, field: FilterField): readonly string[] {
  return filter.clauses.find((c) => c.field === field)?.values ?? [];
}

/** Adds `value` to `field`'s clause, or takes it out; a clause left with no value goes. */
export function toggleFilterValue(filter: IssueFilter, field: FilterField, value: string): IssueFilter {
  const current = filterValues(filter, field);
  const values = current.includes(value) ? current.filter((v) => v !== value) : [...current, value];
  const others = filter.clauses.filter((c) => c.field !== field);
  const clauses = values.length === 0 ? others : [...others, { field, values }];
  // Clauses keep the field order, so equal filters compare equal (and serialise the same in the URL).
  clauses.sort((a, b) => FILTER_FIELDS.indexOf(a.field) - FILTER_FIELDS.indexOf(b.field));
  return clauses.length === 0 && filter.text === "" ? EMPTY_FILTER : { text: filter.text, clauses };
}

/** Clauses read back from the URL: unknown fields, empty clauses and non-strings are dropped. */
export function parseFilter(value: unknown): FilterClause[] {
  if (!Array.isArray(value)) return [];
  const clauses: FilterClause[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null) continue;
    const { field, values } = item as { field?: unknown; values?: unknown };
    if (!FILTER_FIELDS.includes(field as FilterField) || !Array.isArray(values)) continue;
    const strings = values.filter((v): v is string => typeof v === "string");
    if (strings.length > 0 && !clauses.some((c) => c.field === field)) clauses.push({ field: field as FilterField, values: strings });
  }
  return clauses;
}

// --- grouping and order ---

/** What grouping and filtering read besides the issues: the store's maps for the page. */
export interface DisplayContext {
  /** The page's workflow states (one project's, or every visible project's). */
  states: readonly WorkflowState[];
  members: ReadonlyMap<string, Member>;
  labels: ReadonlyMap<string, Label>;
  /** Per issue, its label ids (the store's `labelIds` index). */
  labelIds: ReadonlyMap<string, ReadonlySet<string>>;
  /** The page's filter: a state clause limits the board's columns to its states. */
  filter?: IssueFilter;
}

export interface IssueGroup {
  /** `<category>:<name>` (a state legend entry), `assignee:<id|none>`, `priority:<n>`, `label:<id|none>` or `all`. */
  groupId: string;
  label: string;
  issueIds: string[];
  /** A state group's category (its symbol). */
  category?: WorkflowStateCategory;
  /** A priority group's priority (its symbol). */
  priority?: Priority;
}

export const PRIORITY_LABELS: Record<Priority, string> = { 0: "No priority", 1: "Urgent", 2: "High", 3: "Medium", 4: "Low" };
/** Priority groups and pickers: the most urgent first, no priority last. */
export const PRIORITY_ORDER: readonly Priority[] = [1, 2, 3, 4, 0];

/**
 * The board's manual order key: the issue's `sortOrder`, else this base plus its number, so issues never
 * placed by hand sort after every placed one, by number (Task 2.5), and a card can be dropped between two
 * of them without placing them. Placements made by drags stay far below it.
 */
export const NULL_ORDER_BASE = 2 ** 20;

/** The manual order key of an issue (a pending create, with no number yet, sorts last). */
export function manualKey(issue: { sortOrder: number | null; number: number | null }): number {
  if (issue.sortOrder !== null) return issue.sortOrder;
  return issue.number === null ? Infinity : NULL_ORDER_BASE + issue.number;
}

/** Newer first: by number (creation order in a project), a pending create (no number yet) first. */
const byNumberDesc = (a: IssueView, b: IssueView) => (b.number ?? Infinity) - (a.number ?? Infinity) || a.id.localeCompare(b.id);

function comparator(orderBy: IssueDisplay["orderBy"]): (a: IssueView, b: IssueView) => number {
  switch (orderBy) {
    case "priority":
      // Most urgent first, no priority last; ties: the most recently updated, then the newest.
      return (a, b) => (a.priority || 5) - (b.priority || 5) || b.updatedAt - a.updatedAt || byNumberDesc(a, b);
    case "updated":
      return (a, b) => b.updatedAt - a.updatedAt || byNumberDesc(a, b);
    case "created":
      return (a, b) => b.createdAt - a.createdAt || byNumberDesc(a, b);
    case "manual":
      return (a, b) => manualKey(a) - manualKey(b) || (a.number ?? Infinity) - (b.number ?? Infinity) || a.id.localeCompare(b.id);
  }
}

/** The legend entry id of each state (`<category>:<name>`). */
function entryIds(states: readonly WorkflowState[]): Map<string, string> {
  return new Map(states.map((s) => [s.id, `${s.category}:${s.name}`]));
}

/** The issues that match the filter, in the order given. */
export function filterIssues(issues: readonly IssueView[], filter: IssueFilter, ctx: DisplayContext): IssueView[] {
  const text = filter.text.trim().toLowerCase();
  if (text === "" && filter.clauses.length === 0) return [...issues];
  const entryOf = entryIds(ctx.states);
  const matches = (issue: IssueView, clause: FilterClause): boolean => {
    switch (clause.field) {
      case "state":
        return clause.values.includes(entryOf.get(issue.stateId) ?? UNKNOWN_STATE);
      case "assignee":
        return clause.values.includes(issue.assigneeId ?? NONE);
      case "priority":
        return clause.values.includes(String(issue.priority));
      case "label": {
        const labels = ctx.labelIds.get(issue.id);
        if (labels === undefined || labels.size === 0) return clause.values.includes(NONE);
        return clause.values.some((v) => labels.has(v));
      }
    }
  };
  return issues.filter(
    (issue) =>
      filter.clauses.every((c) => matches(issue, c)) &&
      (text === "" || `${issue.key ?? ""} ${issue.title}`.toLowerCase().includes(text)),
  );
}

/**
 * The groups of `issues` (already filtered) for display `d`, each with its issue ids in display order.
 * The board always groups by state, one column per state in workflow order, empty ones included (a state
 * filter keeps only its columns); the list groups by `d.groupBy`, work in hand first, and leaves empty
 * groups out. An issue with two labels is in both label groups.
 */
export function groupIssues(issues: readonly IssueView[], d: IssueDisplay, ctx: DisplayContext): IssueGroup[] {
  const sorted = [...issues].sort(comparator(d.orderBy));
  const board = d.layout === "board";
  const groupBy = board ? "state" : d.groupBy;
  let groups: IssueGroup[];
  switch (groupBy) {
    case "state": {
      const entries = legendOf(ctx.states, sorted).sort(byOrder(board ? WORKFLOW : GROUP_ORDER));
      const only = ctx.filter === undefined ? [] : filterValues(ctx.filter, "state");
      groups = entries
        .filter((e) => (board ? only.length === 0 || only.includes(e.id) : e.issues.length > 0))
        .map((e) => ({ groupId: e.id, label: e.name, issueIds: e.issues.map((i) => i.id), category: e.category }));
      return groups;
    }
    case "priority":
      groups = PRIORITY_ORDER.map((priority) => ({
        groupId: `priority:${priority}`,
        label: PRIORITY_LABELS[priority],
        issueIds: sorted.filter((i) => i.priority === priority).map((i) => i.id),
        priority,
      }));
      break;
    case "assignee": {
      const byUser = new Map<string, string[]>();
      for (const issue of sorted) {
        const key = issue.assigneeId ?? NONE;
        let ids = byUser.get(key);
        if (ids === undefined) byUser.set(key, (ids = []));
        ids.push(issue.id);
      }
      const nameOf = (userId: string) => ctx.members.get(userId)?.name ?? "Unknown member";
      groups = [...byUser.keys()]
        .filter((k) => k !== NONE)
        .sort((a, b) => nameOf(a).localeCompare(nameOf(b)) || a.localeCompare(b))
        .map((userId) => ({ groupId: `assignee:${userId}`, label: nameOf(userId), issueIds: byUser.get(userId)! }));
      groups.push({ groupId: `assignee:${NONE}`, label: "No assignee", issueIds: byUser.get(NONE) ?? [] });
      break;
    }
    case "label": {
      const byLabel = new Map<string, string[]>();
      const add = (key: string, id: string) => {
        let ids = byLabel.get(key);
        if (ids === undefined) byLabel.set(key, (ids = []));
        ids.push(id);
      };
      for (const issue of sorted) {
        const labels = ctx.labelIds.get(issue.id);
        if (labels === undefined || labels.size === 0) add(NONE, issue.id);
        else for (const labelId of labels) add(labelId, issue.id);
      }
      const nameOf = (labelId: string) => ctx.labels.get(labelId)?.name ?? "Unknown label";
      groups = [...byLabel.keys()]
        .filter((k) => k !== NONE)
        .sort((a, b) => nameOf(a).localeCompare(nameOf(b)) || a.localeCompare(b))
        .map((labelId) => ({ groupId: `label:${labelId}`, label: nameOf(labelId), issueIds: byLabel.get(labelId)! }));
      groups.push({ groupId: `label:${NONE}`, label: "No label", issueIds: byLabel.get(NONE) ?? [] });
      break;
    }
    case "none":
      groups = [{ groupId: "all", label: "All issues", issueIds: sorted.map((i) => i.id) }];
      break;
  }
  return groups.filter((g) => g.issueIds.length > 0);
}

// --- manual order (board drag within a column) ---

/** A card as the drop planner reads it. */
export interface Placeable {
  id: string;
  number: number | null;
  sortOrder: number | null;
}

/** Below this gap a midpoint loses precision (about 30 bisections of a gap of 1): rebalance instead. */
export const MIN_ORDER_GAP = 1e-9;
/** The most issues a rebalance places, the dropped one included: one transaction (50 ops). */
export const REBALANCE_MAX = 50;

/**
 * The `sortOrder` patches that put the dragged card at `index` of `column` (the column's cards in manual
 * order, without the dragged one): usually the midpoint between its neighbours' keys, or one step past
 * the only neighbour. When the gap falls under `MIN_ORDER_GAP`, the neighbours around the drop are spaced
 * out again (at most `REBALANCE_MAX` cards, the dragged one included), keeping the column's order.
 */
export function planDrop(column: readonly Placeable[], index: number, draggedId: string): { id: string; sortOrder: number }[] {
  const at = Math.max(0, Math.min(index, column.length));
  const keyAt = (i: number): number | undefined => {
    const card = column[i];
    if (card === undefined) return undefined;
    const key = manualKey(card);
    return Number.isFinite(key) ? key : undefined;
  };
  const prev = keyAt(at - 1);
  const next = keyAt(at);
  if (prev !== undefined && next !== undefined) {
    if (next - prev >= MIN_ORDER_GAP) return [{ id: draggedId, sortOrder: prev + (next - prev) / 2 }];
  } else if (prev !== undefined) {
    return [{ id: draggedId, sortOrder: prev + 1 }];
  } else if (next !== undefined) {
    return [{ id: draggedId, sortOrder: next - 1 }];
  } else {
    return [{ id: draggedId, sortOrder: 0 }];
  }

  // Rebalance: a window of neighbours around the drop, spaced evenly between the keys just outside it.
  const neighbours = REBALANCE_MAX - 1;
  let start = Math.max(0, at - Math.floor(neighbours / 2));
  const end = Math.min(column.length, start + neighbours);
  start = Math.max(0, end - neighbours);
  const ids = [...column.slice(start, at).map((c) => c.id), draggedId, ...column.slice(at, end).map((c) => c.id)];
  const low = keyAt(start - 1);
  const high = keyAt(end);
  const n = ids.length;
  const keyOf = (i: number): number => {
    if (low !== undefined && high !== undefined) return low + ((high - low) * (i + 1)) / (n + 1);
    if (low !== undefined) return low + i + 1;
    if (high !== undefined) return high - (n - i);
    return i;
  };
  return ids.map((id, i) => ({ id, sortOrder: keyOf(i) }));
}

// --- saved per page ---

/**
 * Each page's display settings in the local store (Task 2.5): read once when the workspace opens
 * (`Persistence.loadDisplays`), so a page renders with its settings in its first frame; each change is
 * written at once (`saveDisplay`). Observable per page.
 */
export class DisplaySettings {
  private readonly pages: ObservableMap<string, IssueDisplay>;

  constructor(
    private readonly persistence: { saveDisplay(page: string, value: unknown): Promise<void> },
    saved: ReadonlyMap<string, unknown> = new Map(),
  ) {
    this.pages = observable.map(
      [...saved].map(([page, value]) => [page, parseDisplay(value)]),
      { deep: false },
    );
  }

  get(page: string): IssueDisplay {
    return this.pages.get(page) ?? DEFAULT_DISPLAY;
  }

  set(page: string, display: IssueDisplay): void {
    runInAction(() => this.pages.set(page, display));
    this.persistence.saveDisplay(page, display).catch((e: unknown) => console.error("filigree: saving display settings failed", e));
  }
}
