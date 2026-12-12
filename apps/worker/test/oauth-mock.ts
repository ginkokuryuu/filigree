// A mock Google and GitHub for the sign-in tests, ported from the auth spike (spikes/auth/test/oauth-mock.ts and
// spikes/auth/src/mock-idp.ts). Arctic and our GitHub calls use globalThis.fetch, so replacing that function in
// the test isolate stands in for both providers without changing any sign-in code path: the authorization URL,
// state + PKCE, the callback, the token exchange, the identity checks and linking all run as on a deployment.
// Only the network answers are fake.
import { env } from "cloudflare:workers";
import { vi } from "vitest";
import { app } from "../src/app";

export const BASE = "https://filigree.test";
export const GOOGLE_CLIENT_ID = "test-google-client-id";

export type GoogleProfile = {
  sub: string;
  email: string;
  email_verified: boolean;
  name?: string;
  /** Overrides for the id_token's standard claims (iss, aud, exp). */
  claims?: Record<string, unknown>;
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
};
type MockProfile = { provider: "google"; profile: GoogleProfile } | { provider: "github"; profile: GithubProfile };

// JSON as UTF-8, then base64url (btoa alone would encode "ü" as one Latin-1 byte).
const b64url = (o: unknown) =>
  btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(o))))
    .replace(/=+$/, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const urlOf = (input: RequestInfo | URL): string =>
  typeof input === "string" ? input : input instanceof URL ? input.href : input.url;

/** An unsigned JWT in the shape Google returns from its token endpoint. */
function googleIdToken(p: GoogleProfile): string {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: "https://accounts.google.com",
    aud: GOOGLE_CLIENT_ID,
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

function providerResponse(url: string, m: MockProfile): Response | null {
  if (url.startsWith("https://oauth2.googleapis.com/token") && m.provider === "google") {
    if (m.profile.tokenStatus) return json({ error: "invalid_grant" }, m.profile.tokenStatus);
    return json({
      access_token: "g-at",
      expires_in: 3599,
      scope: "openid email profile",
      token_type: "Bearer",
      id_token: googleIdToken(m.profile),
    });
  }
  if (url.startsWith("https://github.com/login/oauth/access_token") && m.provider === "github") {
    return json({ access_token: "gh-at", token_type: "bearer", scope: "user:email" });
  }
  if (url === "https://api.github.com/user" && m.provider === "github") {
    const p = m.profile;
    return json({ id: p.id, login: p.login, name: p.name ?? p.login, email: null, avatar_url: null });
  }
  if (url === "https://api.github.com/user/emails" && m.provider === "github") {
    const p = m.profile;
    return json(
      p.emails ?? [
        { email: p.email, primary: true, verified: p.verified, visibility: "private" },
        { email: `${p.id}+${p.login}@users.noreply.github.com`, primary: false, verified: true, visibility: null },
      ],
    );
  }
  return null;
}

let pending: MockProfile | null = null;
/** Every outbound URL (without its query) since the last `installProviderMock` or `resetOutbound`. */
export const outbound: string[] = [];
export const resetOutbound = (): void => void outbound.splice(0);

export function installProviderMock(): void {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
    const url = urlOf(input);
    outbound.push(url.split("?")[0]!);
    const res = pending && providerResponse(url, pending);
    if (res) return res;
    throw new Error(`unexpected outbound fetch in test: ${url.split("?")[0]}`);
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

/** GET /api/auth/<provider>: the state from the authorization URL and the state cookie it set. */
export async function startSignIn(handler: Handler, provider: "google" | "github"): Promise<Started> {
  const res = await handler(new Request(`${BASE}/api/auth/${provider}`));
  if (res.status !== 302) throw new Error(`GET /api/auth/${provider} ${res.status}: ${await res.text()}`);
  const location = new URL(res.headers.get("location")!);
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
};

export async function readResult(res: Response, prevCookie: string): Promise<SignInResult> {
  return {
    status: res.status,
    location: res.headers.get("location") ?? "",
    error: await errorOf(res),
    html: await res.clone().text(),
    cookie: cookieHeader(res, prevCookie),
    stateCleared: clearsStateCookie(res),
  };
}

/** Runs one browser-shaped OAuth sign-in: GET /api/auth/<provider>, then GET /api/auth/callback/<provider>
 *  with the state from the authorization URL and the cookie the first response set. */
export async function oauthSignIn(handler: Handler, provider: "google", profile: GoogleProfile): Promise<SignInResult>;
export async function oauthSignIn(handler: Handler, provider: "github", profile: GithubProfile): Promise<SignInResult>;
export async function oauthSignIn(
  handler: Handler,
  provider: "google" | "github",
  profile: GoogleProfile | GithubProfile,
): Promise<SignInResult> {
  setPendingProfile(
    provider === "google"
      ? { provider, profile: profile as GoogleProfile }
      : { provider, profile: profile as GithubProfile },
  );
  const { state, cookie } = await startSignIn(handler, provider);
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
