// The plan's Step 4 fallback, prototyped only far enough to measure its CPU: Arctic (OAuth 2.0 clients for Google
// and GitHub, PKCE for Google) plus our own session rows in the same D1 tables Better Auth uses. Spike-only routes:
//   POST /api/spike/raw-start/:provider     -> { url }, state + PKCE verifier in an HttpOnly cookie
//   GET  /api/auth/callback/:provider       -> 302 /, session cookie (random token; D1 stores its SHA-256)
//        (the redirect URI the OAuth apps already have; also mounted at /api/spike/raw-callback/:provider for
//        the synthetic runs, whose provider answers are faked and do not check the redirect URI)
//   GET  /api/spike/raw-me, POST /api/spike/raw-sign-out: session read and sign-out for the page
// Linking rule as Task 1.4 wants it: an existing (provider, account id) signs in; otherwise a user with the same
// email gets the account only when the provider and the local row both say the email is verified; otherwise a
// new user is created only when the provider says the email is verified. Not production code: no error pages,
// no expiry sliding.
import { decodeIdToken, generateCodeVerifier, generateState, GitHub, Google } from "arctic";
import type { Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import type { AuthEnv } from "./auth";

// Any Hono context whose bindings include AuthEnv (the spike app adds its own bindings and variables).
type C = Context<any>; // eslint-disable-line @typescript-eslint/no-explicit-any
type Identity = { accountId: string; email: string; emailVerified: boolean; name: string; image: string | null };

const b64url = (b: Uint8Array) => btoa(String.fromCharCode(...b)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
const sha256 = async (s: string) => b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));

function clients(env: AuthEnv) {
  return {
    google: new Google(env.GOOGLE_CLIENT_ID ?? "", env.GOOGLE_CLIENT_SECRET ?? "", `${env.BETTER_AUTH_URL}/api/auth/callback/google`),
    github: new GitHub(env.GITHUB_CLIENT_ID ?? "", env.GITHUB_CLIENT_SECRET ?? "", `${env.BETTER_AUTH_URL}/api/auth/callback/github`),
  };
}

export async function rawStart(c: C, provider: "google" | "github"): Promise<Response> {
  const state = generateState();
  const verifier = generateCodeVerifier();
  const cl = clients(c.env as AuthEnv);
  const url = provider === "google" ? cl.google.createAuthorizationURL(state, verifier, ["openid", "email", "profile"]) : cl.github.createAuthorizationURL(state, ["user:email"]);
  setCookie(c, "raw_oauth", `${provider}.${state}.${verifier}`, { httpOnly: true, secure: true, sameSite: "Lax", path: "/", maxAge: 600 });
  return c.json({ url: url.href });
}

async function identity(env: AuthEnv, provider: "google" | "github", code: string, verifier: string): Promise<Identity> {
  const cl = clients(env);
  if (provider === "google") {
    const tokens = await cl.google.validateAuthorizationCode(code, verifier);
    const claims = decodeIdToken(tokens.idToken()) as { sub: string; email: string; email_verified: boolean; name?: string; picture?: string };
    return { accountId: claims.sub, email: claims.email.toLowerCase(), emailVerified: claims.email_verified === true, name: claims.name ?? "", image: claims.picture ?? null };
  }
  const tokens = await cl.github.validateAuthorizationCode(code);
  const headers = { authorization: `Bearer ${tokens.accessToken()}`, "user-agent": "filigree" };
  const [user, emails] = await Promise.all([
    fetch("https://api.github.com/user", { headers }).then((r) => r.json() as Promise<{ id: number; login: string; name: string | null; avatar_url: string | null }>),
    fetch("https://api.github.com/user/emails", { headers }).then((r) => r.json() as Promise<{ email: string; primary: boolean; verified: boolean }[]>),
  ]);
  const primary = emails.find((e) => e.primary) ?? emails[0]!;
  return { accountId: String(user.id), email: primary.email.toLowerCase(), emailVerified: primary.verified, name: user.name ?? user.login, image: user.avatar_url };
}

export async function rawCallback(c: C, provider: "google" | "github"): Promise<Response> {
  const [p, state, verifier] = (getCookie(c, "raw_oauth") ?? "").split(".");
  if (p !== provider || !state || state !== c.req.query("state")) return c.redirect("/?fallback=1&error=state_mismatch");
  const id = await identity(c.env as AuthEnv, provider, c.req.query("code") ?? "", verifier ?? "");
  const db = (c.env as AuthEnv).DB;
  const now = Date.now();
  const found = await db
    .prepare(
      "SELECT u.id AS uid, u.email_verified AS uv, a.id AS aid FROM user u LEFT JOIN account a ON a.user_id = u.id AND a.provider_id = ?1 AND a.account_id = ?2 WHERE a.id IS NOT NULL OR u.email = ?3 ORDER BY a.id IS NULL LIMIT 1",
    )
    .bind(provider, id.accountId, id.email)
    .first<{ uid: string; uv: number; aid: string | null }>();
  const writes: D1PreparedStatement[] = [];
  let userId: string;
  if (found?.aid) userId = found.uid;
  else if (found) {
    if (!id.emailVerified || !found.uv) return c.redirect("/?fallback=1&error=account_not_linked");
    userId = found.uid;
    writes.push(db.prepare("INSERT INTO account (id, account_id, provider_id, user_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").bind(crypto.randomUUID(), id.accountId, provider, userId, now, now));
  } else {
    if (!id.emailVerified) return c.redirect("/?fallback=1&error=email_not_verified");
    userId = crypto.randomUUID();
    writes.push(db.prepare("INSERT INTO user (id, name, email, email_verified, image, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?)").bind(userId, id.name, id.email, id.image, now, now));
    writes.push(db.prepare("INSERT INTO account (id, account_id, provider_id, user_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").bind(crypto.randomUUID(), id.accountId, provider, userId, now, now));
  }
  const token = b64url(crypto.getRandomValues(new Uint8Array(32)));
  writes.push(db.prepare("INSERT INTO session (id, token, user_id, expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").bind(crypto.randomUUID(), await sha256(token), userId, now + 7 * 864e5, now, now));
  await db.batch(writes);
  setCookie(c, "raw_session", token, { httpOnly: true, secure: true, sameSite: "Lax", path: "/", maxAge: 7 * 86400 });
  setCookie(c, "raw_oauth", "", { path: "/", maxAge: 0 });
  return c.redirect("/?fallback=1");
}

/** The fallback's session read: cookie -> SHA-256 -> one D1 query joining session and user. */
export async function rawMe(c: C): Promise<Response> {
  const token = getCookie(c, "raw_session");
  if (!token) return c.json(null);
  const row = await (c.env as AuthEnv).DB.prepare(
    "SELECT u.id, u.name, u.email, u.email_verified AS ev, s.expires_at AS exp, (SELECT group_concat(provider_id) FROM account WHERE user_id = u.id) AS providers FROM session s JOIN user u ON u.id = s.user_id WHERE s.token = ? AND s.expires_at > ?",
  )
    .bind(await sha256(token), Date.now())
    .first<{ id: string; name: string; email: string; ev: number; exp: number; providers: string }>();
  return c.json(row ? { userId: row.id, name: row.name, email: row.email, emailVerified: !!row.ev, accounts: row.providers.split(","), sessionExpires: new Date(row.exp).toISOString() } : null);
}

export async function rawSignOut(c: C): Promise<Response> {
  const token = getCookie(c, "raw_session");
  if (token) await (c.env as AuthEnv).DB.prepare("DELETE FROM session WHERE token = ?").bind(await sha256(token)).run();
  setCookie(c, "raw_session", "", { path: "/", maxAge: 0 });
  return c.json({ success: true });
}
