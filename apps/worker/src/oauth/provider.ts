// The OAuth 2.1 authorization server MCP agents sign in through (Task 3.9): @cloudflare/workers-oauth-provider
// 1.x around the Hono app. The provider serves `/token`, `/register` and the `/.well-known/*` metadata itself,
// checks the bearer token of `/mcp`, and hands every other request to Hono (`/authorize` is our consent page,
// oauth/consent.tsx). Tokens are stored only as hashes in `OAUTH_KV`: access 1 hour, refresh 30 days.
//
// 1.x binds every token to one canonical resource (`resourceMetadata.resource`, required). A self-hosted
// deployment has no origin variable, and may answer on two hostnames (workers.dev and a custom domain), so a
// provider and its MCP handler are built per request origin, once per isolate, and kept in a small map: a single
// provider would pin the first hostname it saw and give intermittent 401s on the other.
import { OAuthProvider } from "@cloudflare/workers-oauth-provider";
import { app, isolateStart } from "../app";
import type { Env } from "../env";
import type { McpHandler } from "../mcp/server";
import { markRoute } from "../route-mark";
import { OAUTH_SCOPES } from "./grants";
import { registrationCallback } from "./registration";

/** Access tokens last an hour and refresh tokens 30 days (Global Constraints). */
export const ACCESS_TOKEN_TTL_S = 3600;
export const REFRESH_TOKEN_TTL_S = 30 * 24 * 3600;

/** Origins one isolate keeps a provider for; the oldest is dropped first. Only hostnames routed here arrive. */
export const ORIGINS_MAX = 8;

type Entry = { provider: OAuthProvider<Env>; mcpHandler: McpHandler };

/**
 * The `/mcp` handler for `origin`, loaded on its first request: the MCP SDK and `agents` build their protocol schemas
 * when their modules are evaluated, which measured about 60 ms of isolate startup (`wrangler check startup`, Task
 * 3.10), against 10 ms allowed. With a dynamic `import()` esbuild evaluates them only when an agent calls; the script
 * is still one bundle, so parsing its extra size remains (about +30 ms in the same profile).
 */
function lazyMcpHandler(origin: string): McpHandler {
  let loaded: Promise<McpHandler> | undefined;
  return {
    fetch: async (request, env, ctx) => {
      loaded ??= import("../mcp/server").then(
        (m) => m.createFiligreeMcpHandler(origin),
        (e: unknown) => {
          loaded = undefined; // a failed load is tried again on the next request
          throw e;
        },
      );
      return (await loaded).fetch(request, env, ctx);
    },
  };
}

function build(origin: string): Entry {
  const mcpHandler = lazyMcpHandler(origin);
  const provider = new OAuthProvider<Env>({
    apiHandlers: { "/mcp": mcpHandler },
    defaultHandler: { fetch: (request, env, ctx) => app.fetch(request, env, ctx) },
    authorizeEndpoint: "/authorize",
    tokenEndpoint: "/token",
    clientRegistrationEndpoint: "/register",
    scopesSupported: [...OAUTH_SCOPES],
    accessTokenTTL: ACCESS_TOKEN_TTL_S,
    // No refreshTokenIdleTTL: it rewrites the grant on every refresh, one more KV write each.
    refreshTokenTTL: REFRESH_TOKEN_TTL_S,
    resourceMetadata: { resource: `${origin}/mcp` },
    clientRegistrationCallback: registrationCallback,
  });
  return { provider, mcpHandler };
}

/** null: this origin cannot host the provider (1.x refuses a plain-http resource off loopback). */
const byOrigin = new Map<string, Entry | null>();

/** The provider for `origin`, built on first use; null when the library refuses that origin. */
export function providerFor(origin: string): Entry | null {
  const known = byOrigin.get(origin);
  if (known !== undefined) return known;
  let entry: Entry | null;
  try {
    entry = build(origin);
  } catch (e) {
    console.error(`filigree: no OAuth provider for ${origin}`, e);
    entry = null;
  }
  if (byOrigin.size >= ORIGINS_MAX) byOrigin.delete(byOrigin.keys().next().value!);
  byOrigin.set(origin, entry);
  return entry;
}

/**
 * The route mark for a request the provider answers itself, outside Hono (whose `app.use("*")` marks the rest):
 * `/token`, `/register`, its two `/.well-known/` documents and `/mcp`. Null for a request it hands to Hono.
 */
export function providerRoute(method: string, path: string): string | null {
  if (path === "/token" || path === "/register") return `${method} ${path}`;
  if (path === "/.well-known/oauth-authorization-server" || path.startsWith("/.well-known/oauth-protected-resource")) {
    return `${method} /.well-known/*`;
  }
  if (path === "/mcp" || path.startsWith("/mcp/")) return `${method} /mcp`;
  return null;
}

/**
 * The Worker's fetch: the request's origin's provider, or the Hono app alone when there is none. The provider is
 * given a copy of `env`, because it puts its helpers (`OAUTH_PROVIDER`, bound to its own origin) on the `env` it is
 * given and keeps any already there: on the isolate's shared `env`, the first origin's helpers would serve all.
 */
export function serve(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const entry = providerFor(url.origin);
  if (entry === null) return Promise.resolve(app.fetch(request, env, ctx));
  const route = providerRoute(request.method, url.pathname);
  if (route !== null) markRoute(env, route, isolateStart.next());
  return entry.provider.fetch(request, { ...env }, ctx);
}
