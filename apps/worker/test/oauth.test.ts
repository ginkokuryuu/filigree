// Task 3.9: the OAuth server MCP agents sign in through. The default export wraps the Hono app in
// @cloudflare/workers-oauth-provider 1.x (one provider per request origin, oauth/provider.ts); /authorize is our
// consent page (oauth/consent.tsx), /api/agents lists and revokes grants (oauth/grants.ts), and /mcp (Task 3.10, mcp/server.ts)
// serves the tools with the token's props. KV is on the Free plan (1,000 writes,
// deletes and lists a day each), so the KV operations of each flow are counted against the brief's figures.
import { createExecutionContext, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { PROTOCOL_HEADER, PROTOCOL_VERSION } from "@filigree/sync";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import type { Env } from "../src/env";
import { AGENTS_PAGE, grantedScopes, HOST_LOOKUPS_MAX, lookupHosts } from "../src/oauth/grants";
import { providerFor, providerRoute } from "../src/oauth/provider";
import { dcrPerDay, REGISTRATIONS_PER_IP_HOUR } from "../src/oauth/registration";
import { OAUTH_CALL_LIMITS, takeOAuthCall } from "../src/quota/object";
import { quotaStub } from "../src/quota/stub";
import { ROUTE_MARK_PREFIX, type RouteMark } from "../src/route-mark";
import { sha256 } from "../src/auth/session";
import { countingD1, createWorkspace, signIn } from "./helpers";
import { mcpRequest, readAnswer, toolAnswer } from "./mcp-client";
import { cookieHeader, installProviderMock, setPendingProfile, startSignIn } from "./oauth-mock";

const BASE = "https://filigree.test";
const REDIRECT = "http://127.0.0.1:33418/callback";
const uid = (prefix: string) => `${prefix}-${crypto.randomUUID().slice(0, 8)}`;

// ---- helpers -------------------------------------------------------------------------------------------------

type KvCounts = { get: number; put: number; list: number; delete: number };

/** A KV binding that counts each operation, for the Free plan's daily limits. */
function countingKv(target: KVNamespace): { kv: KVNamespace; counts: KvCounts; reset: () => void } {
  const counts: KvCounts = { get: 0, put: 0, list: 0, delete: 0 };
  const t = target as unknown as Record<string, (...args: unknown[]) => unknown>;
  const kv = {
    get: (...a: unknown[]) => (counts.get++, t.get!.apply(target, a)),
    getWithMetadata: (...a: unknown[]) => (counts.get++, t.getWithMetadata!.apply(target, a)),
    put: (...a: unknown[]) => (counts.put++, t.put!.apply(target, a)),
    list: (...a: unknown[]) => (counts.list++, t.list!.apply(target, a)),
    delete: (...a: unknown[]) => (counts.delete++, t.delete!.apply(target, a)),
  } as unknown as KVNamespace;
  const reset = () => Object.assign(counts, { get: 0, put: 0, list: 0, delete: 0 });
  return { kv, counts, reset };
}

const kv = countingKv(env.OAUTH_KV);

/** The deployed entry point (the OAuth provider around the Hono app), with the counting KV and any overrides. */
async function call(req: Request, overrides: Record<string, unknown> = {}): Promise<Response> {
  const ctx = createExecutionContext();
  const testEnv = { ...env, OAUTH_KV: kv.kv, ...overrides } as unknown as Env;
  const res = await worker.fetch(new Request(req, { redirect: "manual" }) as Parameters<typeof worker.fetch>[0], testEnv, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

let ipCount = 0;
/** A fresh client IP, so the per-IP registration limit never trips by accident. */
const freshIp = () => `2001:db8::${(++ipCount).toString(16)}`;

type Registered = { client_id: string; client_name?: string };

function registerRequest(body: Record<string, unknown>, origin = BASE, ip = freshIp()): Request {
  return new Request(`${origin}/register`, {
    method: "POST",
    headers: { "content-type": "application/json", "cf-connecting-ip": ip },
    body: JSON.stringify({
      redirect_uris: [REDIRECT],
      client_name: "Claude Code",
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      ...body,
    }),
  });
}

async function register(body: Record<string, unknown> = {}, origin = BASE): Promise<string> {
  const res = await call(registerRequest(body, origin));
  expect(res.status).toBe(201);
  return ((await res.json()) as Registered).client_id;
}

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/=+$/, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");

async function pkce(): Promise<{ verifier: string; challenge: string }> {
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  return { verifier, challenge };
}

type AuthorizeOptions = { origin?: string; redirect?: string; scope?: string | null; challenge?: string | null; method?: string | null };

function authorizeUrl(clientId: string, o: AuthorizeOptions = {}): string {
  const origin = o.origin ?? BASE;
  const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: o.redirect ?? REDIRECT, state: "st-1" });
  if (o.scope !== null) q.set("scope", o.scope ?? "read write");
  if (o.challenge !== null && o.challenge !== undefined) q.set("code_challenge", o.challenge);
  if (o.method !== null) q.set("code_challenge_method", o.method ?? "S256");
  q.set("resource", `${origin}/mcp`);
  return `${origin}/authorize?${q}`;
}

function decide(url: string, cookie: string, form: Record<string, string>, origin: string | null = new URL(url).origin): Promise<Response> {
  const headers: Record<string, string> = { cookie, "content-type": "application/x-www-form-urlencoded" };
  if (origin !== null) headers.origin = origin;
  return call(new Request(url, { method: "POST", headers, body: new URLSearchParams(form).toString() }));
}

function token(form: Record<string, string>, origin = BASE): Promise<Response> {
  return call(
    new Request(`${origin}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(form).toString(),
    }),
  );
}

type Tokens = { access_token: string; refresh_token: string; scope: string; resource: string };

/** An agent connected end to end: registration, consent, approval and code exchange. */
async function connect(opts: { origin?: string; userId?: string; scope?: string } = {}) {
  const origin = opts.origin ?? BASE;
  const userId = opts.userId ?? uid("agent-user");
  const { cookie } = await signIn(userId);
  const { workspaceId } = await createWorkspace(userId);
  const clientId = await register({}, origin);
  const { verifier, challenge } = await pkce();
  const url = authorizeUrl(clientId, { origin, challenge, ...(opts.scope === undefined ? {} : { scope: opts.scope }) });
  expect((await call(new Request(url, { headers: { cookie } }))).status).toBe(200);
  const approved = await decide(url, cookie, { workspace: workspaceId, decision: "approve" });
  expect(approved.status).toBe(302);
  const location = new URL(approved.headers.get("location")!);
  expect(`${location.origin}${location.pathname}`).toBe(REDIRECT);
  expect(location.searchParams.get("state")).toBe("st-1");
  const code = location.searchParams.get("code")!;
  const exchanged = await token(
    { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier, resource: `${origin}/mcp` },
    origin,
  );
  expect(exchanged.status).toBe(200);
  const tokens = (await exchanged.json()) as Tokens;
  const grantId = tokens.access_token.split(":")[1]!;
  return { origin, userId, cookie, workspaceId, clientId, tokens, grantId };
}

/** One MCP request with a bearer token (`tools/list` by default; Task 3.10's server replaced 3.9's stub). */
const mcp = (accessToken: string, origin = BASE, method = "tools/list", params: Record<string, unknown> = {}) =>
  call(mcpRequest(origin, method, params, { authorization: `Bearer ${accessToken}` }));

/** A tool call with a bearer token: its answer. */
const mcpTool = async (accessToken: string, name: string, args: Record<string, unknown> = {}) =>
  toolAnswer(await readAnswer(await mcp(accessToken, BASE, "tools/call", { name, arguments: args })));

const today = () => new Date().toISOString().slice(0, 10);
const setRegistrations = (count: number, day = today()) =>
  runInDurableObject(quotaStub(env), (_i, state) => {
    state.storage.sql.exec("UPDATE registrations SET day = ?, count = ? WHERE id = 1", day, count);
  });

beforeAll(installProviderMock);
beforeEach(async () => {
  kv.reset();
  await setRegistrations(0);
});
afterEach(() => {
  vi.restoreAllMocks();
  installProviderMock();
});

// ---- tests ---------------------------------------------------------------------------------------------------

describe("the provider", () => {
  it("the worker starts with the 1.x provider", async () => {
    const health = await exports.default.fetch(`${BASE}/api/health`);
    expect(health.status).toBe(200);
    const meta = await call(new Request(`${BASE}/.well-known/oauth-authorization-server`));
    expect(meta.status).toBe(200);
    const body = (await meta.json()) as Record<string, unknown>;
    expect(body.authorization_endpoint).toBe(`${BASE}/authorize`);
    expect(body.token_endpoint).toBe(`${BASE}/token`);
    expect(body.registration_endpoint).toBe(`${BASE}/register`);
    expect(body.scopes_supported).toEqual(["read", "write", "delete"]);
    expect(body.code_challenge_methods_supported).toEqual(["S256"]);
  });

  it("global_fetch_strictly_public is on and CIMD stays off", async () => {
    // The flag (wrangler.jsonc) silences the provider's "CIMD is disabled" warning; CIMD itself also needs
    // `clientIdMetadataDocumentEnabled`, which Filigree never sets.
    expect((globalThis as { Cloudflare?: { compatibilityFlags?: Record<string, boolean> } }).Cloudflare?.compatibilityFlags?.global_fetch_strictly_public).toBe(true);
    const meta = (await (await call(new Request(`${BASE}/.well-known/oauth-authorization-server`))).json()) as Record<string, unknown>;
    expect(meta.client_id_metadata_document_supported).toBe(false);
    // A URL client id is not fetched as a metadata document; it is an unknown client.
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const { cookie } = await signIn(`cimd-${crypto.randomUUID().slice(0, 8)}`);
    const { challenge } = await pkce();
    const res = await call(new Request(authorizeUrl("https://agent.example/client.json", { challenge }), { headers: { cookie } }));
    expect(res.status).toBeGreaterThanOrEqual(400);
    expect(fetchSpy.mock.calls.some(([input]) => String(input instanceof Request ? input.url : input).includes("agent.example"))).toBe(false);
    fetchSpy.mockRestore();
  });

  it("requests on two hostnames each get their own resource metadata", async () => {
    for (const origin of ["https://a.filigree.test", "https://b.filigree.test", "https://a.filigree.test"]) {
      const res = await call(new Request(`${origin}/.well-known/oauth-protected-resource/mcp`));
      expect(res.status).toBe(200);
      expect(((await res.json()) as { resource: string }).resource).toBe(`${origin}/mcp`);
    }
    // A full sign-in on each host works there, and a token of one host is not accepted on the other: the
    // helpers the provider puts on `env` are its own per request, never another origin's.
    const a = await connect({ origin: "https://a.filigree.test" });
    const b = await connect({ origin: "https://b.filigree.test" });
    expect(b.tokens.resource).toBe("https://b.filigree.test/mcp");
    expect((await mcp(a.tokens.access_token, a.origin)).status).toBe(200);
    expect((await mcp(b.tokens.access_token, b.origin)).status).toBe(200);
    expect((await mcp(a.tokens.access_token, b.origin)).status).toBe(401);
  });

  it("marks the routes the provider serves outside Hono", async () => {
    const spy = vi.spyOn(console, "log").mockImplementation(() => {});
    await call(new Request(`${BASE}/.well-known/oauth-authorization-server`));
    await call(registerRequest({}));
    await token({ grant_type: "refresh_token", refresh_token: "nope" });
    await mcp("nope");
    await call(new Request(`${BASE}/api/health`));
    const marks = spy.mock.calls
      .map((args) => args[0])
      .filter((m): m is string => typeof m === "string" && m.startsWith(ROUTE_MARK_PREFIX))
      .map((m) => (JSON.parse(m.slice(ROUTE_MARK_PREFIX.length)) as RouteMark).route)
      .filter((route) => !route.startsWith("quota "));
    expect(marks).toEqual(["GET /.well-known/*", "POST /register", "POST /token", "POST /mcp", "GET /api/health"]);
  });

  it("hands the workspace API to Hono without going through the provider (Task 2.11)", async () => {
    const entry = providerFor(new URL(BASE).origin)!;
    const fetch = vi.spyOn(entry.provider, "fetch");
    try {
      const { workspaceId } = await createWorkspace(uid("bypass"));
      const { cookie } = await signIn(uid("stranger"));
      // A stale client, and a session that is not a member: Hono's own answers, so the request reached it.
      expect((await call(new Request(`${BASE}/api/w/${workspaceId}/snapshot`, { headers: { cookie } }))).status).toBe(426);
      const current = { cookie, [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) };
      expect((await call(new Request(`${BASE}/api/w/${workspaceId}/snapshot`, { headers: current }))).status).toBe(403);
      expect(fetch).not.toHaveBeenCalled();
      // Everything else still goes through it.
      expect((await call(new Request(`${BASE}/api/health`))).status).toBe(200);
      expect((await call(new Request(`${BASE}/api/agents`))).status).toBe(401);
      expect(fetch).toHaveBeenCalledTimes(2);
    } finally {
      fetch.mockRestore();
    }
  });

  it("labels only /mcp itself POST /mcp; a path under it gets its own label (the CPU gate exempts exactly POST /mcp)", () => {
    expect(providerRoute("POST", "/mcp")).toBe("POST /mcp");
    expect(providerRoute("POST", "/mcp/x")).toBe("POST /mcp/*");
    expect(providerRoute("GET", "/mcp/")).toBe("GET /mcp/*");
    expect(providerRoute("POST", "/mcpx")).toBeNull();
  });
});

describe("/authorize", () => {
  it("authorize without PKCE → 400", async () => {
    const { cookie } = await signIn(uid("pkce"));
    const clientId = await register();
    const { challenge } = await pkce();
    for (const url of [
      authorizeUrl(clientId, { challenge: null, method: null }),
      authorizeUrl(clientId, { challenge, method: "plain" }),
      authorizeUrl(clientId, { challenge, method: null }),
    ]) {
      // Refused whether signed in or not: never carried through sign-in.
      for (const headers of [{ cookie }, {}]) {
        const res = await call(new Request(url, { headers }));
        expect(res.status).toBe(400);
        expect(res.headers.get("content-type")).toContain("text/html");
        expect(res.headers.getSetCookie()).toEqual([]);
      }
    }
    // A confidential client, which the library would let through without PKCE, is refused too.
    const res = await call(registerRequest({ token_endpoint_auth_method: "client_secret_post" }));
    const confidential = ((await res.json()) as Registered).client_id;
    expect((await call(new Request(authorizeUrl(confidential, { challenge: null, method: null }), { headers: { cookie } }))).status).toBe(400);
    expect(kv.counts.put).toBe(2); // the two registrations
  });

  it("an unknown client or redirect URI is refused on our page, never redirected", async () => {
    const { cookie } = await signIn(uid("unknown"));
    const { challenge } = await pkce();
    const clientId = await register();
    for (const url of [authorizeUrl("nope", { challenge }), authorizeUrl(clientId, { challenge, redirect: "https://evil.example/cb" })]) {
      const res = await call(new Request(url, { headers: { cookie } }));
      expect(res.status).toBe(400);
      expect(res.headers.get("location")).toBeNull();
    }
  });

  it("consent page cannot be framed", async () => {
    const { cookie } = await signIn(uid("frame"));
    const clientId = await register();
    const { challenge } = await pkce();
    const res = await call(new Request(authorizeUrl(clientId, { challenge }), { headers: { cookie } }));
    expect(res.status).toBe(200);
    expect(res.headers.get("x-frame-options")).toBe("DENY");
    const csp = res.headers.get("content-security-policy")!;
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).toContain("default-src 'none'");
    // The form may post only here, and the approval may redirect only to the client's registered callback.
    expect(csp).toContain("form-action 'self' http://127.0.0.1:33418");
    expect(res.headers.get("cache-control")).toBe("no-store");
    // Not `no-referrer`: that sends the form's POST with `Origin: null`, which requireSameOrigin refuses.
    expect(res.headers.get("referrer-policy")).toBe("same-origin");
  });

  it("POST /authorize with foreign Origin → 403", async () => {
    const userId = uid("csrf");
    const { cookie } = await signIn(userId);
    const { workspaceId } = await createWorkspace(userId);
    const clientId = await register();
    const { challenge } = await pkce();
    const url = authorizeUrl(clientId, { challenge });
    kv.reset();
    for (const origin of ["https://evil.example", null]) {
      const res = await decide(url, cookie, { workspace: workspaceId, decision: "approve" }, origin);
      expect(res.status).toBe(403);
    }
    expect(kv.counts).toMatchObject({ put: 0, list: 0 });
  });

  it("a workspace the user is not in cannot be granted", async () => {
    const userId = uid("ws");
    const { cookie } = await signIn(userId);
    const other = await createWorkspace(uid("someone-else"));
    const clientId = await register();
    const { challenge } = await pkce();
    kv.reset();
    const res = await decide(authorizeUrl(clientId, { challenge }), cookie, { workspace: other.workspaceId, decision: "approve" });
    expect(res.status).toBe(403);
    expect(kv.counts.put).toBe(0);
  });

  it("Cancel sends the agent access_denied", async () => {
    const userId = uid("cancel");
    const { cookie } = await signIn(userId);
    const { workspaceId } = await createWorkspace(userId);
    const clientId = await register();
    const { challenge } = await pkce();
    kv.reset();
    const res = await decide(authorizeUrl(clientId, { challenge }), cookie, { workspace: workspaceId, decision: "cancel" });
    expect(res.status).toBe(302);
    const location = new URL(res.headers.get("location")!);
    expect(`${location.origin}${location.pathname}`).toBe(REDIRECT);
    expect(location.searchParams.get("error")).toBe("access_denied");
    expect(location.searchParams.get("state")).toBe("st-1");
    expect(kv.counts.put).toBe(0);
  });

  it("the consent page shows the redirect host and a capped client name", async () => {
    const userId = uid("name");
    const { cookie } = await signIn(userId);
    await createWorkspace(userId);
    const name = `Claude Code${String.fromCharCode(0x202e)}<script>alert(1)</script>${"x".repeat(80)}`;
    const clientId = await register({ client_name: name, redirect_uris: ["https://evil.example/cb"] });
    const { challenge } = await pkce();
    const res = await call(new Request(authorizeUrl(clientId, { challenge, redirect: "https://evil.example/cb" }), { headers: { cookie } }));
    expect(res.status).toBe(200);
    const html = await res.text();
    const shown = "Claude Code&lt;script&gt;alert(1)&lt;/script&gt;" + "x".repeat(50 - "Claude Code<script>alert(1)</script>".length);
    expect(html).toContain(shown);
    expect(html).not.toContain("x".repeat(50));
    expect(html).not.toContain(String.fromCharCode(0x202e));
    expect(html).not.toContain("<script");
    expect(html).toMatch(/<code[^>]*>evil\.example<\/code>/);
    // The scopes, each with its meaning, and a workspace picker.
    expect(html).toContain("Read");
    expect(html).toContain("Write");
    // A viewer's agent may be shown write and delete here: the page says the role decides (final review, 3.9 M1).
    expect(html).toContain("What it can do also depends on your role in the workspace you choose: a viewer&#39;s agent can only read.");
    expect(html).toContain('name="workspace"');
  });

  it("a valid token reaches /mcp with its AgentProps", async () => {
    const a = await connect();
    expect((await mcp(a.tokens.access_token)).status).toBe(200);
    // The props reached the tools: the user's workspace and its first project; the scopes are the grant's.
    const projects = await mcpTool(a.tokens.access_token, "list_projects");
    expect(projects.isError, projects.text).toBe(false);
    expect((projects.json as { items: { key: string }[] }).items.map((p) => p.key)).toEqual(["WEB"]);
    expect((await mcpTool(a.tokens.access_token, "create_label", { name: "From an agent" })).isError).toBe(false);
    expect((await mcpTool(a.tokens.access_token, "archive_label", { label: "From an agent" })).text).toMatch(/"delete" scope/);
    expect(a.tokens.scope).toBe("read write");
    // Without a token: a challenge pointing at the resource metadata.
    const anonymous = await call(new Request(`${BASE}/mcp`, { method: "POST" }));
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers.get("www-authenticate")).toContain(`${BASE}/.well-known/oauth-protected-resource/mcp`);
  });

  it("a request without scopes is granted read, write and delete, as the consent page says", async () => {
    const a = await connect({ scope: "" });
    expect(a.tokens.scope).toBe("read write delete");
    expect((await mcpTool(a.tokens.access_token, "create_label", { name: "Doomed" })).isError).toBe(false);
    expect((await mcpTool(a.tokens.access_token, "archive_label", { label: "Doomed" })).isError).toBe(false);
  });

  it("a request naming only scopes Filigree does not have is granted read alone (review M3)", async () => {
    const a = await connect({ scope: "profile email" });
    expect(a.tokens.scope).toBe("read");
    expect((await mcpTool(a.tokens.access_token, "create_label", { name: "Nope" })).text).toMatch(/"write" scope/);
    // A known scope among unknown ones is granted as asked.
    expect((await connect({ scope: "profile write" })).tokens.scope).toBe("write");
    expect(grantedScopes([])).toEqual(["read", "write", "delete"]);
    expect(grantedScopes(["", ""])).toEqual(["read", "write", "delete"]);
    expect(grantedScopes(["admin"])).toEqual(["read"]);
    expect(grantedScopes(["delete", "admin", "read"])).toEqual(["read", "delete"]);
  });

  describe("authorize without a session comes back to the consent page after sign-in", () => {
    it("through sign-in, rebuilt from the carried request", async () => {
      const clientId = await register({ client_name: "Carried agent" });
      const { challenge } = await pkce();
      const url = authorizeUrl(clientId, { challenge });

      const first = await call(new Request(url));
      expect(first.status).toBe(302);
      expect(first.headers.get("location")).toBe("/sign-in?next=authorize");
      const carry = first.headers.getSetCookie().find((c) => c.startsWith("__Host-filigree_authorize="))!;
      expect(carry).toMatch(/HttpOnly/i);
      expect(carry).toMatch(/Secure/i);
      expect(carry).toMatch(/SameSite=Lax/i);
      expect(carry).toMatch(/Path=\//);
      expect(carry).toMatch(/Max-Age=600/);
      let cookie = cookieHeader(first);

      // The sign-in page passes next=authorize to the provider start route, which carries it in the state cookie.
      setPendingProfile({ provider: "github", profile: { id: 93001, login: "carry", email: "carry@example.com", verified: true } });
      const started = await startSignIn((r) => call(r), "github", undefined, "authorize");
      cookie = `${cookie}; ${started.cookie}`;
      const back = await call(new Request(`${BASE}/api/auth/callback/github?code=test-code&state=${started.state}`, { headers: { cookie } }));
      expect(back.status).toBe(302);
      const location = back.headers.get("location")!;
      expect(location.startsWith("/authorize?")).toBe(true);
      const params = (u: URL) => Object.fromEntries([...u.searchParams].sort(([a], [b]) => a.localeCompare(b)));
      expect(params(new URL(location, BASE))).toEqual(params(new URL(url)));
      // The carry is single-use: cleared at the callback.
      expect(back.headers.getSetCookie().some((c) => c.startsWith("__Host-filigree_authorize=;") && /Max-Age=0/i.test(c))).toBe(true);
      cookie = cookieHeader(back, cookie);

      const consent = await call(new Request(new URL(location, BASE), { headers: { cookie } }));
      expect(consent.status).toBe(200);
      expect(await consent.text()).toContain("Carried agent");
    });

    it("the redirect is built from validated fields only, never from the cookie's text", async () => {
      const evil = encodeURIComponent("client_id=x&redirect_uri=https://evil.example&x=//evil.example/");
      for (const carried of [evil, "%2F%2Fevil.example", "garbage", ""]) {
        setPendingProfile({ provider: "github", profile: { id: 93002, login: "carry2", email: "carry2@example.com", verified: true } });
        const started = await startSignIn((r) => call(r), "github", undefined, "authorize");
        const cookie = `${started.cookie}; __Host-filigree_authorize=${carried}`;
        const back = await call(new Request(`${BASE}/api/auth/callback/github?code=test-code&state=${started.state}`, { headers: { cookie } }));
        expect(back.status).toBe(302);
        const location = back.headers.get("location")!;
        expect(location === "/?signed-in=1" || location.startsWith("/authorize?")).toBe(true);
        expect(new URL(location, BASE).origin).toBe(BASE);
        expect(location).not.toContain("evil.example");
      }
    });

    it("an invite taking priority at the callback clears the carry cookie too", async () => {
      const clientId = await register({ client_name: "Outranked agent" });
      const { challenge } = await pkce();
      const first = await call(new Request(authorizeUrl(clientId, { challenge })));
      // An open invite link in some workspace.
      const inviter = `inviter-${crypto.randomUUID().slice(0, 8)}`;
      const { workspaceId } = await createWorkspace(inviter);
      // 32 random bytes in base64url: the shape of an invite token.
      const token = btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32))))
        .replaceAll("+", "-")
        .replaceAll("/", "_")
        .replace(/=+$/, "");
      await env.DB.prepare(
        "INSERT INTO invites (id, workspace_id, token_hash, role, created_by, created_at, expires_at, used_count, max_uses, signups, revoked_at) VALUES (?, ?, ?, 'member', ?, ?, ?, 0, NULL, 0, NULL)",
      )
        .bind(crypto.randomUUID(), workspaceId, await sha256(token), inviter, Date.now(), Date.now() + 86_400_000)
        .run();
      setPendingProfile({ provider: "github", profile: { id: 93004, login: "carry4", email: "carry4@example.com", verified: true } });
      const started = await startSignIn((r) => call(r), "github", token, "authorize");
      const cookie = `${started.cookie}; ${cookieHeader(first)}`;
      const back = await call(new Request(`${BASE}/api/auth/callback/github?code=test-code&state=${started.state}`, { headers: { cookie } }));
      expect(back.headers.get("location")).toBe(`/invite/${token}?signed-in=1`);
      // The carried request is dropped, not left to send a later sign-in to the consent page.
      expect(back.headers.getSetCookie().some((c) => c.startsWith("__Host-filigree_authorize=;") && /Max-Age=0/i.test(c))).toBe(true);
    });

    it("carrying next=authorize adds no D1 round trip to the callback", async () => {
      const d1 = countingD1(env.DB);
      const clientId = await register();
      const { challenge } = await pkce();
      const first = await call(new Request(authorizeUrl(clientId, { challenge })));
      setPendingProfile({ provider: "github", profile: { id: 93003, login: "carry3", email: "carry3@example.com", verified: true } });
      const started = await startSignIn((r) => call(r, { DB: d1.db }), "github", undefined, "authorize");
      d1.reset();
      const cookie = `${started.cookie}; ${cookieHeader(first)}`;
      const back = await call(new Request(`${BASE}/api/auth/callback/github?code=test-code&state=${started.state}`, { headers: { cookie } }), {
        DB: d1.db,
      });
      expect(back.headers.get("location")!.startsWith("/authorize?")).toBe(true);
      expect(d1.shape()).toEqual(["read", "write:batch"]);
    });
  });
});

describe("registration", () => {
  it("the 51st registration in a day is refused without a KV write", async () => {
    await setRegistrations(49);
    kv.reset();
    expect((await call(registerRequest({}))).status).toBe(201);
    expect(kv.counts.put).toBe(1);
    kv.reset();
    const refused = await call(registerRequest({}));
    expect(refused.status).toBe(403);
    expect(((await refused.json()) as { error: string }).error).toBe("access_denied");
    expect(kv.counts).toEqual({ get: 0, put: 0, list: 0, delete: 0 });
    // A new UTC day starts a new count.
    await setRegistrations(50, "2026-01-01");
    expect((await call(registerRequest({}))).status).toBe(201);
  });

  it(`at most ${REGISTRATIONS_PER_IP_HOUR} registrations an hour from one IP`, async () => {
    const ip = freshIp();
    for (let i = 0; i < REGISTRATIONS_PER_IP_HOUR; i++) expect((await call(registerRequest({}, BASE, ip))).status).toBe(201);
    kv.reset();
    const refused = await call(registerRequest({}, BASE, ip));
    expect(refused.status).toBe(403);
    expect(kv.counts.put).toBe(0);
    expect((await call(registerRequest({}, BASE, freshIp()))).status).toBe(201);
  });

  it("DCR_PER_DAY lowers the daily cap and is clamped at 200", async () => {
    expect(dcrPerDay({})).toBe(50);
    expect(dcrPerDay({ DCR_PER_DAY: "10" })).toBe(10);
    expect(dcrPerDay({ DCR_PER_DAY: "0" })).toBe(0);
    expect(dcrPerDay({ DCR_PER_DAY: "500" })).toBe(200);
    expect(dcrPerDay({ DCR_PER_DAY: "lots" })).toBe(50);
    expect(dcrPerDay({ DCR_PER_DAY: "-3" })).toBe(50);
  });
});

describe("/api/agents", () => {
  it("revoked grant's token gets 401 on /mcp", async () => {
    const a = await connect();
    expect((await mcp(a.tokens.access_token)).status).toBe(200);

    const listed = await call(new Request(`${BASE}/api/agents`, { headers: { cookie: a.cookie } }));
    expect(listed.status).toBe(200);
    const { agents } = (await listed.json()) as { agents: Record<string, unknown>[] };
    expect(agents).toEqual([
      expect.objectContaining({ id: a.grantId, clientId: a.clientId, clientName: "Claude Code", workspaceId: a.workspaceId, scopes: ["read", "write"], redirectHosts: ["127.0.0.1:33418"], member: true }),
    ]);

    // Another user cannot revoke it, and a foreign Origin is refused.
    const { cookie: stranger } = await signIn(uid("stranger"));
    const del = (cookie: string, origin: string) =>
      call(new Request(`${BASE}/api/agents/${a.grantId}`, { method: "DELETE", headers: { cookie, origin } }));
    expect((await del(stranger, BASE)).status).toBe(404);
    expect((await del(a.cookie, "https://evil.example")).status).toBe(403);
    expect((await mcp(a.tokens.access_token)).status).toBe(200);

    expect((await del(a.cookie, BASE)).status).toBe(200);
    expect((await mcp(a.tokens.access_token)).status).toBe(401);
    const refreshed = await token({ grant_type: "refresh_token", refresh_token: a.tokens.refresh_token, client_id: a.clientId });
    expect(refreshed.status).toBe(400);
    expect((await del(a.cookie, BASE)).status).toBe(404);
  });

  it("says whether the user is still a member of each grant's workspace, in no extra KV operation", async () => {
    const a = await connect();
    await env.DB.prepare("DELETE FROM workspace_memberships WHERE workspace_id = ? AND user_id = ?").bind(a.workspaceId, a.userId).run();
    const listed = await call(new Request(`${BASE}/api/agents`, { headers: { cookie: a.cookie } }));
    const { agents } = (await listed.json()) as { agents: Record<string, unknown>[] };
    expect(agents).toEqual([expect.objectContaining({ id: a.grantId, workspaceId: a.workspaceId, member: false })]);
  });

  it("a lookup that fails shows no host and does not fail the list", async () => {
    const a = await connect();
    const real = env.OAUTH_KV.get.bind(env.OAUTH_KV);
    const spy = vi.spyOn(env.OAUTH_KV, "get").mockImplementation(((key: string, ...rest: unknown[]) =>
      key.startsWith("client:") ? Promise.reject(new Error("kv down")) : (real as (...x: unknown[]) => unknown)(key, ...rest)) as never);
    try {
      const listed = await call(new Request(`${BASE}/api/agents`, { headers: { cookie: a.cookie } }));
      expect(listed.status).toBe(200);
      const { agents } = (await listed.json()) as { agents: Record<string, unknown>[] };
      expect(agents[0]).toMatchObject({ id: a.grantId, redirectHosts: [] });
    } finally {
      spy.mockRestore();
    }
  });

  it("lookups past the cap give no host and make no read", async () => {
    const seen: string[] = [];
    const helpers = {
      lookupClient: async (id: string) => (seen.push(id), { redirectUris: [`http://${id}.test/cb`] }),
    } as unknown as Parameters<typeof lookupHosts>[0];
    expect(await lookupHosts(helpers, ["a", "b", "c", "d"], 2)).toEqual([["a.test"], ["b.test"], [], []]);
    expect(seen).toEqual(["a", "b"]);
  });

  it("a page of grants stays within 1 list + page reads + cap reads, and Show more pages on", async () => {
    const userId = uid("many");
    const { cookie } = await signIn(userId);
    const { workspaceId } = await createWorkspace(userId);
    const total = AGENTS_PAGE + 1;
    for (let i = 0; i < total; i++) {
      // More approvals than one user may make in a day (`OAUTH_CALL_LIMITS.authorize`): the count is put back on the way.
      if (i === OAUTH_CALL_LIMITS.authorize.limit) {
        await runInDurableObject(quotaStub(env), (_i, state) => void state.storage.sql.exec("DELETE FROM oauth_calls WHERE key = ?", `authorize:${userId}`));
      }
      const clientId = await register({ client_name: `Agent ${i}` });
      const { challenge } = await pkce();
      const url = authorizeUrl(clientId, { challenge });
      expect((await decide(url, cookie, { workspace: workspaceId, decision: "approve" })).status).toBe(302);
    }
    kv.reset();
    const first = (await (await call(new Request(`${BASE}/api/agents`, { headers: { cookie } }))).json()) as { agents: { redirectHosts: string[] }[]; cursor: string | null };
    expect(first.agents).toHaveLength(AGENTS_PAGE);
    expect(first.cursor).not.toBeNull();
    expect(kv.counts.list).toBe(1);
    expect(kv.counts.get).toBeLessThanOrEqual(AGENTS_PAGE + HOST_LOOKUPS_MAX);
    const second = (await (await call(new Request(`${BASE}/api/agents?cursor=${encodeURIComponent(first.cursor!)}`, { headers: { cookie } }))).json()) as { agents: unknown[]; cursor: string | null };
    expect(second.agents).toHaveLength(1);
    expect(second.cursor).toBeNull();
  });

  it("requires a session", async () => {
    expect((await call(new Request(`${BASE}/api/agents`))).status).toBe(401);
  });
});

describe("KV operations counted", () => {
  it("per registration, authorization, code exchange, refresh and revoke", async () => {
    const userId = uid("kv");
    const { cookie } = await signIn(userId);
    const { workspaceId } = await createWorkspace(userId);

    kv.reset();
    const clientId = await register();
    expect(kv.counts).toMatchObject({ put: 1, list: 0, delete: 0 });

    const { verifier, challenge } = await pkce();
    const url = authorizeUrl(clientId, { challenge });
    kv.reset();
    expect((await call(new Request(url, { headers: { cookie } }))).status).toBe(200);
    expect(kv.counts).toMatchObject({ put: 0, list: 0, delete: 0 }); // the consent page reads only
    const approved = await decide(url, cookie, { workspace: workspaceId, decision: "approve" });
    expect(kv.counts).toMatchObject({ put: 1, list: 1, delete: 0 }); // authorization: 1 list + 1 write

    kv.reset();
    const code = new URL(approved.headers.get("location")!).searchParams.get("code")!;
    const exchanged = await token({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier });
    let tokens = (await exchanged.json()) as Tokens;
    expect(kv.counts).toMatchObject({ put: 2, list: 0, delete: 0 }); // code exchange: 2 writes

    kv.reset();
    for (let i = 0; i < 24; i++) {
      const res = await token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token, client_id: clientId });
      expect(res.status).toBe(200);
      tokens = (await res.json()) as Tokens;
    }
    // KV writes per token refresh ≤ 3 (expected 2: the grant and the new access token).
    expect(kv.counts.put).toBeLessThanOrEqual(72);
    expect(kv.counts.put).toBe(48);
    expect(kv.counts).toMatchObject({ list: 0, delete: 0 });

    kv.reset();
    expect((await mcp(tokens.access_token)).status).toBe(200);
    expect(kv.counts).toEqual({ get: 1, put: 0, list: 0, delete: 0 }); // each /mcp call: 1 read

    kv.reset();
    expect((await call(new Request(`${BASE}/api/agents`, { headers: { cookie } }))).status).toBe(200);
    expect(kv.counts).toMatchObject({ put: 0, list: 1, delete: 0, get: 2 }); // listing grants: 1 list, 1 read for the grant, 1 per distinct client

    kv.reset();
    const grantId = tokens.access_token.split(":")[1]!;
    const revoked = await call(new Request(`${BASE}/api/agents/${grantId}`, { method: "DELETE", headers: { cookie, origin: BASE } }));
    expect(revoked.status).toBe(200);
    // Revoke: 1 list + (tokens + 1) deletes. 25 access tokens were issued (1 at the exchange, 24 refreshes).
    expect(kv.counts).toMatchObject({ put: 0, list: 1, delete: 26 });
  });
});

describe("OAuth KV limits (final review A-I4)", () => {
  /** Sets `kind:subject`'s count in the current period (`periodsAgo` periods back: an old count). */
  const setCount = (kind: keyof typeof OAUTH_CALL_LIMITS, subject: string, count: number, periodsAgo = 0) =>
    runInDurableObject(quotaStub(env), (_i, state) => {
      const period = Math.floor(Date.now() / OAUTH_CALL_LIMITS[kind].periodMs) - periodsAgo;
      state.storage.sql.exec(
        "INSERT INTO oauth_calls (key, period, count) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET period = excluded.period, count = excluded.count",
        `${kind}:${subject}`,
        period,
        count,
      );
    });
  const countOf = (kind: keyof typeof OAUTH_CALL_LIMITS, subject: string) =>
    runInDurableObject(quotaStub(env), (_i, state) =>
      state.storage.sql.exec<{ count: number }>("SELECT count FROM oauth_calls WHERE key = ?", `${kind}:${subject}`).toArray()[0]?.count ?? null,
    );

  it("the limits are the ruled ones", () => {
    expect(OAUTH_CALL_LIMITS).toEqual({
      refresh: { limit: 30, periodMs: 3_600_000 },
      authorize: { limit: 20, periodMs: 86_400_000 },
      agents: { limit: 60, periodMs: 3_600_000 },
    });
  });

  it("a grant's refresh past 30 an hour is 429 temporarily_unavailable and writes no KV; its token stays good", async () => {
    const a = await connect();
    const b = await connect({ userId: a.userId });
    const refresh = (c: typeof a) => token({ grant_type: "refresh_token", refresh_token: c.tokens.refresh_token, client_id: c.clientId });
    let res = await refresh(a);
    expect(res.status).toBe(200);
    a.tokens = (await res.json()) as Tokens;
    expect(await countOf("refresh", `${a.userId}:${a.grantId}`)).toBe(1);

    await setCount("refresh", `${a.userId}:${a.grantId}`, OAUTH_CALL_LIMITS.refresh.limit);
    kv.reset();
    res = await refresh(a);
    expect(res.status).toBe(429);
    expect(await res.json()).toMatchObject({ error: "temporarily_unavailable" });
    expect(res.headers.get("retry-after")).not.toBeNull();
    expect(kv.counts).toMatchObject({ put: 0, list: 0, delete: 0 });
    // Another grant of the same user is not held up.
    expect((await refresh(b)).status).toBe(200);
    // The next hour counts afresh, and the refused token still works.
    await setCount("refresh", `${a.userId}:${a.grantId}`, OAUTH_CALL_LIMITS.refresh.limit, 1);
    expect((await refresh(a)).status).toBe(200);
  });

  it("a malformed refresh token or an unknown grant is not counted (the library refuses it, writing nothing)", async () => {
    const a = await connect();
    const unknown = `${a.userId}:AAAAAAAAAAAAAAAA:secret`;
    expect((await token({ grant_type: "refresh_token", refresh_token: unknown, client_id: a.clientId })).status).toBe(400);
    expect((await token({ grant_type: "refresh_token", refresh_token: "not-a-token", client_id: a.clientId })).status).toBe(400);
    expect(await countOf("refresh", `${a.userId}:AAAAAAAAAAAAAAAA`)).toBeNull();
    // A code exchange is never counted.
    expect(await countOf("refresh", `${a.userId}:${a.grantId}`)).toBeNull();
  });

  it("a user's approval past 20 a UTC day is a 429 page and writes no KV", async () => {
    const userId = uid("approver");
    const { cookie } = await signIn(userId);
    const { workspaceId } = await createWorkspace(userId);
    const clientId = await register();
    const { challenge } = await pkce();
    const url = authorizeUrl(clientId, { challenge });
    await setCount("authorize", userId, OAUTH_CALL_LIMITS.authorize.limit);
    kv.reset();
    const refused = await decide(url, cookie, { workspace: workspaceId, decision: "approve" });
    expect(refused.status).toBe(429);
    expect(await refused.text()).toContain("at most 20 a day");
    expect(kv.counts).toMatchObject({ put: 0, list: 0, delete: 0 });
    // Cancel spends nothing and is never held.
    expect((await decide(url, cookie, { workspace: workspaceId, decision: "cancel" })).status).toBe(302);
    // Yesterday's count is not today's.
    await setCount("authorize", userId, OAUTH_CALL_LIMITS.authorize.limit, 1);
    expect((await decide(url, cookie, { workspace: workspaceId, decision: "approve" })).status).toBe(302);
    expect(await countOf("authorize", userId)).toBe(1);
  });

  it("a user's listing of connected agents past 60 an hour is 429 and makes no KV list", async () => {
    const userId = uid("lister");
    const { cookie } = await signIn(userId);
    const list = () => call(new Request(`${BASE}/api/agents`, { headers: { cookie } }));
    expect((await list()).status).toBe(200);
    expect(await countOf("agents", userId)).toBe(1);
    await setCount("agents", userId, OAUTH_CALL_LIMITS.agents.limit);
    kv.reset();
    const refused = await list();
    expect(refused.status).toBe(429);
    expect(await refused.json()).toMatchObject({ error: "rate_limited" });
    expect(kv.counts).toEqual({ get: 0, put: 0, list: 0, delete: 0 });
    // Another user is not held up.
    expect((await call(new Request(`${BASE}/api/agents`, { headers: { cookie: (await signIn(uid("other"))).cookie } }))).status).toBe(200);
  });

  it("each counted call writes 1 row in the quota object, a refusal none", async () => {
    await runInDurableObject(quotaStub(env), (_i, state) => {
      const sql = state.storage.sql;
      const now = Date.now();
      const subject = uid("rows");
      expect(takeOAuthCall(sql, "agents", subject, now)).toEqual({ ok: true, rowsWritten: 1 });
      expect(takeOAuthCall(sql, "agents", subject, now)).toEqual({ ok: true, rowsWritten: 1 });
      sql.exec("UPDATE oauth_calls SET count = 60 WHERE key = ?", `agents:${subject}`);
      expect(takeOAuthCall(sql, "agents", subject, now)).toEqual({ ok: false, rowsWritten: 0 });
      expect(takeOAuthCall(sql, "agents", subject, now + 3_600_000)).toEqual({ ok: true, rowsWritten: 1 });
    });
  });
});
