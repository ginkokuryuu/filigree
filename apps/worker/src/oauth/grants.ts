// Agent grants (Task 3.9): what an approved MCP agent carries, and the user's own list of connected agents
// with revoke (`GET /api/agents`, `DELETE /api/agents/:grantId`; Task 3.11 builds the settings page on them).
// Both are under /api/*, so `requireSameOrigin` covers the DELETE. Each listing is 1 KV list and each revoke
// 1 list + (tokens + 1) deletes, against the Free plan's 1,000 of each a day; listings are held per user (oauth/limits.ts).
import { Hono } from "hono";
import type { OAuthHelpers } from "@cloudflare/workers-oauth-provider";
import type { Env } from "../env";
import { requireSession, WORKSPACES_PER_USER_MAX, type SessionVariables } from "../auth/session";
import { limitText, takeOAuthCall } from "./limits";

/** The scopes an agent can hold, in the order they are shown and granted. */
export const OAUTH_SCOPES = ["read", "write", "delete"] as const;
export type Scope = (typeof OAUTH_SCOPES)[number];

/** What each scope allows, one line each, as the consent page shows them. */
export const SCOPE_MEANINGS: Record<Scope, { title: string; meaning: string }> = {
  read: { title: "Read", meaning: "See projects, issues, comments and labels." },
  write: { title: "Write", meaning: "Create and edit issues and comments." },
  delete: { title: "Delete", meaning: "Move issues to the trash (deletes are soft and can be restored)." },
};

/**
 * What every token of an approved agent carries (`ctx.props` at /mcp). `clientName` is the registration's
 * `client_name` after `agentClientName` (capped, no control or bidi characters): it becomes `Actor.via`.
 */
export type AgentProps = { userId: string; workspaceId: string; scopes: Scope[]; clientName: string };

/** Grant metadata (stored unencrypted on the grant, for the listing). */
export type AgentGrantMetadata = { workspaceId: string; clientName: string };

/**
 * The scopes a request is granted: those it asks for that Filigree has, in `OAUTH_SCOPES` order. A request that
 * names no scope at all (MCP clients often send no `scope`) gets all three, which the consent page shows; one that
 * names only scopes Filigree does not have gets `read` alone (Task 3.10, review M3: never widened past what it asked).
 */
export function grantedScopes(requested: readonly string[]): Scope[] {
  const named = requested.filter((s) => s !== "");
  if (named.length === 0) return [...OAUTH_SCOPES];
  const asked = OAUTH_SCOPES.filter((s) => named.includes(s));
  return asked.length > 0 ? asked : ["read"];
}

/**
 * Grants listed per page. Subrequests per `GET /api/agents` (the Free plan allows 50 a request, and it is not certain
 * whether KV binding calls count, so the bound holds either way): 1 KV list + `AGENTS_PAGE` grant reads (the library
 * reads one entry per grant) + `HOST_LOOKUPS_MAX` client reads + 1 D1 read = 1 + 20 + 20 + 1 = 42 at most.
 */
export const AGENTS_PAGE = 20;
/** A grant id as the library makes them: 16 characters of base64url. */
const GRANT_ID = /^[A-Za-z0-9_-]{16}$/;
/** KV cursors are opaque; this only bounds what is passed on. */
const CURSOR = /^[\x21-\x7e]{1,1024}$/;

/** The distinct hosts (with port) of a client's registered redirect URIs, at most 3, as the consent page names them. */
function callbackHosts(uris: readonly string[]): string[] {
  const out = new Set<string>();
  for (const u of uris) {
    try {
      out.add(new URL(u).host);
    } catch {
      // A registered URI that does not parse is not shown.
    }
  }
  return [...out].slice(0, 3);
}

/** Distinct clients looked up per listing (see `AGENTS_PAGE` for the arithmetic). */
export const HOST_LOOKUPS_MAX = 20;

/** The ids of the workspaces the user belongs to (one D1 read). */
async function memberships(db: D1Database, userId: string): Promise<Set<string>> {
  const { results } = await db
    .prepare("SELECT workspace_id FROM workspace_memberships WHERE user_id = ? LIMIT ?")
    .bind(userId, WORKSPACES_PER_USER_MAX)
    .all<{ workspace_id: string }>();
  return new Set(results.map((r) => r.workspace_id));
}

/** The callback hosts of each client, in order: looked up together, none for a failed lookup or one past `max`. */
export async function lookupHosts(
  helpers: Pick<OAuthHelpers, "lookupClient">,
  clientIds: readonly string[],
  max = HOST_LOOKUPS_MAX,
): Promise<string[][]> {
  return Promise.all(
    clientIds.map(async (id, i) => {
      if (i >= max) return [];
      try {
        return callbackHosts((await helpers.lookupClient(id))?.redirectUris ?? []);
      } catch {
        return [];
      }
    }),
  );
}

export const agentRoutes = new Hono<{ Bindings: Env; Variables: SessionVariables }>();

/**
 * The signed-in user's agent grants, `AGENTS_PAGE` at a time (`cursor` for the next page): each grant's id, client,
 * the client name and workspace it was approved with, the hosts its callbacks go to, its scopes and its times (seconds since the epoch). A grant
 * whose code was never exchanged is listed too, until its 10 minutes end.
 */
agentRoutes.get("/", requireSession, async (c) => {
  const helpers = c.env.OAUTH_PROVIDER;
  if (!helpers) return c.notFound();
  // Each listing is a KV list: held per user (final review A-I4), so one account cannot spend the day's lists, which
  // revoking and approving need too.
  const verdict = await takeOAuthCall(c.env, "agents", c.get("user").id);
  if (verdict === "limited") return c.json({ error: "rate_limited", message: `Connected agents can be listed at most ${limitText("agents")}. Try again later.` }, 429);
  if (verdict === "unavailable") return c.json({ error: "unavailable", message: "Connected agents are unavailable. Try again later." }, 503);
  const cursor = c.req.query("cursor");
  const page = await helpers.listUserGrants(c.get("user").id, {
    limit: AGENTS_PAGE,
    ...(cursor !== undefined && CURSOR.test(cursor) ? { cursor } : {}),
  });
  // The hosts each client's registered callbacks go to (one KV read per distinct client, so a lookalike name shows), and
  // the workspaces the user is still in (one D1 read; roles live in each workspace's object, not in D1). The lookups run
  // together; one that fails, or comes past `HOST_LOOKUPS_MAX` (the Free plan allows 50 subrequests a request, the
  // list takes 1), gives no host.
  const clientIds = [...new Set(page.items.map((g) => g.clientId))];
  const [hostLists, memberOf] = await Promise.all([
    lookupHosts(helpers, clientIds),
    memberships(c.env.DB, c.get("user").id),
  ]);
  const hosts = new Map(clientIds.map((id, i) => [id, hostLists[i]!]));
  const agents = page.items
    .map((g) => {
      const meta = (g.metadata ?? {}) as Partial<AgentGrantMetadata>;
      return {
        id: g.id,
        clientId: g.clientId,
        clientName: meta.clientName ?? null,
        redirectHosts: hosts.get(g.clientId) ?? [],
        // Whether the user is still in the grant's workspace (the MCP tools re-check their role on every call).
        member: g.metadata && (g.metadata as Partial<AgentGrantMetadata>).workspaceId !== undefined ? memberOf.has((g.metadata as AgentGrantMetadata).workspaceId) : false,
        workspaceId: meta.workspaceId ?? null,
        scopes: g.scope,
        createdAt: g.createdAt,
        expiresAt: g.expiresAt ?? null,
      };
    })
    .sort((a, b) => b.createdAt - a.createdAt || a.id.localeCompare(b.id));
  c.header("cache-control", "private, no-store");
  return c.json({ agents, cursor: page.cursor ?? null });
});

/**
 * Revokes one of the user's grants and every token issued under it. 404 when the user has no such grant: it is
 * looked up first (a KV read), so a request for an unknown id spends none of the day's KV lists and deletes.
 * KV is eventually consistent, so a revoked token may still be accepted at another location for a short while.
 */
agentRoutes.delete("/:grantId", requireSession, async (c) => {
  const helpers = c.env.OAUTH_PROVIDER;
  if (!helpers) return c.notFound();
  const grantId = c.req.param("grantId");
  const userId = c.get("user").id;
  // The grant's key in the library's storage schema (storage-schema.md: `grant:{userId}:{grantId}`).
  if (!GRANT_ID.test(grantId) || (await c.env.OAUTH_KV.get(`grant:${userId}:${grantId}`)) === null) {
    return c.json({ error: "not_found" }, 404);
  }
  await helpers.revokeGrant(grantId, userId);
  return c.json({ ok: true });
});
