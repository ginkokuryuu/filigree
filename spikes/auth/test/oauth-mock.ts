// A mock Google and GitHub for the linking tests. Better Auth's providers call the real endpoints with
// globalThis.fetch (through better-fetch, which reads globalThis.fetch per call), so replacing that function
// inside the workerd test isolate stands in for both providers without changing any Better Auth code path:
// the authorization URL, state + PKCE, the callback, the token exchange, user-info parsing and linking all run
// as they would on staging. Only the network answers are fake (src/mock-idp.ts).
import { env } from "cloudflare:workers";
import { vi } from "vitest";
import { mockProviderResponse, urlOf, type GithubProfile, type GoogleProfile, type MockProfile } from "../src/mock-idp";

export const BASE = env.BETTER_AUTH_URL;

let pending: MockProfile | null = null;

export function installProviderMock(): void {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: RequestInfo | URL) => {
    const url = urlOf(input);
    const res = pending && mockProviderResponse(url, pending, env.GOOGLE_CLIENT_ID);
    if (res) return res;
    throw new Error(`unexpected outbound fetch in test: ${url.split("?")[0]}`);
  });
}

type Handler = (req: Request) => Promise<Response>;

function cookieHeader(res: Response, prev = ""): string {
  const jar = new Map(prev ? prev.split("; ").map((kv) => [kv.slice(0, kv.indexOf("=")), kv.slice(kv.indexOf("=") + 1)] as const) : []);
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

export type SignInResult = { status: number; location: string; error: string | null; cookie: string };

/** Runs one browser-shaped OAuth sign-in: POST /sign-in/social, then GET /callback/<provider> with the state
 *  from the authorization URL and the cookies the first response set. */
export async function oauthSignIn(handler: Handler, provider: "google", profile: GoogleProfile): Promise<SignInResult>;
export async function oauthSignIn(handler: Handler, provider: "github", profile: GithubProfile): Promise<SignInResult>;
export async function oauthSignIn(handler: Handler, provider: "google" | "github", profile: GoogleProfile | GithubProfile): Promise<SignInResult> {
  pending = provider === "google" ? { provider, profile: profile as GoogleProfile } : { provider, profile: profile as GithubProfile };
  const start = await handler(
    new Request(`${BASE}/api/auth/sign-in/social`, {
      method: "POST",
      headers: { "content-type": "application/json", origin: BASE },
      body: JSON.stringify({ provider, callbackURL: "/", errorCallbackURL: "/" }),
    }),
  );
  if (start.status !== 200) throw new Error(`sign-in/social ${start.status}: ${await start.text()}`);
  const { url } = (await start.json()) as { url: string };
  const state = new URL(url).searchParams.get("state");
  const cookie = cookieHeader(start);
  const cb = await handler(new Request(`${BASE}/api/auth/callback/${provider}?code=test-code&state=${state}`, { headers: { cookie } }));
  const location = cb.headers.get("location") ?? "";
  return { status: cb.status, location, error: location ? new URL(location, BASE).searchParams.get("error") : null, cookie: cookieHeader(cb, cookie) };
}

export async function getSession(handler: Handler, cookie: string): Promise<{ user: { id: string; email: string; emailVerified: boolean } } | null> {
  const res = await handler(new Request(`${BASE}/api/auth/get-session`, { headers: { cookie } }));
  return (await res.json()) as { user: { id: string; email: string; emailVerified: boolean } } | null;
}

export async function usersByEmail(email: string) {
  const { results } = await env.DB.prepare("SELECT id, email, email_verified AS emailVerified FROM user WHERE email = ?").bind(email).all<{ id: string; email: string; emailVerified: number }>();
  return results;
}

export async function providersOf(userId: string): Promise<string[]> {
  const { results } = await env.DB.prepare("SELECT provider_id AS p FROM account WHERE user_id = ? ORDER BY provider_id").bind(userId).all<{ p: string }>();
  return results.map((r) => r.p);
}
