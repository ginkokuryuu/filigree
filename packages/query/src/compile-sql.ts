// Task 3.4: compile a ResolvedQuery into parameterised SQL over the object's SQLite, with FTS5 for free text.
// It mirrors compile-client.ts rule for rule (docs/query-language.md, "Matching"); Task 3.5 checks that both
// return the same issues. User text only ever reaches the statement as a parameter.
//
// Negation is pushed down to the leaves (De Morgan), so the WHERE holds no NOT over a compound and every
// leaf has a positive and a negative form. A leaf may be NULL only where the client says false (a NULL
// column compared with `=`), and with no NOT above it NULL acts as false; the negative forms test the NULL
// explicitly (`assignee_id IS NULL OR assignee_id <> ?`), so a missing assignee is "not in the list".

import { compileTerm, type CompiledTerm } from "./compile-client";
import { labelNameKey } from "@filigree/domain";
import type { QueryNode } from "./ast";
import { EPOCH_MAX, EPOCH_MIN, KEY_TERM, resolveQuery, type IssueKeyAlt, type ResolveContext, type ResolvedQuery } from "./resolve";

/** Issues per search page (Global Constraints: search pages are `LIMIT 50`). The server passes exactly this. */
export const SEARCH_PAGE_SIZE = 50;

/** The last offset a free-text search may ask for: 10 pages of 50 (bm25 re-ranks the whole match set per page). */
export const SEARCH_MAX_OFFSET = 450;

/** How a search pages: by `offset` (at most SEARCH_MAX_OFFSET) or by the `after` keyset. See `searchPaging`. */
export type SearchPaging = "keyset" | "offset";

export type SqlOptions = {
  /** The host's projects visible to this search (Task 3.6). Must not be empty: the caller runs nothing then. */
  projectIds: readonly string[];
  /** False adds `i.archived_at IS NULL`. Deleted issues are always left out. */
  includeArchived: boolean;
  /**
   * Only archived issues (Task 3.7, the web app's "Include archived" band, which shows only what the local list cannot):
   * `i.archived_at IS NOT NULL`, or an issue of one of `archivedProjectIds` (an archived project's issues leave the
   * cross-project lists too). Needs `includeArchived`.
   */
  archivedOnly?: { archivedProjectIds: readonly string[] };
};

export type SearchSqlOptions = SqlOptions & {
  /** Page size (50). */
  limit: number;
  /** Keyset after the last row of the previous page; queries without free text only. */
  after?: { updatedAt: number; id: string };
  /** Queries with free text only; at most SEARCH_MAX_OFFSET. */
  offset?: number;
  /**
   * Also select the bm25 rank as `search_rank` (lower is better) when the query ranks through the `issues_fts`
   * join; a query without the join has no rank and selects no such column. For merging ranked pages (Task 3.6).
   */
  withRank?: boolean;
};

export type FacetField = "state" | "assignee" | "priority" | "label";

/**
 * A piece of SQL and its parameters, in order. `cost`: the subqueries it holds that are evaluated per candidate
 * issue (a label list or label EXISTS, an FTS5 lookup outside the ranked join); 0 when absent. `costlyClauses`
 * reads it, so the count is taken from exactly the SQL the compiler emits.
 */
type Frag = { sql: string; params: unknown[]; cost?: number };

const costOf = (parts: readonly Frag[]): number => parts.reduce((n, p) => n + (p.cost ?? 0), 0);

const TRUE: Frag = { sql: "1", params: [] };
const FALSE: Frag = { sql: "0", params: [] };

function and(parts: Frag[]): Frag {
  const kept = parts.filter((p) => p.sql !== "1");
  if (kept.some((p) => p.sql === "0")) return FALSE;
  if (kept.length === 0) return TRUE;
  if (kept.length === 1) return kept[0]!;
  return { sql: `(${kept.map((p) => p.sql).join(" AND ")})`, params: kept.flatMap((p) => p.params), cost: costOf(kept) };
}

function or(parts: Frag[]): Frag {
  const kept = parts.filter((p) => p.sql !== "0");
  if (kept.some((p) => p.sql === "1")) return TRUE;
  if (kept.length === 0) return FALSE;
  if (kept.length === 1) return kept[0]!;
  return { sql: `(${kept.map((p) => p.sql).join(" OR ")})`, params: kept.flatMap((p) => p.params), cost: costOf(kept) };
}

/**
 * `col` is one of `values` (`neg`: is none of them); an empty list is false. The negative form has no NULL guard,
 * so it is only for columns the application never leaves NULL: `project_id` and `priority` are NOT NULL in the
 * schema, while `state_id` and `creator_id` are nullable columns that apply always fills (the domain's
 * `Issue.stateId` and `creatorId` are non-null strings). A NULL there would make `state_id <> ?` false where the
 * client says true. The nullable `assignee_id` has its own guarded forms.
 */
function inList(col: string, values: readonly unknown[], neg: boolean): Frag {
  if (values.length === 0) return neg ? TRUE : FALSE;
  if (values.length === 1) return { sql: `${col} ${neg ? "<>" : "="} ?`, params: [values[0]] };
  return { sql: `${col} ${neg ? "NOT IN" : "IN"} (${values.map(() => "?").join(", ")})`, params: [...values] };
}

const LABELS_OF = "SELECT 1 FROM issue_labels WHERE issue_id = i.id";
/** `label: empty`: the issue has no labels (`neg`: has some). A per-candidate lookup, so it costs 1. */
const noLabels = (neg: boolean): Frag => ({ sql: `${neg ? "EXISTS" : "NOT EXISTS"} (${LABELS_OF})`, params: [], cost: 1 });

/**
 * One FTS5 phrase per term: its tokens double-quoted (a `"` doubled, though tokens never hold one), a prefix
 * term's `*` outside the quotes. Several tokens stay one phrase, so they must be adjacent, as on the client.
 */
function phrase(t: CompiledTerm): string {
  return `"${t.tokens.join(" ").replaceAll('"', '""')}"${t.prefix ? " *" : ""}`;
}

/** Phrases separated by spaces: FTS5's implicit AND. */
const matchString = (terms: readonly CompiledTerm[]): string => terms.map(phrase).join(" ");

/** The issue's FTS5 document matches (`neg`: does not). Two-valued: the subquery's rowids are never NULL. */
function ftsIn(match: string, neg: boolean): Frag {
  return { sql: `i.rowid ${neg ? "NOT IN" : "IN"} (SELECT rowid FROM issues_fts WHERE issues_fts MATCH ?)`, params: [match], cost: 1 };
}

/**
 * The issue the key names: same project and `String(number)` equal to the digits (prefix: starting with
 * them). Digits compare as text, so `WEB-012` names no issue; the digits are [0-9] only, so LIKE needs no
 * escaping. An issue with no number never matches by key.
 */
function keyMatch(key: IssueKeyAlt, neg: boolean): Frag {
  const value = key.prefix ? `${key.digits}%` : key.digits;
  const op = key.prefix ? (neg ? "NOT LIKE" : "LIKE") : neg ? "<>" : "=";
  const digits = `CAST(i.number AS TEXT) ${op} ?`;
  return neg
    ? { sql: `(i.project_id <> ? OR i.number IS NULL OR ${digits})`, params: [key.projectId, value] }
    : { sql: `(i.project_id = ? AND ${digits})`, params: [key.projectId, value] };
}

/** Collects the free-text terms that rank through the `issues_fts f` join. */
type Ctx = { join: CompiledTerm[] };

function compile(q: ResolvedQuery, neg: boolean, top: boolean, ctx: Ctx): Frag {
  switch (q.kind) {
    case "and":
    case "or": {
      const parts = q.children.map((c) => compile(c, neg, false, ctx));
      return (q.kind === "and") !== neg ? and(parts) : or(parts);
    }
    case "not":
      return compile(q.child, !neg, false, ctx);
    case "project":
      return inList("i.project_id", q.ids, neg);
    case "state":
      return inList("i.state_id", q.ids, neg);
    case "reporter":
      return inList("i.creator_id", q.ids, neg);
    case "priority":
      return inList("i.priority", q.values, neg);
    case "assignee": {
      // Assigned: in `ids`; unassigned: `none`.
      if (!neg) return or([inList("i.assignee_id", q.ids, false), q.none ? { sql: "i.assignee_id IS NULL", params: [] } : FALSE]);
      return q.none
        ? and([{ sql: "i.assignee_id IS NOT NULL", params: [] }, inList("i.assignee_id", q.ids, true)])
        : or([{ sql: "i.assignee_id IS NULL", params: [] }, inList("i.assignee_id", q.ids, true)]);
    }
    case "label": {
      // Carries any of `ids`; with no labels at all: `none`. The label's issues are listed once per clause (an
      // uncorrelated `IN` subquery: one scan of issue_labels and a Bloom filter), then probed per candidate.
      // Task 3.6 measured the earlier per-candidate form, `EXISTS (SELECT 1 FROM issue_labels WHERE issue_id = i.id
      // AND label_id = ?)`, at 1.2 ms per clause over 5,000 issues; this form beat or matched it on every shape
      // timed but 8 negated clauses (now beyond the server's label-clause guard). `issue_id` is NOT NULL (a column of
      // issue_labels' WITHOUT ROWID primary key, which SQLite keeps NOT NULL), so `NOT IN` has no NULL trap: an
      // issue is in the list or it is not. Split-decomposable (decision 0004 rule 2): a link
      // lives in its issue's project, so the list only ever holds issues of the project being tested.
      const any: Frag =
        q.ids.length === 0
          ? FALSE
          : {
              sql: `i.id ${neg ? "NOT IN" : "IN"} (SELECT issue_id FROM issue_labels WHERE label_id ${q.ids.length === 1 ? "= ?" : `IN (${q.ids.map(() => "?").join(", ")})`})`,
              params: [...q.ids],
              cost: 1,
            };
      if (!neg) return or([any, q.none ? noLabels(false) : FALSE]);
      const notAny: Frag = any === FALSE ? TRUE : any;
      return and([notAny, q.none ? noLabels(true) : TRUE]);
    }
    case "date": {
      const col = q.field === "created" ? "i.created_at" : "i.updated_at";
      // An open end (EPOCH_MIN / EPOCH_MAX) holds for every timestamp, so it is left out.
      const parts = q.ranges.map((r) => {
        const from = r.from > EPOCH_MIN ? [{ sql: `${col} ${neg ? "<" : ">="} ?`, params: [r.from] }] : [];
        const to = r.to < EPOCH_MAX ? [{ sql: `${col} ${neg ? ">=" : "<"} ?`, params: [r.to] }] : [];
        return neg ? or([...from, ...to]) : and([...from, ...to]);
      });
      return neg ? and(parts) : or(parts);
    }
    case "text": {
      // Every term matches; a term with a key matches by text or by key. No terms left: true.
      const terms = q.terms.map(compileTerm).filter((t): t is CompiledTerm => t !== null);
      const plain = terms.filter((t) => !t.key);
      const parts: Frag[] = [];
      if (plain.length > 0) {
        if (top && !neg) ctx.join.push(...plain);
        else parts.push(ftsIn(matchString(plain), neg));
      }
      for (const t of terms) {
        if (!t.key) continue;
        const byText = t.tokens.length > 0 ? ftsIn(matchString([t]), neg) : neg ? TRUE : FALSE;
        const byKey = keyMatch(t.key, neg);
        parts.push(neg ? and([byText, byKey]) : or([byText, byKey]));
      }
      return neg ? or(parts) : and(parts);
    }
  }
}

/** The WHERE's own clauses for a query: the children of a top-level AND each on their own line. */
function topClauses(q: ResolvedQuery, ctx: Ctx): Frag[] {
  if (q.kind === "and") return q.children.flatMap((c) => topClauses(c, ctx));
  return [compile(q, false, true, ctx)];
}

/**
 * The subqueries the compiled WHERE evaluates per candidate issue, for the server's cost guard (Task 3.6): each
 * label value list (`label: a, b` is one), each `label: empty` lookup (so `label: a, empty` is two), and each
 * FTS5 lookup outside the ranked join: a free-text group under `not` or `or`, and every term carrying an issue
 * key, wherever it is (its text alternative is a lookup of its own). Free text in the top-level AND ranks through
 * the join and costs nothing; structured fields compare columns and cost nothing. Taken from the fragments
 * `compileToSql` builds, after constant folding, so the count is the statement's own.
 */
export function costlyClauses(q: ResolvedQuery): number {
  return costOf(topClauses(q, { join: [] }));
}

/** A structured leaf that compiles to no constant in either polarity: what `worstCaseCost` puts in place of each. */
function opaque(q: ResolvedQuery): ResolvedQuery {
  const SOME = ["worst-case"];
  switch (q.kind) {
    case "and":
    case "or":
      return { kind: q.kind, children: q.children.map(opaque) };
    case "not":
      return { kind: "not", child: opaque(q.child) };
    case "project":
    case "state":
    case "reporter":
      return { kind: q.kind, ids: SOME };
    case "assignee":
      return { kind: "assignee", ids: SOME, none: q.none };
    case "priority":
      return { kind: "priority", values: [0] };
    case "date":
      return { kind: "date", field: q.field, ranges: [{ from: 0, to: 1 }] };
    case "label":
    case "text":
      return q; // their cost is resolved below from the names themselves
  }
}

/**
 * `costlyClauses` of the query as if every name it uses existed and no structured clause folded to a constant: the
 * most subqueries it can compile to, whoever asks and whenever. Every label and every issue key's project resolves;
 * every `project:`, `state:`, `assignee:`, `reporter:`, `priority:` and date clause (relative ranges included, whatever
 * `now` is) becomes a column test, true for some issues and false for others. Constant folding only ever removes costly
 * clauses (a FALSE in an `and`, a TRUE in an `or`), so no resolution counts more (final review C-I1: an unknown
 * `state:` folded a group of label clauses out of the count). The Worker checks this before any object request; the
 * object then counts the resolved query itself (`costlyClauses`), which this bounds.
 */
export function worstCaseCost(ast: QueryNode): number {
  const labels = new Map<string, string>();
  const projects = new Map<string, string>();
  const walk = (n: QueryNode): void => {
    switch (n.kind) {
      case "and":
      case "or":
        n.children.forEach(walk);
        return;
      case "not":
        walk(n.child);
        return;
      case "field":
        if (n.field === "label") for (const v of n.values) if (v.kind === "text") labels.set(labelNameKey(v.value), `label-${labels.size}`);
        return;
      case "text":
        for (const t of n.terms) {
          const key = KEY_TERM.exec(t);
          if (key) projects.set(key[1]!, `project-${projects.size}`);
        }
    }
  };
  walk(ast);
  const ctx: ResolveContext = { me: "", now: 0, projectsByKey: projects, membersByName: new Map(), statesByName: new Map(), labelsByName: labels };
  return costlyClauses(opaque(resolveQuery(ast, ctx)));
}

/** Whether the query has free text anywhere (a term with tokens or a key): it then needs the FTS5 index. */
export function hasFreeText(q: ResolvedQuery): boolean {
  switch (q.kind) {
    case "and":
    case "or":
      return q.children.some(hasFreeText);
    case "not":
      return hasFreeText(q.child);
    case "text":
      return q.terms.some((t) => compileTerm(t) !== null);
    default:
      return false;
  }
}

/**
 * The one paging rule (Task 3.6's cursors follow it): a query with free text anywhere (`hasFreeText`) pages by
 * offset, whether or not it ranks through the join (text only under `not`/`or`, or only a key, sorts by
 * `updated_at` but still pages by offset); a query without free text pages by keyset.
 */
export function searchPaging(q: ResolvedQuery): SearchPaging {
  return hasFreeText(q) ? "offset" : "keyset";
}

type Where = { from: string; clauses: Frag[]; ranked: boolean };

function whereOf(q: ResolvedQuery, opts: SqlOptions): Where {
  if (opts.projectIds.length === 0) throw new RangeError("projectIds must not be empty: run nothing instead");
  const ctx: Ctx = { join: [] };
  const own = topClauses(q, ctx).filter((c) => c.sql !== "1");
  const clauses: Frag[] = [
    inListAlways("i.project_id", opts.projectIds),
    { sql: "i.deleted_at IS NULL", params: [] },
    ...(opts.includeArchived ? [] : [{ sql: "i.archived_at IS NULL", params: [] }]),
    ...(opts.archivedOnly === undefined ? [] : [archivedOnlyClause(opts.archivedOnly.archivedProjectIds)]),
    ...own,
  ];
  const ranked = ctx.join.length > 0;
  // The spec writes `f MATCH ?`; SQLite resolves no column `f` through an alias (workerd: "no such column: f"),
  // so the match names the FTS5 table's hidden column of its own name.
  if (ranked) clauses.push({ sql: "f.issues_fts MATCH ?", params: [matchString(ctx.join)] });
  // FTS5 first, pinned with CROSS JOIN (SQLite never reorders one). With a plain JOIN, SQLite reordered it once
  // 13-16 negated terms sat beside the ranked one: it read every issue and ran the MATCH per issue, 78-99 ms on
  // 5,000 issues against 7-9 ms pinned (Task 3.6).
  return { from: ranked ? "FROM issues_fts f\nCROSS JOIN issues i ON i.rowid = f.rowid" : "FROM issues i", clauses, ranked };
}

/** An archived issue, or any issue of an archived project. A plain column test and a project list: no subquery. */
function archivedOnlyClause(archivedProjectIds: readonly string[]): Frag {
  if (archivedProjectIds.length === 0) return { sql: "i.archived_at IS NOT NULL", params: [] };
  const list = inListAlways("i.project_id", archivedProjectIds);
  return { sql: `(i.archived_at IS NOT NULL OR ${list.sql})`, params: list.params };
}

/** `col IN (?, …)` even for one value (the visible projects). */
function inListAlways(col: string, values: readonly unknown[]): Frag {
  return { sql: `${col} IN (${values.map(() => "?").join(", ")})`, params: [...values] };
}

const render = (clauses: Frag[]): Frag => ({
  sql: `WHERE ${clauses.map((c) => c.sql).join("\n  AND ")}`,
  params: clauses.flatMap((c) => c.params),
});

/**
 * One page of matching issues (`SELECT i.*`). With free text joined through FTS5, ordered by `f.rank, i.id`
 * and paged by `offset` (at most SEARCH_MAX_OFFSET); otherwise ordered by `i.updated_at DESC, i.id`, paged
 * by the `after` keyset (or by `offset` when the query's only free text sits under `not`/`or` or is a key).
 */
export function compileToSql(q: ResolvedQuery, opts: SearchSqlOptions): { sql: string; params: unknown[] } {
  if (!Number.isSafeInteger(opts.limit) || opts.limit < 1) throw new RangeError(`limit must be a positive integer, got ${opts.limit}`);
  const free = searchPaging(q) === "offset";
  if (opts.offset !== undefined) {
    if (!free) throw new RangeError("offset is for queries with free text; use after");
    if (!Number.isSafeInteger(opts.offset) || opts.offset < 0 || opts.offset > SEARCH_MAX_OFFSET) {
      throw new RangeError(`offset must be an integer from 0 to ${SEARCH_MAX_OFFSET}, got ${opts.offset}`);
    }
  }
  if (opts.after !== undefined && free) throw new RangeError("after is for queries without free text; use offset");
  const { from, clauses, ranked } = whereOf(q, opts);
  if (opts.after !== undefined) {
    const { updatedAt, id } = opts.after;
    clauses.push({ sql: "(i.updated_at < ? OR (i.updated_at = ? AND i.id > ?))", params: [updatedAt, updatedAt, id] });
  }
  const where = render(clauses);
  const order = ranked ? "ORDER BY f.rank, i.id" : "ORDER BY i.updated_at DESC, i.id";
  const page = opts.offset !== undefined && opts.offset > 0 ? `LIMIT ${opts.limit} OFFSET ${opts.offset}` : `LIMIT ${opts.limit}`;
  const select = ranked && opts.withRank === true ? "SELECT i.*, f.rank AS search_rank" : "SELECT i.*";
  return { sql: [`${select} ${from}`, where.sql, order, page].join("\n"), params: where.params };
}

const FACET_COLUMN: Record<FacetField, string> = {
  state: "i.state_id",
  assignee: "i.assignee_id",
  priority: "i.priority",
  label: "il.label_id",
};

/**
 * Counts per value of `field` over the same WHERE (`value`, `count` rows). NULL is the "none" bucket
 * (unassigned, no labels); an issue with two labels counts under both. Bounded by the match set, so no offset.
 *
 * `GROUP BY +col`: the unary plus keeps SQLite from walking an index ordered by the column just to skip the
 * GROUP BY sort (`issues_project_state_assignee` for `state`, `issues_assignee_state` for `assignee`), which reads
 * every issue row in index order, at random. Measured on 5,000 issues (Task 3.6): the state facet of every issue
 * took 33-36 ms that way, 4-5 ms with the plus (rows read in rowid order, then a small sort).
 */
export function compileFacetSql(q: ResolvedQuery, field: FacetField, opts: SqlOptions): { sql: string; params: unknown[] } {
  const { from, clauses } = whereOf(q, opts);
  const col = FACET_COLUMN[field];
  const joins = field === "label" ? `${from}\nLEFT JOIN issue_labels il ON il.issue_id = i.id` : from;
  const where = render(clauses);
  return { sql: [`SELECT ${col} AS value, COUNT(*) AS count ${joins}`, where.sql, `GROUP BY +${col}`].join("\n"), params: where.params };
}
