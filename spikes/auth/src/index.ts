// Spike 0.10: Better Auth on Workers. Throwaway code, deployed for a few hours as the staging script
// `filigree-staging` (see wrangler.jsonc) and replaced by the real staging app afterwards.
//
// Routes:
// - GET  /                  sign-in page: Google / GitHub buttons, "who am I" (get-session + list-accounts), sign out
// - *    /api/auth/*        Better Auth handler (Task 1.4's mount point)
// - GET  /api/spike/raw-session, POST /api/spike/raw-start/:p, GET /api/spike/raw-callback/:p: floor comparison
//                           and the Step 4 fallback prototype (src/raw-auth.ts)
// - POST /api/spike/mint    the session-minting load helper; removed, see below
//
// Measurement hooks (all spike-only):
// - Variant: `request` (default; Task 1.4 Step 3: a new betterAuth() per request) or `isolate` (one instance per
//   isolate, built on its first request). Chosen by the `x-spike-variant` header or the `spike_variant` cookie
//   (the page sets the cookie, so the OAuth callback, which the browser reaches via the provider, carries it).
// - Each invocation prints one `SPIKE {...}` line with an isolate id, the request number within that isolate
//   and the variant. The Tail Worker stores them next to cpuTime, so cold isolates can be told apart.
// - Synthetic callbacks: a callback request that carries `x-spike-mock: <SPIKE_KEY>` and an `x-spike-profile`
//   JSON header gets fake Google/GitHub token and user-info answers (src/mock-idp.ts) for its outbound fetches.
//   Everything else in the callback runs as for a real sign-in. Used to load-test the callback beyond the few
//   manual sign-ins.
import { DurableObject } from "cloudflare:workers";
import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import { createAuth, type AuthEnv } from "./auth";
import { mockProviderResponse, urlOf, type MockProfile } from "./mock-idp";
import { PAGE } from "./page";
import { rawCallback, rawMe, rawSignOut, rawStart } from "./raw-auth";
import { generateCodeVerifier, GitHub, Google } from "arctic";

export interface SpikeEnv extends AuthEnv {
  WORKSPACE: DurableObjectNamespace;
  SPIKE_KEY?: string;
}

let isolateId = ""; // random values are not allowed in global scope, so it is set on the first request
let requestsInIsolate = 0;
let isolateAuth: ReturnType<typeof createAuth> | null = null;

/** The pending synthetic-callback profile; set only for the duration of one gated callback request. */
let mock: { profile: MockProfile; clientId: string } | null = null;
const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const fake = mock && mockProviderResponse(urlOf(input), mock.profile, mock.clientId);
  return fake ?? realFetch(input, init);
}) as typeof fetch;

type Variant = "request" | "isolate";

const app = new Hono<{ Bindings: SpikeEnv; Variables: { variant: Variant } }>();

app.use("*", async (c, next) => {
  const v = c.req.header("x-spike-variant") ?? getCookie(c, "spike_variant");
  const variant: Variant = v === "isolate" ? "isolate" : "request";
  c.set("variant", variant);
  isolateId ||= crypto.randomUUID().slice(0, 8);
  requestsInIsolate++;
  console.log(`SPIKE ${JSON.stringify({ iso: isolateId, n: requestsInIsolate, variant })}`);
  await next();
});

app.get("/", (c) => c.html(PAGE));
app.get("/api/health", (c) => c.json({ ok: true, spike: "auth" }));

/** Fix round 1: the fallback's callback on the redirect URI the OAuth apps already have. A browser that started
 *  the fallback flow carries the `raw_oauth` cookie; any other callback falls through to Better Auth. */
app.get("/api/auth/callback/:provider{google|github}", async (c, next) => {
  if (!getCookie(c, "raw_oauth")) return next();
  return rawCallback(c, c.req.param("provider") as "google" | "github");
});
app.get("/api/spike/raw-me", (c) => rawMe(c));
app.post("/api/spike/raw-sign-out", (c) => rawSignOut(c));

/** Fix round 1: what do the real provider round trips cost in CPU, without a user? Sends the fallback's own
 *  outbound requests to the real hosts with a bogus code and client id (`spike-invalid`), so each gets a real
 *  TLS response that is parsed: Google = Arctic's token request; GitHub = Arctic's token request, then
 *  /user and /user/emails in parallel with a bogus token. `none` sends nothing. Ungated: fixed targets, no
 *  secrets, no data; it exists only while the spike is deployed. */
app.get("/api/spike/fetch-probe/:target{google|github|none}", async (c) => {
  const target = c.req.param("target");
  const statuses: (string | number)[] = [];
  const redirect = `${c.env.BETTER_AUTH_URL}/api/auth/callback/${target}`;
  if (target === "google") {
    await new Google("spike-invalid", "x", redirect).validateAuthorizationCode("invalid", generateCodeVerifier()).catch((e: Error) => statuses.push(e.constructor.name));
  } else if (target === "github") {
    await new GitHub("spike-invalid", "x", redirect).validateAuthorizationCode("invalid").catch((e: Error) => statuses.push(e.constructor.name));
    const headers = { authorization: "Bearer invalid", "user-agent": "filigree" };
    const [u, e] = await Promise.all([fetch("https://api.github.com/user", { headers }), fetch("https://api.github.com/user/emails", { headers })]);
    await Promise.all([u.json(), e.json()]);
    statuses.push(u.status, e.status);
  }
  return c.json({ target, statuses });
});

app.on(["GET", "POST"], "/api/auth/*", async (c) => {
  const auth = c.get("variant") === "isolate" ? (isolateAuth ??= createAuth(c.env)) : createAuth(c.env);
  const key = c.env.SPIKE_KEY;
  const profile = c.req.header("x-spike-profile");
  if (key && profile && c.req.header("x-spike-mock") === key && c.req.path.startsWith("/api/auth/callback/")) {
    mock = { profile: JSON.parse(profile) as MockProfile, clientId: c.env.GOOGLE_CLIENT_ID ?? "" };
    try {
      return await auth.handler(c.req.raw);
    } finally {
      mock = null;
    }
  }
  return auth.handler(c.req.raw);
});

/** Floor comparison for get-session (not Better Auth): the same session cookie, the same HMAC-SHA-256 check and
 *  one D1 query joining session and user, with no framework around it. Answers "how much of get-session's CPU
 *  is the platform's work and how much is Better Auth's per-request machinery". */
app.get("/api/spike/raw-session", async (c) => {
  const raw = getCookie(c, "__Secure-better-auth.session_token");
  const dot = raw ? raw.lastIndexOf(".") : -1;
  if (!raw || dot < 1) return c.json(null);
  const token = raw.slice(0, dot);
  const sig = Uint8Array.from(atob(raw.slice(dot + 1)), (ch) => ch.charCodeAt(0));
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(c.env.BETTER_AUTH_SECRET), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  if (!(await crypto.subtle.verify("HMAC", key, sig, new TextEncoder().encode(token)))) return c.json(null);
  const row = await c.env.DB.prepare(
    "SELECT s.id, s.expires_at, s.user_id, u.name, u.email, u.email_verified, u.image FROM session s JOIN user u ON u.id = s.user_id WHERE s.token = ? AND s.expires_at > ?",
  )
    .bind(token, Date.now())
    .first<Record<string, unknown>>();
  return c.json(row ? { session: { id: row.id, expiresAt: row.expires_at, userId: row.user_id }, user: { id: row.user_id, name: row.name, email: row.email, emailVerified: !!row.email_verified, image: row.image } } : null);
});

/** Step 4 fallback prototype (src/raw-auth.ts). The callback honours the same x-spike-mock gate as Better Auth's. */
app.post("/api/spike/raw-start/:provider{google|github}", (c) => rawStart(c, c.req.param("provider") as "google" | "github"));
app.get("/api/spike/raw-callback/:provider{google|github}", async (c) => {
  const key = c.env.SPIKE_KEY;
  const profile = c.req.header("x-spike-profile");
  if (key && profile && c.req.header("x-spike-mock") === key) {
    mock = { profile: JSON.parse(profile) as MockProfile, clientId: c.env.GOOGLE_CLIENT_ID ?? "" };
    try {
      return await rawCallback(c, c.req.param("provider") as "google" | "github");
    } finally {
      mock = null;
    }
  }
  return rawCallback(c, c.req.param("provider") as "google" | "github");
});

// POST /api/spike/mint (removed before staging was restored, by controller ruling): gated by SPIKE_KEY, it created
// N sessions for one synthetic user (spike-load@example.invalid) through Better Auth's test-utils plugin
// (`betterAuth({ ...authOptions(env), plugins: [testUtils()] })`, then `ctx.test.login({ userId })`) and returned
// their cookie headers, so get-session and sign-out could be load-tested. scripts/load.ts still calls it, so its
// get-session, raw-session and sign-out buckets need it restored to rerun.

/** Stub of the staging app's Durable Object class (see wrangler.jsonc). Never called by the spike. */
export class WorkspaceObject extends DurableObject {}

export { app };

export default {
  fetch: app.fetch,
  // The staging script is the consumer of filigree-staging-notify; keep a handler so a stray message is acked.
  queue(batch: MessageBatch): void {
    batch.ackAll();
  },
} satisfies ExportedHandler<SpikeEnv>;
