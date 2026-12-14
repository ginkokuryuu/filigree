// A mock Google and GitHub for the sign-in tests, ported from the auth spike (spikes/auth/test/oauth-mock.ts and
// spikes/auth/src/mock-idp.ts). Our provider code (src/auth/providers.ts) uses globalThis.fetch, so replacing
// that function in the test isolate stands in for both providers without changing any sign-in code path: the
// authorization URL, state + PKCE, the callback, the token exchange, the identity checks and linking all run as
// on a deployment. Only the network answers are fake, and the token endpoints check what a real one checks:
// the client credentials, the redirect_uri, and (Google) the PKCE verifier against the authorization URL's
// S256 challenge.
import { env } from "cloudflare:workers";
import { vi } from "vitest";
import { app } from "../src/app";

export const BASE = "https://filigree.test";

export type GoogleProfile = {
  sub: string;
  email: string;
  email_verified: boolean;
  name?: string;
  /** Overrides for the id_token's claims (iss, aud, exp; `undefined` drops a claim). */
  claims?: Record<string, unknown>;
  /** Replaces the token response's id_token; null leaves it out. */
  idToken?: string | null;
  /** The token endpoint answers with this status and an OAuth error body instead of tokens. */
  tokenStatus?: number;
};
export type GithubEmail = { email: string; primary: boolean; verified: boolean };
export type GithubProfile = {
  id: number;
  login: string;
  email: string;
  verified: boolean;
  name?: string;
  /** Replaces the whole /user/emails answer (the default is `email` as the primary plus a verified noreply). */
  emails?: GithubEmail[];
  /** The token endpoint answers 200 with an `error` field, as GitHub does for a bad code. */
  tokenError?: boolean;
  /** This API endpoint fails. */
  fail?: "user" | "emails";
};
type MockProfile = { provider: "google"; profile: GoogleProfile } | { provider: "github"; profile: GithubProfile };
type Provider = MockProfile["provider"];

const b64urlBytes = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/=+$/, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
// JSON as UTF-8, then base64url (btoa alone would encode "ü" as one Latin-1 byte).
const b64url = (o: unknown) => b64urlBytes(new TextEncoder().encode(JSON.stringify(o)));
const s256 = async (verifier: string) =>
  b64urlBytes(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** The latest authorization URL per provider, from `startSignIn`: the token mocks check against it. */
const authorizations: Partial<Record<Provider, URL>> = {};

/** An unsigned JWT in the shape Google returns from its token endpoint. */
function googleIdToken(p: GoogleProfile): string {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: "https://accounts.google.com",
    aud: env.GOOGLE_CLIENT_ID,
    iat: now,
    exp: now + 3600,
    name: p.name ?? "G User",
    sub: p.sub,
    email: p.email,
    email_verified: p.email_verified,
    ...p.claims,
  };
  return `${b64url({ alg: "RS256", kid: "test", typ: "JWT" })}.${b64url(payload)}.c2ln`;
}

/** Whether the token request carries the right client credentials (HTTP Basic) and redirect_uri. */
function clientOk(req: Request, form: URLSearchParams, provider: Provider): boolean {
  const [id, secret] =
    provider === "google"
      ? [env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET]
      : [env.GITHUB_CLIENT_ID, env.GITHUB_CLIENT_SECRET];
  const basic = /^Basic (.+)$/.exec(req.headers.get("authorization") ?? "")?.[1];
  const decoded = basic ? atob(basic) : "";
  const colon = decoded.indexOf(":");
  return (
    req.method === "POST" &&
    form.get("grant_type") === "authorization_code" &&
    form.get("code") === "test-code" &&
    decodeURIComponent(decoded.slice(0, colon)) === id &&
    decodeURIComponent(decoded.slice(colon + 1)) === secret &&
    form.get("redirect_uri") === `${BASE}/api/auth/callback/${provider}` &&
    form.get("redirect_uri") === authorizations[provider]?.searchParams.get("redirect_uri")
  );
}

async function googleToken(req: Request, p: GoogleProfile): Promise<Response> {
  if (p.tokenStatus) return json({ error: "invalid_grant" }, p.tokenStatus);
  const form = new URLSearchParams(await req.text());
  const challenge = authorizations.google?.searchParams.get("code_challenge");
  const verifier = form.get("code_verifier");
  if (!clientOk(req, form, "google") || !verifier || !challenge || (await s256(verifier)) !== challenge) {
    return json({ error: "invalid_grant" }, 400);
  }
  const tokens: Record<string, unknown> = {
    access_token: "g-at",
    expires_in: 3599,
    scope: "openid email profile",
    token_type: "Bearer",
    id_token: p.idToken === undefined ? googleIdToken(p) : p.idToken,
  };
  if (tokens.id_token === null) delete tokens.id_token;
  return json(tokens);
}

async function githubToken(req: Request, p: GithubProfile): Promise<Response> {
  const form = new URLSearchParams(await req.text());
  // GitHub reports a bad code or client with status 200 and an `error` field.
  if (p.tokenError || !clientOk(req, form, "github")) return json({ error: "bad_verification_code" });
  // Without `Accept: application/json` GitHub answers form-encoded.
  if (!req.headers.get("accept")?.includes("application/json")) {
    return new Response("access_token=gh-at&token_type=bearer&scope=user%3Aemail", {
      headers: { "content-type": "application/x-www-form-urlencoded" },
    });
  }
  return json({ access_token: "gh-at", token_type: "bearer", scope: "user:email" });
}

function githubApi(req: Request, url: string, p: GithubProfile): Response {
  // GitHub refuses API requests without a User-Agent, and these need the access token.
  if (!req.headers.get("user-agent")) return json({ message: "missing User-Agent" }, 403);
  if (req.headers.get("authorization") !== "Bearer gh-at") return json({ message: "Bad credentials" }, 401);
  if (url.endsWith("/user")) {
    if (p.fail === "user") return json({ message: "Server Error" }, 500);
    return json({ id: p.id, login: p.login, name: p.name ?? p.login, email: null, avatar_url: null });
  }
  if (p.fail === "emails") return json({ message: "Resource not accessible" }, 403);
  return json(
    p.emails ?? [
      { email: p.email, primary: true, verified: p.verified, visibility: "private" },
      { email: `${p.id}+${p.login}@users.noreply.github.com`, primary: false, verified: true, visibility: null },
    ],
  );
}

async function providerResponse(req: Request, m: MockProfile): Promise<Response | null> {
  const url = req.url.split("?")[0]!;
  if (url === "https://oauth2.googleapis.com/token" && m.provider === "google") return googleToken(req, m.profile);
  if (url === "https://github.com/login/oauth/access_token" && m.provider === "github") {
    return githubToken(req, m.profile);
  }
  if ((url === "https://api.github.com/user" || url === "https://api.github.com/user/emails") && m.provider === "github") {
    return githubApi(req, url, m.profile);
  }
  return null;
}

let pending: MockProfile | null = null;
/** Every outbound URL (without its query) since the last `installProviderMock` or `resetOutbound`. */
export const outbound: string[] = [];
export const resetOutbound = (): void => void outbound.splice(0);

export function installProviderMock(): void {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = new Request(input, init);
    outbound.push(req.url.split("?")[0]!);
    const res = pending && (await providerResponse(req, pending));
    if (res) return res;
    throw new Error(`unexpected outbound fetch in test: ${req.url.split("?")[0]}`);
  });
}


export type Handler = (req: Request) => Promise<Response>;

/** The Worker's Hono app, with `extra` merged over the test bindings (allowlist vars, a counting DB, …). */
export const worker =
  (extra: Record<string, unknown> = {}): Handler =>
  async (req) =>
    app.fetch(req, { ...env, ...extra });

const STATE_COOKIE = "__Host-filigree_oauth";
export const SESSION_COOKIE = "__Host-filigree_session";

/** Merges a response's Set-Cookie headers into a Cookie header value; a cleared cookie is dropped. */
export function cookieHeader(res: Response, prev = ""): string {
  const jar = new Map(
    prev ? prev.split("; ").map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)] as const) : [],
  );
  for (const sc of res.headers.getSetCookie()) {
    const [pair] = sc.split(";");
    const i = pair!.indexOf("=");
    const name = pair!.slice(0, i);
    const value = pair!.slice(i + 1);
    if (/max-age=0/i.test(sc) || value === "") jar.delete(name);
    else jar.set(name, value);
  }
  return [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
}

/** True when the response clears the OAuth state cookie. */
export const clearsStateCookie = (res: Response): boolean =>
  res.headers.getSetCookie().some((sc) => sc.startsWith(`${STATE_COOKIE}=;`) && /max-age=0/i.test(sc));

/** The error code on a refusal page (the `data-error` attribute of its root element), or null. */
export async function errorOf(res: Response): Promise<string | null> {
  if (!res.headers.get("content-type")?.includes("text/html")) return null;
  return /<html[^>]*\sdata-error="([a-z_]+)"/.exec(await res.clone().text())?.[1] ?? null;
}

export type Started = { state: string; cookie: string; location: URL };

/** GET /api/auth/<provider> (with `invite` and `next` when given): the state from the authorization URL and the
 *  state cookie it set. */
export async function startSignIn(handler: Handler, provider: "google" | "github", invite?: string, next?: string): Promise<Started> {
  const params = new URLSearchParams();
  if (invite !== undefined) params.set("invite", invite);
  if (next !== undefined) params.set("next", next);
  const query = params.size === 0 ? "" : `?${params}`;
  const res = await handler(new Request(`${BASE}/api/auth/${provider}${query}`));
  if (res.status !== 302) throw new Error(`GET /api/auth/${provider} ${res.status}: ${await res.text()}`);
  const location = new URL(res.headers.get("location")!);
  authorizations[provider] = location;
  return { state: location.searchParams.get("state")!, cookie: cookieHeader(res), location };
}

export function setPendingProfile(m: MockProfile): void {
  pending = m;
}

export type SignInResult = {
  status: number;
  location: string;
  error: string | null;
  html: string;
  cookie: string;
  stateCleared: boolean;
  setCookies: string[];
};

export async function readResult(res: Response, prevCookie: string): Promise<SignInResult> {
  return {
    status: res.status,
    location: res.headers.get("location") ?? "",
    error: await errorOf(res),
    html: await res.clone().text(),
    cookie: cookieHeader(res, prevCookie),
    stateCleared: clearsStateCookie(res),
    setCookies: res.headers.getSetCookie(),
  };
}

/** Runs one browser-shaped OAuth sign-in: GET /api/auth/<provider>, then GET /api/auth/callback/<provider>
 *  with the state from the authorization URL and the cookie the first response set. */
export async function oauthSignIn(handler: Handler, provider: "google", profile: GoogleProfile, invite?: string): Promise<SignInResult>;
export async function oauthSignIn(handler: Handler, provider: "github", profile: GithubProfile, invite?: string): Promise<SignInResult>;
export async function oauthSignIn(
  handler: Handler,
  provider: "google" | "github",
  profile: GoogleProfile | GithubProfile,
  invite?: string,
): Promise<SignInResult> {
  setPendingProfile(
    provider === "google"
      ? { provider, profile: profile as GoogleProfile }
      : { provider, profile: profile as GithubProfile },
  );
  const { state, cookie } = await startSignIn(handler, provider, invite);
  const cb = await handler(
    new Request(`${BASE}/api/auth/callback/${provider}?code=test-code&state=${state}`, { headers: { cookie } }),
  );
  return readResult(cb, cookie);
}

/** The user the session cookie resolves to, through GET /api/me, or null. */
export async function me(handler: Handler, cookie: string): Promise<{ id: string; email: string } | null> {
  const res = await handler(new Request(`${BASE}/api/me`, { headers: { cookie } }));
  if (res.status !== 200) return null;
  return ((await res.json()) as { user: { id: string; email: string } }).user;
}

export async function usersByEmail(email: string) {
  const { results } = await env.DB.prepare(
    "SELECT id, email, email_verified AS emailVerified FROM user WHERE email = ?",
  )
    .bind(email)
    .all<{ id: string; email: string; emailVerified: number }>();
  return results;
}

export async function providersOf(userId: string): Promise<string[]> {
  const { results } = await env.DB.prepare(
    "SELECT provider_id AS p FROM account WHERE user_id = ? ORDER BY provider_id",
  )
    .bind(userId)
    .all<{ p: string }>();
  return results.map((r) => r.p);
}

export async function count(table: "user" | "session" | "account"): Promise<number> {
  return (await env.DB.prepare(`SELECT count(*) AS n FROM ${table}`).first<{ n: number }>())!.n;
}
