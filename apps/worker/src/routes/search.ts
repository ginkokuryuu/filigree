// Server search (Task 3.6): the web app's "Include archived" path (lists, boards and the search bar otherwise
// filter the local store). MCP `search_issues` (Task 3.10) calls `searchAcrossProjects` directly.
//   GET /api/w/:workspaceId/search?q=&cursor=&archived= → { issues, nextCursor, capped }: 50 per page, archived
//     issues included, deleted never, only projects the user can see. `archived=only` (Task 3.7): archived issues and
//     archived projects' issues only, the web app's "Include archived" band; any other value is 400 `bad_archived`.
//     The cursor fits the query and this parameter: send the same `archived` with every page.
//   GET /api/w/:workspaceId/facets?q=&field= → { counts: [{ id, count }] }: field state, assignee, priority or label.
// The Worker parses `q` (a parse error is 400 `{ error: { message, offset } }`) and sends the AST: visibility and
// name resolution live in the object. A malformed or foreign cursor is 400 `bad_cursor`; free text while the
// FTS5 index is being built is 503 `{ error: "index_building", progress }`.
//
// The contract callers (Task 3.7, MCP) rely on:
// - `q` is at most QUERY_MAX_LENGTH characters and QUERY_MAX_TERMS terms; more is a 400 parse error with its offset.
// - Server search also takes at most SERVER_SEARCH_MAX_TERMS terms and SERVER_SEARCH_MAX_COSTLY_CLAUSES costly
//   clauses (per-row subqueries: `label:` value lists, `label: empty`, issue keys, free text under `not`/`or`);
//   more is 400 `{ error: { message: "Server search allows at most …", offset: 0 } }`. The AST carries no source
//   offsets, so the offset is 0. Checked here, before any object request, and again by the object.
// - A page is exactly 50 with no lookahead, so the last page may be empty: a full page always has a `nextCursor`.
//   An empty `cursor=` is the first page.
// - Free text pages by offset up to 500 results; `capped` is true when paging stops there, including at exactly 500.
// - Facet ids: a state, member or label id, or `none` (no assignee, no labels). A priority bucket's id is its number
//   as text, "0" to "4", where "0" is "No priority", so priority has no `none` bucket.
// - Facets count archived issues, like search (this is the "Include archived" path); never deleted ones.
//
// No Origin check, as for the snapshot and the notifications: same-origin GETs that only read.
import { parseQuery, type FacetField, type QueryNode } from "@filigree/query";
import type { Actor } from "@filigree/sync";
import { Hono, type Context } from "hono";
import { requireSession, type SessionVariables } from "../auth/session";
import type { Env } from "../env";
import { facetsAcrossProjects, searchAcrossProjects, type SearchFailure } from "../workspace/cross-project";
import { FACET_FIELDS, serverSearchGuard } from "../workspace/search";
import { requireExpectedUser, requireProtocol, requireWorkspaceMembership } from "./sync";

type SearchRoute = { Bindings: Env; Variables: SessionVariables };

export const searchRoutes = new Hono<SearchRoute>();

const STATUS = { forbidden: 403, bad_cursor: 400, bad_field: 400, index_building: 503 } as const;

function failure(c: Context<SearchRoute>, f: SearchFailure): Response {
  // The object's costly-clause guard answers as a parse error does.
  if (f.error === "too_costly") return c.json({ error: { message: f.message, offset: f.offset } }, 400);
  return c.json(f, STATUS[f.error]);
}

/** `q` parsed, or the 400 to answer: a parse error, or a query over the server's costly-clause guard. */
function parsedQuery(c: Context<SearchRoute>): { ok: true; ast: QueryNode } | { ok: false; res: Response } {
  const parsed = parseQuery(c.req.query("q") ?? "");
  if (!parsed.ok) return { ok: false, res: c.json({ error: parsed.error }, 400) };
  const over = serverSearchGuard(parsed.ast);
  if (over !== null) return { ok: false, res: c.json({ error: over }, 400) };
  return parsed;
}

const actorOf = (c: Context<SearchRoute>): Actor => ({ userId: c.get("user").id, via: null });

searchRoutes.get("/:workspaceId/search", requireProtocol, requireSession, requireExpectedUser, requireWorkspaceMembership, async (c) => {
  const archived = c.req.query("archived");
  if (archived !== undefined && archived !== "only") return c.json({ error: "bad_archived" }, 400);
  const parsed = parsedQuery(c);
  if (!parsed.ok) return parsed.res;
  const page = await searchAcrossProjects(c.env, c.req.param("workspaceId"), actorOf(c), parsed.ast, {
    projectIds: null,
    cursor: c.req.query("cursor") || null, // an empty `cursor=` is the first page
    ...(archived === "only" ? { archived } : {}),
  });
  return "error" in page ? failure(c, page) : c.json(page);
});

searchRoutes.get("/:workspaceId/facets", requireProtocol, requireSession, requireExpectedUser, requireWorkspaceMembership, async (c) => {
  const field = c.req.query("field") ?? "";
  if (!(FACET_FIELDS as readonly string[]).includes(field)) return c.json({ error: "bad_field" }, 400);
  const parsed = parsedQuery(c);
  if (!parsed.ok) return parsed.res;
  const facets = await facetsAcrossProjects(c.env, c.req.param("workspaceId"), actorOf(c), parsed.ast, {
    projectIds: null,
    field: field as FacetField,
  });
  return "error" in facets ? failure(c, facets) : c.json(facets);
});
