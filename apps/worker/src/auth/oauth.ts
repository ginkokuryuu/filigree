// Google and GitHub sign-in (decision 0005): Arctic for the OAuth clients, our own code for users, accounts and
// linking. The callback keeps the measured shape of spikes/auth/src/raw-auth.ts: the provider's own requests,
// one D1 read and one batched D1 write. No JWKS fetch and no other round trip.
import { decodeIdToken, generateCodeVerifier, generateState, GitHub, Google } from "arctic";
import { Hono, type Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import type { Env } from "../env";
import { clearSessionCookie, createSession, deleteSession, sessionToken, setSessionCookie } from "./session";

export type Provider = "google" | "github";
const PROVIDERS: readonly Provider[] = ["google", "github"];

const STATE_COOKIE = "__Host-filigree_oauth";
const STATE_TTL_S = 10 * 60;
const GOOGLE_ISSUERS = new Set(["https://accounts.google.com", "accounts.google.com"]);

export type SignInError =
  | "state_mismatch"
  | "oauth_failed"
  | "invalid_id_token"
  | "account_not_linked"
  | "email_not_verified"
  | "signup_not_allowed"
  | "sign_in_failed";

/** What the provider says about the person signing in. `email` is normalised; null when GitHub has no
 *  primary email. */
type Identity = { accountId: string; email: string | null; emailVerified: boolean; name: string | null; image: string | null };

type C = Context<{ Bindings: Env }>;

// ---- configuration -------------------------------------------------------------------------------------------

function credentials(env: Env, provider: Provider): { id: string; secret: string } | null {
  const id = provider === "google" ? env.GOOGLE_CLIENT_ID : env.GITHUB_CLIENT_ID;
  const secret = provider === "google" ? env.GOOGLE_CLIENT_SECRET : env.GITHUB_CLIENT_SECRET;
  return id && secret ? { id, secret } : null;
}

/** The providers whose client ID and secret are both set. */
export const configuredProviders = (env: Env): Provider[] => PROVIDERS.filter((p) => credentials(env, p));

const redirectUri = (c: C, provider: Provider) => `${new URL(c.req.url).origin}/api/auth/callback/${provider}`;

function googleClient(c: C): Google | null {
  const cred = credentials(c.env, "google");
  return cred && new Google(cred.id, cred.secret, redirectUri(c, "google"));
}

function githubClient(c: C): GitHub | null {
  const cred = credentials(c.env, "github");
  return cred && new GitHub(cred.id, cred.secret, redirectUri(c, "github"));
}

// ---- emails and the sign-up allowlist ------------------------------------------------------------------------

export const normaliseEmail = (email: string): string => email.trim().toLowerCase();

/** The domain's ASCII (punycode) form, or null when it is not a plain host name. Characters a URL parser would
 *  treat as a delimiter or decode are refused first, so the parse cannot cut or rewrite the domain. */
function asciiDomain(domain: string): string | null {
  if (!domain || /[\s/\\?#@:%[\]]/.test(domain)) return null;
  try {
    return new URL(`http://${domain}`).hostname;
  } catch {
    return null;
  }
}

/** `local@domain` with the domain in ASCII form, or null. */
function comparableEmail(email: string): string | null {
  const at = email.lastIndexOf("@");
  if (at <= 0) return null;
  const domain = asciiDomain(email.slice(at + 1));
  return domain && `${email.slice(0, at)}@${domain}`;
}

const entries = (list: string | undefined): string[] =>
  (list ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter(Boolean);

/** Whether a new user with this provider-verified email may sign up. Both lists unset or empty: open. Otherwise
 *  the email must be in ALLOWED_EMAILS, or its domain must equal an ALLOWED_EMAIL_DOMAINS entry exactly. */
export function signUpAllowed(env: Env, email: string): boolean {
  const domains = entries(env.ALLOWED_EMAIL_DOMAINS);
  const emails = entries(env.ALLOWED_EMAILS);
  if (domains.length === 0 && emails.length === 0) return true;
  const candidate = comparableEmail(normaliseEmail(email));
  if (!candidate) return false;
  const domain = candidate.slice(candidate.lastIndexOf("@") + 1);
  return domains.some((d) => asciiDomain(d) === domain) || emails.some((e) => comparableEmail(e) === candidate);
}

// ---- provider identities -------------------------------------------------------------------------------------

/** Google: the id_token from the token response. It came straight from Google's token endpoint over TLS, so it
 *  is not signature-checked (OIDC Core 3.1.3.7, step 6); iss, aud and exp are still checked, offline. */
async function googleIdentity(c: C, client: Google, code: string, verifier: string): Promise<Identity | SignInError> {
  let idToken: string;
  try {
    idToken = (await client.validateAuthorizationCode(code, verifier)).idToken();
  } catch {
    return "oauth_failed";
  }
  let claims: Record<string, unknown>;
  try {
    claims = decodeIdToken(idToken) as Record<string, unknown>;
  } catch {
    return "invalid_id_token";
  }
  const { iss, aud, exp, sub, email } = claims;
  if (
    typeof iss !== "string" ||
    !GOOGLE_ISSUERS.has(iss) ||
    aud !== c.env.GOOGLE_CLIENT_ID ||
    typeof exp !== "number" ||
    exp * 1000 <= Date.now() ||
    typeof sub !== "string" ||
    !sub ||
    typeof email !== "string" ||
    !normaliseEmail(email)
  ) {
    return "invalid_id_token";
  }
  return {
    accountId: sub,
    email: normaliseEmail(email),
    emailVerified: claims.email_verified === true,
    name: typeof claims.name === "string" ? claims.name : null,
    image: typeof claims.picture === "string" ? claims.picture : null,
  };
}

type GithubUser = { id: number; login?: string; name?: string | null; avatar_url?: string | null };
type GithubEmail = { email?: unknown; primary?: unknown; verified?: unknown };

/** GitHub: /user and /user/emails in parallel. Only the primary email counts, with its own verified flag. */
async function githubIdentity(client: GitHub, code: string): Promise<Identity | SignInError> {
  try {
    const accessToken = (await client.validateAuthorizationCode(code)).accessToken();
    const headers = {
      authorization: `Bearer ${accessToken}`,
      accept: "application/vnd.github+json",
      "user-agent": "filigree",
    };
    const [userRes, emailsRes] = await Promise.all([
      fetch("https://api.github.com/user", { headers }),
      fetch("https://api.github.com/user/emails", { headers }),
    ]);
    if (!userRes.ok || !emailsRes.ok) return "oauth_failed";
    const [user, emails] = (await Promise.all([userRes.json(), emailsRes.json()])) as [GithubUser, unknown];
    if (typeof user?.id !== "number" || !Array.isArray(emails)) return "oauth_failed";
    const primary = (emails as GithubEmail[]).find((e) => e?.primary === true);
    const email = typeof primary?.email === "string" ? normaliseEmail(primary.email) || null : null;
    return {
      accountId: String(user.id),
      email,
      emailVerified: email !== null && primary?.verified === true,
      name: user.name ?? user.login ?? null,
      image: user.avatar_url ?? null,
    };
  } catch {
    return "oauth_failed";
  }
}

// ---- refusal page --------------------------------------------------------------------------------------------

const NOT_VERIFIED = "Verify your primary email on GitHub, or sign in with Google.";
const MESSAGES: Record<SignInError, string> = {
  state_mismatch: "This sign-in link expired or was opened in another browser. Please start again.",
  oauth_failed: "The sign-in provider did not complete the sign-in. Please try again.",
  invalid_id_token: "Google's sign-in answer could not be checked. Please try again.",
  account_not_linked: NOT_VERIFIED,
  email_not_verified: NOT_VERIFIED,
  signup_not_allowed: "Sign-up on this Filigree is limited. Ask a workspace admin for an invite link.",
  sign_in_failed: "Sign-in failed. Please try again.",
};

/** A small friendly page; the code is in `data-error` on the root element. Never shows the allowlist. */
function refuse(c: C, code: SignInError): Response {
  return c.html(
    `<!doctype html>
<html lang="en" data-error="${code}">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Sign-in failed · Filigree</title>
<style>body{font:16px/1.5 system-ui,sans-serif;margin:0;display:grid;place-items:center;min-height:100vh;background:#fafafa;color:#18181b}main{max-width:28rem;padding:1.5rem}h1{font-size:1.25rem;margin:0 0 .5rem}a{color:#2563eb}@media (prefers-color-scheme:dark){body{background:#18181b;color:#f4f4f5}a{color:#93c5fd}}</style></head>
<body><main><h1>We couldn't sign you in</h1><p>${MESSAGES[code]}</p><p><a href="/sign-in">Back to sign-in</a></p></main></body>
</html>`,
    400,
  );
}

// ---- routes --------------------------------------------------------------------------------------------------

function clearStateCookie(c: C): void {
  setCookie(c, STATE_COOKIE, "", { httpOnly: true, secure: true, sameSite: "Lax", path: "/", maxAge: 0 });
}

/** The (account, user) lookup: the account by (provider, account id) first, else the user by email. */
const LOOKUP_SQL =
  "SELECT u.id AS userId, u.email_verified AS emailVerified, 1 AS linked FROM account a JOIN user u ON u.id = a.user_id WHERE a.provider_id = ?1 AND a.account_id = ?2 " +
  "UNION ALL SELECT id, email_verified, 0 FROM user WHERE email = ?3 ORDER BY linked DESC LIMIT 1";

async function callback(c: C, provider: Provider): Promise<Response> {
  // The state cookie is single-use: cleared on every outcome.
  const stateCookie = getCookie(c, STATE_COOKIE);
  clearStateCookie(c);
  c.header("cache-control", "no-store");
  c.header("referrer-policy", "no-referrer");

  const google = provider === "google" ? googleClient(c) : null;
  const github = provider === "github" ? githubClient(c) : null;
  if (!google && !github) return c.notFound();

  // 1. state
  const [cookieProvider, cookieState, verifier] = (stateCookie ?? "").split(".");
  const state = c.req.query("state");
  if (!cookieState || !state || cookieState !== state || cookieProvider !== provider || (google && !verifier)) {
    return refuse(c, "state_mismatch");
  }

  // 2–3. code exchange and identity
  const code = c.req.query("code");
  if (c.req.query("error") !== undefined || !code) return refuse(c, "oauth_failed");
  const id = google ? await googleIdentity(c, google, code, verifier!) : await githubIdentity(github!, code);
  if (typeof id === "string") return refuse(c, id);

  // 4. one D1 read
  const db = c.env.DB;
  const now = Date.now();
  let found: { userId: string; emailVerified: number; linked: number } | null;
  try {
    found = await db
      .prepare(LOOKUP_SQL)
      .bind(provider, id.accountId, id.email)
      .first<{ userId: string; emailVerified: number; linked: number }>();
  } catch {
    return refuse(c, "sign_in_failed");
  }

  // 5. the linking rule
  const writes: D1PreparedStatement[] = [];
  const insertAccount = (userId: string) =>
    db
      .prepare("INSERT INTO account (id, user_id, provider_id, account_id, created_at) VALUES (?, ?, ?, ?, ?)")
      .bind(crypto.randomUUID(), userId, provider, id.accountId, now);
  let userId: string;
  if (found?.linked) {
    userId = found.userId; // rule 1: an existing (provider, account id) signs in
  } else if (found) {
    // rule 2: link to the user with this email only when both sides say it is verified
    if (!id.emailVerified || found.emailVerified !== 1) return refuse(c, "account_not_linked");
    userId = found.userId;
    writes.push(insertAccount(userId));
  } else {
    // rule 3: a new user only from a provider-verified email on the allowlist
    if (!id.emailVerified || id.email === null) return refuse(c, "email_not_verified");
    if (!signUpAllowed(c.env, id.email)) return refuse(c, "signup_not_allowed");
    userId = crypto.randomUUID();
    writes.push(
      db
        .prepare(
          "INSERT INTO user (id, name, email, email_verified, image, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?)",
        )
        .bind(userId, id.name, id.email, id.image, now, now),
      insertAccount(userId),
    );
  }

  // 6. one batched write
  const session = await createSession(db, userId, now);
  writes.push(session.statement);
  try {
    await db.batch(writes);
  } catch {
    return refuse(c, "sign_in_failed"); // e.g. two first sign-ups racing on the unique email
  }

  // 7. session cookie
  setSessionCookie(c, session.token);
  return c.redirect("/", 302);
}

export const authRoutes = new Hono<{ Bindings: Env }>();

authRoutes.get("/providers", (c) => c.json({ providers: configuredProviders(c.env) }));

authRoutes.post("/sign-out", async (c) => {
  const token = sessionToken(c);
  if (token) await deleteSession(c.env.DB, token);
  clearSessionCookie(c);
  return c.json({ ok: true });
});

// Constrained to the known providers, so /providers and /sign-out never match, whatever the order.
authRoutes.get("/:provider{google|github}", (c) => {
  const provider = c.req.param("provider") as Provider;
  const state = generateState();
  let url: URL;
  let verifier = "";
  if (provider === "google") {
    const client = googleClient(c);
    if (!client) return c.notFound();
    verifier = generateCodeVerifier();
    url = client.createAuthorizationURL(state, verifier, ["openid", "email", "profile"]);
  } else {
    const client = githubClient(c);
    if (!client) return c.notFound();
    url = client.createAuthorizationURL(state, ["user:email"]);
  }
  // Without the account picker, someone who signed out of Filigree on a shared machine is signed straight back
  // in to the previous provider account.
  url.searchParams.set("prompt", "select_account");
  setCookie(c, STATE_COOKIE, `${provider}.${state}.${verifier}`, {
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
    path: "/",
    maxAge: STATE_TTL_S,
  });
  return c.redirect(url.href, 302);
});

authRoutes.get("/callback/:provider{google|github}", (c) => callback(c, c.req.param("provider") as Provider));
