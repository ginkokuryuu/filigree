// How a list or board page shows its issues (UI layout spec §2–§4): the Display menu's settings, the one
// filter model (the query string: the query bar, the Filter menu and the legend strip all write it, Task 3.7),
// the grouping and the order, and the board's manual order. Pure functions over store rows, unit-tested
// without rendering. Grouping returns issue ids: each row reads its own issue from the store, so a MobX
// row observes only that issue and one edit re-renders one row, not the list. The board's manual order
// (`compareManual`, `planDrop`) is in @filigree/domain, the one contract a server-side order shares.
//
// The grouping, filter and sort rules here were written for Filigree, after reading bolt-issues'
// apps/web/src/components/issue-rows.ts (https://github.com/peculiarnewbie/bolt-issues), whose test cases
// display.test.ts adapts; a few short idioms are shared (`priority || 5`, the 1-2-3-4-0 priority order, a
// group of ids). bolt-issues is used under its MIT licence:
//
//   MIT License
//
//   Copyright (c) 2026 the bolt-issues authors
//
//   Permission is hereby granted, free of charge, to any person obtaining a copy
//   of this software and associated documentation files (the "Software"), to deal
//   in the Software without restriction, including without limitation the rights
//   to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
//   copies of the Software, and to permit persons to whom the Software is
//   furnished to do so, subject to the following conditions:
//
//   The above copyright notice and this permission notice shall be included in all
//   copies or substantial portions of the Software.
//
//   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
//   IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
//   FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
//   AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
//   LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
//   OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
//   SOFTWARE.
import { compareManual, type Label, type Member, type Priority, type WorkflowState, type WorkflowStateCategory } from "@filigree/domain";
import { observable, runInAction, type ObservableMap } from "mobx";
import type { IssueView } from "@/store/workspace-store";
import { mkAnd, mkRoot, parseQuery, serialize, type QueryNode, type Value } from "@filigree/query";
import { parser as queryGrammar } from "@filigree/query/lezer";
import { byOrder, GROUP_ORDER, legendSteps, runSteps, STEP_CHUNK, WORKFLOW } from "./issue-groups";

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

/** The order a layout uses: manual order is the board's only (layout §2), so the list takes priority instead. */
export function effectiveOrder(d: IssueDisplay): IssueDisplay["orderBy"] {
  return d.orderBy === "manual" && d.layout !== "board" ? "priority" : d.orderBy;
}

/** The orders the Display menu offers for a layout. */
export function ordersFor(layout: IssueDisplay["layout"]): readonly IssueDisplay["orderBy"][] {
  return layout === "board" ? ORDER_BYS : ORDER_BYS.filter((o) => o !== "manual");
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

// --- the filter model: one query string (Task 3.7) ---
//
// The query bar's text is the page's one filter (layout §2). The Filter menu and the legend strip edit its top-level
// clauses as AST and write the query back through `serialize`; the list's derivation (list-view.ts) compiles it with
// `compileToPredicate`. A clause the menus edit is a top-level, positive `field:` clause with a value list (`state:
// Todo, "In Progress"`); anything else the user typed (negations, `or`, dates, free text) is left as it is.

export type FilterField = "state" | "assignee" | "priority" | "label";
export const FILTER_FIELDS: readonly FilterField[] = ["state", "assignee", "priority", "label"];

type FieldNode = Extract<QueryNode, { kind: "field" }>;

/** The empty query: every issue. */
export const EMPTY_QUERY = "";

/** The query's AST, or null while it does not parse (the bar shows the error; the menus do not edit it). */
export function queryAst(query: string): QueryNode | null {
  const parsed = parseQuery(query);
  return parsed.ok ? parsed.ast : null;
}

/** The top level's terms: an `and`'s children, or the query itself (the empty query has none). */
function topLevel(ast: QueryNode): QueryNode[] {
  return ast.kind === "and" ? ast.children : [ast];
}

const isClause = (node: QueryNode, field: FilterField): node is FieldNode => node.kind === "field" && node.field === field && node.op === ":";

/** How two values are compared: names case-insensitively (NFC), as the resolver matches them. */
function valueKey(v: Value): string {
  if (v.kind === "text") return `t:${nameKey(v.value)}`;
  return v.kind === "date" ? `d:${JSON.stringify(v.value)}` : v.kind;
}

/** The values of the query's top-level `field:` clauses, in order. */
export function clauseValues(ast: QueryNode | null, field: FilterField): Value[] {
  if (ast === null) return [];
  return topLevel(ast).flatMap((n) => (isClause(n, field) ? n.values : []));
}

/** Whether a top-level `field:` clause holds any of `forms` (the ways of writing one value: `me` or a full name). */
export function hasClauseValue(ast: QueryNode | null, field: FilterField, forms: readonly Value[]): boolean {
  const keys = new Set(forms.map(valueKey));
  return clauseValues(ast, field).some((v) => keys.has(valueKey(v)));
}

/**
 * The query with `forms[0]` added to its top-level `field:` clause (a new clause at the end when it has none), or,
 * when the clause already holds any of `forms`, with those taken out; a clause left with no value goes. Returns the
 * query unchanged while it does not parse.
 */
export function toggleClauseValue(query: string, field: FilterField, forms: readonly Value[]): string {
  const ast = queryAst(query);
  if (ast === null || forms.length === 0) return query;
  const keys = new Set(forms.map(valueKey));
  const children = [...topLevel(ast)];
  const at = children.findIndex((n) => isClause(n, field));
  if (hasClauseValue(ast, field, forms)) {
    const out: QueryNode[] = [];
    for (const n of children) {
      if (!isClause(n, field)) {
        out.push(n);
        continue;
      }
      const values = n.values.filter((v) => !keys.has(valueKey(v)));
      if (values.length > 0) out.push({ ...n, values });
    }
    return serialize(mkRoot(out.length === 0 ? null : mkAnd(out)));
  }
  if (at < 0) children.push({ kind: "field", field, op: ":", values: [forms[0]!] });
  else children[at] = { ...(children[at] as FieldNode), values: [...(children[at] as FieldNode).values, forms[0]!] };
  return serialize(mkAnd(children));
}

/** The query without its top-level clauses of `fields`. */
export function withoutClauses(ast: QueryNode, fields: readonly FilterField[]): QueryNode {
  const rest = topLevel(ast).filter((n) => !fields.some((f) => isClause(n, f)));
  return mkRoot(rest.length === 0 ? null : mkAnd(rest));
}

/** "Clear filters": the query without the clauses the Filter menu writes (free text and anything else stay). */
export function clearFilterClauses(query: string): string {
  const ast = queryAst(query);
  return ast === null ? query : serialize(withoutClauses(ast, FILTER_FIELDS));
}

/** How many values the Filter menu's clauses hold (the Filter button's count). */
export function filterCount(ast: QueryNode | null): number {
  return FILTER_FIELDS.reduce((n, f) => n + clauseValues(ast, f).length, 0);
}

/**
 * "Close the filter box" on a narrow screen (Task 2.5's close cleared only the typed text): the query without its
 * top-level free text, every clause kept. A query that does not parse (`state:Todo label:`, half-typed) keeps the
 * clauses of `lastValid`, the last query that parsed (what the list shows): fix round 2.
 */
export function withoutFreeText(query: string, lastValid: string = EMPTY_QUERY): string {
  const ast = queryAst(query) ?? queryAst(lastValid);
  if (ast === null) return EMPTY_QUERY;
  const rest = topLevel(ast).filter((n) => n.kind !== "text");
  return serialize(mkRoot(rest.length === 0 ? null : mkAnd(rest)));
}

/** How names are compared, as the resolver matches them: trimmed, NFC, lower case. */
export function nameKey(name: string): string {
  return name.trim().normalize("NFC").toLowerCase();
}

/** The name keys of the top-level `state:` clause: the board keeps only these columns. */
export function stateClauseNames(ast: QueryNode | null): ReadonlySet<string> {
  const names = new Set<string>();
  for (const v of clauseValues(ast, "state")) if (v.kind === "text") names.add(nameKey(v.value));
  return names;
}

/**
 * Whether the token ending at the caret is a free-text word being typed. Its partial form may lex as a keyword
 * (fix round 2): `me` and `empty` outside a field (on the way to `meeting`, `emptying`), and `or` or `and` with
 * nothing typed after them (`order`, `android`); with the `*` they read as words. A field's `me` (`assignee: me`)
 * is a value, never prefixed, and so is an `or` or `and` right after a field's colon (`label: or`): a keyword in a
 * value's place is not a word being typed.
 */
function typedWord(name: string, parent: string | undefined, before: string, after: string): boolean {
  if (name === "Word" || name === "Me" || name === "Empty") return parent === "Text";
  if (name === "OrKw" || name === "AndKw") return after.trim() === "" && !/:\s*$/.test(before);
  return false;
}

/**
 * The query the list filters by while the user types (user ruling 2026-12-15, Task 3.7 fix round 1): the free-text
 * word that ends at the caret is matched as a prefix, so `cach` already finds `cache`. Only for the live list: the
 * bar, the URL, a saved search and server search keep the query exactly as typed (no `*` is ever written). Not
 * applied to a field's value, a quoted phrase, a word that already ends in `*`, or when the caret is elsewhere;
 * a query the parser would refuse with the `*` (over the length cap) stays as it is.
 */
export function liveQuery(query: string, caret: number | null): string {
  if (caret === null || caret <= 0 || caret > query.length) return query;
  const node = queryGrammar.parse(query).resolveInner(caret, -1);
  if (node.to !== caret || query[caret - 1] === "*" || !typedWord(node.name, node.parent?.name, query.slice(0, node.from), query.slice(caret))) return query;
  const live = `${query.slice(0, caret)}*${query.slice(caret)}`;
  return parseQuery(live).ok ? live : query;
}

const text = (value: string): Value => ({ kind: "text", value });
/** The query words for each priority (the resolver's names). */
export const PRIORITY_WORDS: Record<Priority, string> = { 0: "none", 1: "urgent", 2: "high", 3: "medium", 4: "low" };

/** How the menus write each value: the first form is written, any form counts as the value being in the clause. */
export const filterForms = {
  state: (name: string): Value[] => [text(name)],
  /** A member by full name (`assignee: "Ana Lima"`, Task 3.2); the signed-in user also as `me`. */
  assignee: (name: string, self: boolean): Value[] => (self ? [{ kind: "me" }, text(name)] : [text(name)]),
  noAssignee: (): Value[] => [{ kind: "empty" }],
  priority: (p: Priority): Value[] => (p === 0 ? [text("none"), { kind: "empty" }] : [text(PRIORITY_WORDS[p])]),
  label: (name: string): Value[] => [text(name)],
  noLabel: (): Value[] => [{ kind: "empty" }],
};

// --- grouping and order ---

/** What grouping and filtering read besides the issues: the store's maps for the page. */
export interface DisplayContext {
  /** The page's workflow states (one project's, or every visible project's). */
  states: readonly WorkflowState[];
  members: ReadonlyMap<string, Member>;
  labels: ReadonlyMap<string, Label>;
  /** Per issue, its label ids (the store's `labelIds` index). */
  labelIds: ReadonlyMap<string, ReadonlySet<string>>;
  /** The query's top-level `state:` names (`stateClauseNames`): the board shows only these columns. */
  onlyStates?: ReadonlySet<string>;
}

export interface IssueGroup {
  /** `<category>:<name>` (a state legend entry), `assignee:<id|none>`, `priority:<n>`, `label:<id|none>` or `all`. */
  groupId: string;
  label: string;
  issueIds: string[];
  /** A state group's category (its symbol). */
  category?: WorkflowStateCategory;
  /** A state group's first state (its look). */
  stateId?: string | undefined;
  /** A priority group's priority (its symbol). */
  priority?: Priority;
}

export const PRIORITY_LABELS: Record<Priority, string> = { 0: "No priority", 1: "Urgent", 2: "High", 3: "Medium", 4: "Low" };
/** Priority groups and pickers: the most urgent first, no priority last. */
export const PRIORITY_ORDER: readonly Priority[] = [1, 2, 3, 4, 0];
const NO_STATES: ReadonlySet<string> = new Set();
/** The group id part for no assignee and no label. */
const NONE = "none";

/** Newer first: by number (creation order in a project), a pending create (no number yet) first. */
const byNumberDesc = (a: IssueView, b: IssueView) => (b.number ?? Infinity) - (a.number ?? Infinity) || a.id.localeCompare(b.id);

/** The order a display shows issues in (`effectiveOrder`), as a comparator. */
export function comparator(orderBy: IssueDisplay["orderBy"]): (a: IssueView, b: IssueView) => number {
  switch (orderBy) {
    case "priority":
      // Most urgent first, no priority last; ties: the most recently updated, then the newest.
      return (a, b) => (a.priority || 5) - (b.priority || 5) || b.updatedAt - a.updatedAt || byNumberDesc(a, b);
    case "updated":
      return (a, b) => b.updatedAt - a.updatedAt || byNumberDesc(a, b);
    case "created":
      return (a, b) => b.createdAt - a.createdAt || byNumberDesc(a, b);
    case "manual":
      return compareManual;
  }
}

/**
 * The groups of `issues` (already filtered) for display `d`, each with its issue ids in display order.
 * The board always groups by state, one column per state in workflow order, empty ones included (a state
 * filter keeps only its columns); the list groups by `d.groupBy`, work in hand first, and leaves empty
 * groups out. An issue with two labels is in both label groups.
 */
export function groupIssues(issues: readonly IssueView[], d: IssueDisplay, ctx: DisplayContext): IssueGroup[] {
  return runSteps(groupIssueSteps(issues, d, ctx));
}

/**
 * `groupIssues` in steps, for idle-time preparation (list-view.ts): every pass over the issues yields each
 * `STEP_CHUNK` issues, so no step is long on a phone (Phase 3 polish: the last step took about 29 ms at a 4x CPU
 * slowdown). Issues that arrive already in display order (a list view's, list-view.ts `sortedBase`) are checked in
 * steps and not sorted again; any others are sorted in one step.
 */
export function* groupIssueSteps(issues: readonly IssueView[], d: IssueDisplay, ctx: DisplayContext): Generator<void, IssueGroup[]> {
  const compare = comparator(effectiveOrder(d));
  let ordered = true;
  for (let i = 1; i < issues.length && ordered; i++) {
    if (compare(issues[i - 1]!, issues[i]!) > 0) ordered = false;
    if (i % STEP_CHUNK === 0) yield;
  }
  // A stable sort of issues already in order would change nothing.
  const sorted = ordered ? issues : [...issues].sort(compare);
  const board = d.layout === "board";
  const groupBy = board ? "state" : d.groupBy;
  let groups: IssueGroup[];
  /** `ids` of `list`, yielding every `STEP_CHUNK` issues across calls. */
  let mapped = 0;
  function* idsOf(list: readonly IssueView[]): Generator<void, string[]> {
    const ids: string[] = new Array<string>(list.length);
    for (let i = 0; i < list.length; i++) {
      ids[i] = list[i]!.id;
      if (++mapped % STEP_CHUNK === 0) yield;
    }
    return ids;
  }
  switch (groupBy) {
    case "state": {
      const entries = (yield* legendSteps(ctx.states, sorted)).sort(byOrder(board ? WORKFLOW : GROUP_ORDER));
      const only = ctx.onlyStates ?? NO_STATES;
      groups = [];
      for (const e of entries) {
        if (!(board ? only.size === 0 || only.has(nameKey(e.name)) : e.issues.length > 0)) continue;
        groups.push({ groupId: e.id, label: e.name, issueIds: yield* idsOf(e.issues), category: e.category, stateId: e.states[0]?.id });
      }
      return groups;
    }
    case "priority": {
      const byPriority = new Map<Priority, string[]>(PRIORITY_ORDER.map((p) => [p, []]));
      for (let i = 0; i < sorted.length; i++) {
        const issue = sorted[i]!;
        byPriority.get(issue.priority)?.push(issue.id);
        if ((i + 1) % STEP_CHUNK === 0) yield;
      }
      groups = PRIORITY_ORDER.map((priority) => ({
        groupId: `priority:${priority}`,
        label: PRIORITY_LABELS[priority],
        issueIds: byPriority.get(priority)!,
        priority,
      }));
      break;
    }
    case "assignee": {
      const byUser = new Map<string, string[]>();
      for (let i = 0; i < sorted.length; i++) {
        const issue = sorted[i]!;
        const key = issue.assigneeId ?? NONE;
        let ids = byUser.get(key);
        if (ids === undefined) byUser.set(key, (ids = []));
        ids.push(issue.id);
        if ((i + 1) % STEP_CHUNK === 0) yield;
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
      for (let i = 0; i < sorted.length; i++) {
        const issue = sorted[i]!;
        const labels = ctx.labelIds.get(issue.id);
        if (labels === undefined || labels.size === 0) add(NONE, issue.id);
        else for (const labelId of labels) add(labelId, issue.id);
        if ((i + 1) % STEP_CHUNK === 0) yield;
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
      groups = [{ groupId: "all", label: "All issues", issueIds: yield* idsOf(sorted) }];
      break;
  }
  return groups.filter((g) => g.issueIds.length > 0);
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
