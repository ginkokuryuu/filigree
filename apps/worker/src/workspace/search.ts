// Task 3.6: server search and facets in one host object (the `search` and `facets` RPCs). The Worker sends the
// parsed AST, never the string or resolved IDs: visibility lives here, so each host intersects the projects
// asked for with the ones the actor can see and resolves names with its own tables (`projects`, `members`,
// `workflow_states`, `labels`; after a split, from its mirrors). Then the Task 3.4 SQL runs over those projects.
// Merging hosts, and the opaque cursor, are cross-project.ts's.
//
// Split-decomposable (decision 0004 rule 2): every statement reads the projects asked for through an explicit
// `project_id` list, and the resolution reads workspace tables by name and this host's own projects.
import { formatIssueKey, labelNameKey, type Issue, type Role } from "@filigree/domain";
import {
  compileFacetSql,
  compileToSql,
  costlyClauses,
  hasFreeText,
  KEY_TERM,
  memberNameIndex,
  resolveQuery,
  SEARCH_MAX_OFFSET,
  SEARCH_PAGE_SIZE,
  searchPaging,
  type FacetField,
  type QueryNode,
  type ResolveContext,
  type ResolvedQuery,
  type SearchPaging,
  queryTerms,
  tokenize,
  worstCaseCost,
} from "@filigree/query";
import type { Actor } from "@filigree/sync";
import { assertFtsReady, IndexBuildingError } from "./fts-backfill";
import { rowToEntity, type ColumnRow } from "./rows";
import { visibleProjectIds } from "./visibility";

/** An issue as search returns it: with its key, built by its host from the project key. */
export type SearchIssue = Issue & { key: string };

/** One host's position in a search: after a row (keyset, structured queries) or an offset (free text). */
export type HostCursor = { kind: "keyset"; updatedAt: number; id: string } | { kind: "offset"; offset: number };

/**
 * One host's page: at most SEARCH_PAGE_SIZE issues in the host's order, their bm25 ranks when the query ranks
 * (else null), the paging mode (`searchPaging`) and whether the page is full (more may follow).
 */
export type HostSearchPage = { mode: SearchPaging; issues: SearchIssue[]; ranks: number[] | null; full: boolean };

/**
 * Why a host answers no page: the actor is not a member, the cursor does not fit the query, the query has more
 * costly clauses than server search allows (`message` and `offset` as a parse error's), or the query has free
 * text while the FTS5 backfill runs (`progress` 0–1). A project the actor cannot see is never a refusal.
 */
export type SearchRefusal =
  | { error: "forbidden" }
  | { error: "bad_cursor" }
  | { error: "too_costly"; message: string; offset: number }
  | { error: "index_building"; progress: number };

/** `archived: "only"`: archived issues and archived projects' issues only (Task 3.7); absent: every issue as before. */
export type HostSearchOptions = { projectIds: readonly string[] | null; cursor: HostCursor | null; archived?: "only" };
export type HostFacetOptions = { projectIds: readonly string[] | null; field: FacetField };
/** Facets also refuse a field they cannot count. */
export type FacetRefusal = SearchRefusal | { error: "bad_field" };

/** One facet bucket: a state, assignee or label id, a priority number as text, or `none` (unassigned, no labels). */
export type FacetCount = { id: string; count: number };
export const FACET_NONE = "none";
export const FACET_FIELDS: readonly FacetField[] = ["state", "assignee", "priority", "label"];

/**
 * Most costly clauses a server search or facets call takes: a CPU guard, server-only (the client compiler has
 * none). A costly clause is a subquery the compiled SQL evaluates per candidate issue, counted by `worstCaseCost`
 * (`@filigree/query`, from the compiler's own fragments): each `label:` value list, each `label: empty` (so
 * `label: a, empty` is two), each issue-key term (`WEB-12`, `WEB-1*`) wherever it is, and each free-text group
 * under `not` or `or`. Free text in the top-level AND ranks through the join and is not costly.
 * Controller ruling (Task 3.6): the value keeps the worst query at the caps under the 10 ms limit at 5,000 issues
 * (search.timing.ts). 3 did not: 3 `-label:` clauses with 29 structured clauses measured 11 ms (8th of 9).
 */
export const SERVER_SEARCH_MAX_COSTLY_CLAUSES = 2;

/**
 * Most terms (`queryTerms`, as the parser counts them) a server search or facets call takes, below the client's
 * QUERY_MAX_TERMS (32): a CPU guard, server-only. Every structured clause is evaluated per candidate issue, so at the
 * costly-clause cap 30 clauses every row passes took the worst head from 9 ms to 11-12 ms (8th of 9) at 5,000
 * issues. At 16 the worst shape (`label: empty -label: Bug` + all-pass filler) measured 10-11 ms; at 12 every shape's
 * median is at or under 10 ms and its 8th of 9 at 9-10, apart from isolated spikes (Task 3.6 fix round 2,
 * search.timing.ts).
 */
export const SERVER_SEARCH_MAX_TERMS = 12;

/**
 * The fewest characters (code points of the token the `*` applies to) a free-text prefix term needs in server search
 * (final review C-I2; 4 by controller ruling). FTS5 has no prefix index here, so a prefix merges the doclists of every
 * token it starts: at 5,000 issues `a*` measured several times the at-cap worst, and the commonest 3-letter stems 8-10 ms
 * (`con*` 58 % of the issues, `pro*`), over the 7 ms line; the 4-letter stems are timed in search.timing.ts. Counted 0
 * by the costly-clause guard, a short prefix needs a rule of its own. The client's live bar filters in memory and is not
 * held to it. An issue-key prefix (`WEB-1*`) is exempt: each counts as a costly clause.
 */
export const SERVER_SEARCH_MIN_PREFIX = 4;

/** The first free-text prefix term whose last token is shorter than `SERVER_SEARCH_MIN_PREFIX`, or null. */
function shortPrefix(ast: QueryNode): string | null {
  switch (ast.kind) {
    case "and":
    case "or":
      for (const c of ast.children) {
        const found = shortPrefix(c);
        if (found !== null) return found;
      }
      return null;
    case "not":
      return shortPrefix(ast.child);
    case "field":
      return null;
    case "text":
      for (const term of ast.terms) {
        if (!term.endsWith("*") || KEY_TERM.test(term)) continue;
        const last = tokenize(term.slice(0, -1)).at(-1);
        if (last !== undefined && [...last].length < SERVER_SEARCH_MIN_PREFIX) return term;
      }
      return null;
  }
}

/**
 * The parse-style error for a query over SERVER_SEARCH_MAX_TERMS or SERVER_SEARCH_MAX_COSTLY_CLAUSES, or with a prefix
 * term under SERVER_SEARCH_MIN_PREFIX, or null. Costly clauses are counted as if every name the query uses existed and
 * no structured clause folded away (`worstCaseCost`), so the answer is the same for every caller and an upper bound of
 * what the host then counts. The AST carries no source offsets, so the offset is 0 (the start of the query), not the
 * extra term's.
 */
export function serverSearchGuard(ast: QueryNode): { message: string; offset: number } | null {
  if (queryTerms(ast) > SERVER_SEARCH_MAX_TERMS) return { message: `Server search allows at most ${SERVER_SEARCH_MAX_TERMS} terms`, offset: 0 };
  const short = shortPrefix(ast);
  if (short !== null) {
    return { message: `Server search needs at least ${SERVER_SEARCH_MIN_PREFIX} characters before * (in "${short}")`, offset: 0 };
  }
  if (worstCaseCost(ast) <= SERVER_SEARCH_MAX_COSTLY_CLAUSES) return null;
  return tooCostly;
}

const tooCostly = {
  message: `Server search allows at most ${SERVER_SEARCH_MAX_COSTLY_CLAUSES} label filters, issue keys or negated/alternative text terms`,
  offset: 0,
};

const costlyRefusal = (ast: QueryNode): SearchRefusal | null => {
  const over = serverSearchGuard(ast);
  return over === null ? null : { error: "too_costly", ...over };
};

/**
 * The host's own count of the resolved query (final review C-I1): exactly the subqueries the statement will run. The
 * Worker's `worstCaseCost` bounds it, so this refuses only if that bound were ever wrong; it costs no I/O.
 */
export const resolvedRefusal = (resolved: ResolvedQuery): SearchRefusal | null =>
  costlyClauses(resolved) > SERVER_SEARCH_MAX_COSTLY_CLAUSES ? { error: "too_costly", ...tooCostly } : null;

/** Search pages include archived issues (the "Include archived" path); deleted ones never (Task 3.8). */
const INCLUDE_ARCHIVED = true;

/** Most project ids a caller may name; a workspace has far fewer. */
const PROJECT_IDS_MAX = 1_000;

type Prepared = { resolved: ResolvedQuery; projectIds: string[]; keys: Map<string, string> };

/**
 * The query resolved against this host's tables and the projects to run it over: those asked for (`null`: all)
 * that the actor can see. Names resolve against the projects the actor can see, whatever was asked for, so a
 * private project's key reads as plain text, exactly as on a client that never held it.
 */
function prepare(sql: SqlStorage, actor: Actor, role: Role, ast: QueryNode, asked: readonly string[] | null): Prepared {
  const projects = sql.exec<{ id: string; key: string; visibility: "workspace" | "private" }>("SELECT id, key, visibility FROM projects ORDER BY id").toArray();
  const visible = visibleProjectIds(sql, actor.userId, role, projects);
  const keys = new Map(projects.filter((p) => visible.includes(p.id)).map((p) => [p.id, p.key]));
  const statesByName = new Map<string, string[]>();
  const states = sql
    .exec<{ id: string; name: string }>("SELECT id, name FROM workflow_states WHERE project_id IN (SELECT value FROM json_each(?))", JSON.stringify(visible))
    .toArray();
  for (const s of states) {
    const name = s.name.toLowerCase();
    statesByName.set(name, [...(statesByName.get(name) ?? []), s.id]);
  }
  const ctx: ResolveContext = {
    me: actor.userId,
    now: Date.now(),
    projectsByKey: new Map([...keys].map(([id, key]) => [key, id])),
    membersByName: memberNameIndex(sql.exec<{ user_id: string; name: string }>("SELECT user_id, name FROM members").toArray().map((m) => ({ id: m.user_id, name: m.name }))),
    statesByName,
    labelsByName: new Map(sql.exec<{ id: string; name: string }>("SELECT id, name FROM labels").toArray().map((l) => [labelNameKey(l.name), l.id])),
  };
  const wanted = asked === null ? null : new Set(asked);
  return { resolved: resolveQuery(ast, ctx), projectIds: wanted === null ? visible : visible.filter((id) => wanted.has(id)), keys };
}

/** `index_building` while the backfill runs, for a query with free text; null when it may run. */
function ftsRefusal(sql: SqlStorage, resolved: ResolvedQuery): SearchRefusal | null {
  if (!hasFreeText(resolved)) return null;
  try {
    assertFtsReady(sql);
    return null;
  } catch (e) {
    if (e instanceof IndexBuildingError) return { error: "index_building", progress: e.progress };
    throw e;
  }
}

/** The projects asked for: null, or a list of ids. Anything else is a bug in the caller (our own Worker code). */
function checkProjectIds(v: unknown): void {
  if (v === null || (Array.isArray(v) && v.length <= PROJECT_IDS_MAX && v.every((id) => typeof id === "string"))) return;
  throw new TypeError(`projectIds must be null or at most ${PROJECT_IDS_MAX} project ids`);
}

/** A cursor as cross-project.ts builds it; anything else (a caller's mistake) is `bad_cursor`. */
export function isHostCursor(v: unknown): v is HostCursor {
  if (typeof v !== "object" || v === null) return false;
  const c = v as Record<string, unknown>;
  if (c.kind === "keyset") return Number.isSafeInteger(c.updatedAt) && typeof c.id === "string" && c.id.length > 0 && c.id.length <= 64;
  if (c.kind === "offset") return Number.isSafeInteger(c.offset) && (c.offset as number) >= 0 && (c.offset as number) <= SEARCH_MAX_OFFSET;
  return false;
}

/**
 * One page of the search on this host: issues the actor can see in the projects asked for, deleted ones never,
 * archived ones included, exactly SEARCH_PAGE_SIZE at most (the caller cannot change it). Structured queries
 * newest first after a keyset; free text by rank (or newest first when it does not rank) at an offset.
 */
export function searchHost(sql: SqlStorage, actor: Actor, role: Role, ast: QueryNode, opts: HostSearchOptions): HostSearchPage | SearchRefusal {
  const cursor = opts.cursor;
  checkProjectIds(opts.projectIds);
  if (opts.archived !== undefined && opts.archived !== "only") throw new TypeError('archived must be "only" or absent');
  const tooCostly = costlyRefusal(ast);
  if (tooCostly !== null) return tooCostly;
  if (cursor !== null && !isHostCursor(cursor)) return { error: "bad_cursor" };
  const { resolved, projectIds, keys } = prepare(sql, actor, role, ast, opts.projectIds);
  const recount = resolvedRefusal(resolved);
  if (recount !== null) return recount;
  const mode = searchPaging(resolved);
  if (cursor !== null && cursor.kind !== mode) return { error: "bad_cursor" };
  if (projectIds.length === 0) return { mode, issues: [], ranks: null, full: false };
  const refusal = ftsRefusal(sql, resolved);
  if (refusal !== null) return refusal;
  const archivedProjectIds =
    opts.archived === "only"
      ? sql.exec<{ id: string }>("SELECT id FROM projects WHERE archived_at IS NOT NULL").toArray().map((p) => p.id).filter((id) => projectIds.includes(id))
      : [];
  const { sql: query, params } = compileToSql(resolved, {
    projectIds,
    includeArchived: INCLUDE_ARCHIVED,
    ...(opts.archived === "only" ? { archivedOnly: { archivedProjectIds } } : {}),
    limit: SEARCH_PAGE_SIZE,
    withRank: true,
    ...(cursor?.kind === "keyset" ? { after: { updatedAt: cursor.updatedAt, id: cursor.id } } : {}),
    ...(cursor?.kind === "offset" ? { offset: cursor.offset } : {}),
  });
  const rows = sql.exec<ColumnRow>(query, ...params).toArray();
  const ranked = rows.length > 0 && "search_rank" in rows[0]!;
  return {
    mode,
    issues: rows.map((r) => {
      const issue = rowToEntity("issue", r);
      return { ...issue, key: formatIssueKey(keys.get(issue.projectId) ?? "", issue.number) };
    }),
    ranks: ranked ? rows.map((r) => r.search_rank as number) : null,
    full: rows.length === SEARCH_PAGE_SIZE,
  };
}

/**
 * The match set's counts per value of `field` on this host, over the same issues `searchHost` pages through:
 * `none` for an unassigned issue or one without labels, an issue with two labels under both, a priority as its
 * number. Most first, then by id.
 */
export function facetsHost(sql: SqlStorage, actor: Actor, role: Role, ast: QueryNode, opts: HostFacetOptions): { counts: FacetCount[] } | FacetRefusal {
  checkProjectIds(opts.projectIds);
  if (!FACET_FIELDS.includes(opts.field)) return { error: "bad_field" };
  const tooCostly = costlyRefusal(ast);
  if (tooCostly !== null) return tooCostly;
  const { resolved, projectIds } = prepare(sql, actor, role, ast, opts.projectIds);
  const recount = resolvedRefusal(resolved);
  if (recount !== null) return recount;
  if (projectIds.length === 0) return { counts: [] };
  const refusal = ftsRefusal(sql, resolved);
  if (refusal !== null) return refusal;
  const { sql: query, params } = compileFacetSql(resolved, opts.field, { projectIds, includeArchived: INCLUDE_ARCHIVED });
  const rows = sql.exec<{ value: string | number | null; count: number }>(query, ...params).toArray();
  return { counts: sortCounts(rows.map((r) => ({ id: r.value === null ? FACET_NONE : String(r.value), count: r.count }))) };
}

/** Most first, then by id: the one order of facet counts, on a host and merged. */
export function sortCounts(counts: FacetCount[]): FacetCount[] {
  return counts.sort((a, b) => b.count - a.count || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}
