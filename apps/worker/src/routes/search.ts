// Server search (Task 3.6): the web app's "Include archived" path (lists, boards and the search bar otherwise
// filter the local store). MCP `search_issues` (Task 3.10) calls `searchAcrossProjects` directly.
//   GET /api/w/:workspaceId/search?q=&cursor= → { issues, nextCursor, capped }: 50 per page, archived issues
//     included, deleted never, only projects the user can see.
//   GET /api/w/:workspaceId/facets?q=&field= → { counts: [{ id, count }] }: field state, assignee, priority or label.
// The Worker parses `q` (a parse error is 400 `{ error: { message, offset } }`) and sends the AST: visibility and
// name resolution live in the object. A malformed or foreign cursor is 400 `bad_cursor`; free text while the
// FTS5 index is being built is 503 `{ error: "index_building", progress }`.
//
// No Origin check, as for the snapshot and the notifications: same-origin GETs that only read.
import { parseQuery, type FacetField } from "@filigree/query";
import type { Actor } from "@filigree/sync";
import { Hono, type Context } from "hono";
import { requireSession, type SessionVariables } from "../auth/session";
import type { Env } from "../env";
import { facetsAcrossProjects, searchAcrossProjects, type SearchFailure } from "../workspace/cross-project";
import { FACET_FIELDS } from "../workspace/search";
import { requireExpectedUser, requireProtocol, requireWorkspaceMembership } from "./sync";

type SearchRoute = { Bindings: Env; Variables: SessionVariables };

export const searchRoutes = new Hono<SearchRoute>();

const STATUS = { forbidden: 403, bad_cursor: 400, bad_field: 400, index_building: 503 } as const;

function failure(c: Context<SearchRoute>, f: SearchFailure): Response {
  return c.json(f, STATUS[f.error]);
}

const actorOf = (c: Context<SearchRoute>): Actor => ({ userId: c.get("user").id, via: null });

searchRoutes.get("/:workspaceId/search", requireProtocol, requireSession, requireExpectedUser, requireWorkspaceMembership, async (c) => {
  const parsed = parseQuery(c.req.query("q") ?? "");
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);
  const page = await searchAcrossProjects(c.env, c.req.param("workspaceId"), actorOf(c), parsed.ast, {
    projectIds: null,
    cursor: c.req.query("cursor") ?? null,
  });
  return "error" in page ? failure(c, page) : c.json(page);
});

searchRoutes.get("/:workspaceId/facets", requireProtocol, requireSession, requireExpectedUser, requireWorkspaceMembership, async (c) => {
  const field = c.req.query("field") ?? "";
  if (!(FACET_FIELDS as readonly string[]).includes(field)) return c.json({ error: "bad_field" }, 400);
  const parsed = parseQuery(c.req.query("q") ?? "");
  if (!parsed.ok) return c.json({ error: parsed.error }, 400);
  const facets = await facetsAcrossProjects(c.env, c.req.param("workspaceId"), actorOf(c), parsed.ast, {
    projectIds: null,
    field: field as FacetField,
  });
  return "error" in facets ? failure(c, facets) : c.json(facets);
});
