// Google and GitHub sign-in (decision 0005): our own authorization-code flows (providers.ts) and our own code
// for users, accounts and linking. The callback keeps the measured shape of spikes/auth/src/raw-auth.ts: the
// provider's own requests, one D1 read and one batched D1 write. No JWKS fetch and no other round trip.
// An invite link (Task 2.2) rides along in the state cookie and can admit a sign-up past the allowlist, and so does
// `next=authorize` (Task 3.9), which returns the user to an MCP agent's consent page after sign-in.
import { Hono, type Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import type { Env } from "../env";
import {
  githubAuthorizationUrl,
  githubIdentity,
  googleAuthorizationUrl,
  googleIdentity,
  randomToken,
  type Credentials,
  type Provider,
} from "./providers";
import { forEachHost } from "../workspace/cross-project";
import { clearCarry, takeCarriedAuthorize } from "../oauth/carry";
import { inviteStateColumns, inviteStatus, type InviteState } from "../db/invites";
import { clearSessionCookie, createSession, deleteSession, sessionToken, setSessionCookie, sha256, TOKEN_SHAPE } from "./session";

export type { Provider } from "./providers";
const PROVIDERS: readonly Provider[] = ["google", "github"];

const STATE_COOKIE = "__Host-filigree_oauth";
const STATE_TTL_S = 10 * 60;
/** The one `next` the sign-in routes take: return to an agent's consent page (oauth/carry.ts). */
const NEXT_AUTHORIZE = "authorize";

export type SignInError =
  | "state_mismatch"
  | "oauth_failed"
  | "invalid_id_token"
  | "account_not_linked"
  | "email_not_verified"
  | "signup_not_allowed"
  | "sign_in_failed";

type C = Context<{ Bindings: Env }>;

// ---- configuration -------------------------------------------------------------------------------------------

function credentials(env: Env, provider: Provider): Credentials | null {
  const id = provider === "google" ? env.GOOGLE_CLIENT_ID : env.GITHUB_CLIENT_ID;
  const secret = provider === "google" ? env.GOOGLE_CLIENT_SECRET : env.GITHUB_CLIENT_SECRET;
  return id && secret ? { id, secret } : null;
}

/** The providers whose client ID and secret are both set. */
export const configuredProviders = (env: Env): Provider[] => PROVIDERS.filter((p) => credentials(env, p));

const redirectUri = (c: C, provider: Provider) => `${new URL(c.req.url).origin}/api/auth/callback/${provider}`;

// ---- emails and the sign-up allowlist ------------------------------------------------------------------------

/** A–Z to a–z only. Full Unicode lowercasing would fold distinct addresses together (U+212A KELVIN SIGN
 *  lowercases to ASCII "k"), which would let one verified address link onto another. */
const asciiLowercase = (s: string): string => s.replace(/[A-Z]/g, (ch) => ch.toLowerCase());

/** The domain's ASCII (punycode) form, lowercased, or null when it is not a plain host name. Characters a URL
 *  parser would treat as a delimiter or decode are refused first, so the parse cannot cut or rewrite it. */
function asciiDomain(domain: string): string | null {
  if (!domain || /[\s/\\?#@:%[\]]/.test(domain)) return null;
  try {
    return new URL(`http://${domain}`).hostname;
  } catch {
    return null;
  }
}

/** The one email form used for storage, lookup and the allowlist: trimmed, the local part ASCII-lowercased and
 *  otherwise untouched, the domain (after the last "@") in ASCII form. Null when there is no usable domain. */
export function normaliseEmail(email: string): string | null {
  const trimmed = email.trim();
  const at = trimmed.lastIndexOf("@");
  if (at <= 0) return null;
  const domain = asciiDomain(trimmed.slice(at + 1));
  return domain && `${asciiLowercase(trimmed.slice(0, at))}@${domain}`;
}

const entries = (list: string | undefined): string[] =>
  (list ?? "")
    .split(",")
    .map((e) => e.trim())
    .filter(Boolean);

/** Whether a new user with this provider-verified email may sign up. Both lists unset or empty: open. Otherwise
 *  the email must be in ALLOWED_EMAILS, or its domain must equal an ALLOWED_EMAIL_DOMAINS entry exactly. An
 *  entry that does not normalise never matches, and still counts, so the list fails closed. */
export function signUpAllowed(env: Env, email: string): boolean {
  const domains = entries(env.ALLOWED_EMAIL_DOMAINS);
  const emails = entries(env.ALLOWED_EMAILS);
  if (domains.length === 0 && emails.length === 0) return true;
  const candidate = normaliseEmail(email);
  if (!candidate) return false;
  const domain = candidate.slice(candidate.lastIndexOf("@") + 1);
  return domains.some((d) => asciiDomain(d) === domain) || emails.some((e) => normaliseEmail(e) === candidate);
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

/**
 * The refusal page's styles: the token values from DESIGN.md (apps/web/src/index.css holds them),
 * repeated here because the Worker renders this page outside the web app's stylesheet; keep the two in
 * step. Page ground, the 4px double rule across the top, a hairline card, ink text, a blue link, and a
 * dark set. The font is Source Sans 3 if the system has it, else the system stack: the page fetches no
 * font file and uses no font CDN.
 */
const REFUSE_CSS =
  "body{font:16px/1.5 \"Source Sans 3 Variable\",\"Source Sans 3\",system-ui,-apple-system,\"Segoe UI\",Roboto,sans-serif;margin:0;display:flex;flex-direction:column;min-height:100vh;background:#fafaf6;color:#1e1e1c;-webkit-font-smoothing:antialiased}" +
  ".page{flex:1;display:grid;place-items:center;padding:1rem}main{box-sizing:border-box;width:100%;max-width:24rem;background:#fff;border:1px solid rgb(30 30 28/.12);border-radius:3px}" +
  ".neat{height:4px;box-sizing:border-box;border-block:1px solid rgb(30 30 28/.5)}.body{padding:2rem}" +
  "h1{font-size:1.5rem;line-height:1.875rem;font-weight:700;margin:0 0 .5rem}p{margin:0 0 .75rem;color:#686864}p:last-child{margin:0}" +
  "a{color:#24699f;font-weight:600;text-decoration:underline;text-decoration-thickness:1px;text-underline-offset:2px}a:focus-visible{outline:2px solid #2b7bb9;outline-offset:2px;border-radius:2px}" +
  "@media (prefers-color-scheme:dark){body{background:#15181b;color:#ecece6}main{background:#1c2024;border-color:rgb(236 236 230/.12)}.neat{border-color:rgb(236 236 230/.5)}p{color:#a3a6a4}a{color:#5aa3db}a:focus-visible{outline-color:#5aa3db}}";

/** A small friendly page; the code is in `data-error` on the root element. Never shows the allowlist. */
function refuse(c: C, code: SignInError): Response {
  return c.html(
    `<!doctype html>
<html lang="en" data-error="${code}">
<head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Sign-in failed · Filigree</title>
<style>${REFUSE_CSS}</style></head>
<body><div class="neat"></div><div class="page"><main><div class="body"><h1>We couldn't sign you in</h1><p>${MESSAGES[code]}</p><p><a href="/sign-in">Back to sign-in</a></p></div></main></div></body>
</html>`,
    400,
  );
}

// ---- routes --------------------------------------------------------------------------------------------------

function clearStateCookie(c: C): void {
  setCookie(c, STATE_COOKIE, "", { httpOnly: true, secure: true, sameSite: "Lax", path: "/", maxAge: 0 });
}

/** The CHECK on `invites` a bypass sign-up fails when another took the last slot first (db/schema.ts). */
const SIGNUPS_CHECK = /CHECK constraint failed: invites_signups_max\b/;

/** The (account, user) lookup: the account by (provider, account id) first, else the user by email. */
const LOOKUP_SQL =
  "SELECT u.id AS userId, u.email AS userEmail, u.email_verified AS emailVerified, 1 AS linked, " +
  "EXISTS(SELECT 1 FROM workspace_memberships wm WHERE wm.user_id = u.id) AS hasWorkspace " +
  "FROM account a JOIN user u ON u.id = a.user_id WHERE a.provider_id = ?1 AND a.account_id = ?2 " +
  "UNION ALL SELECT id, email, email_verified, 0, " +
  "EXISTS(SELECT 1 FROM workspace_memberships wm WHERE wm.user_id = user.id) " +
  "FROM user WHERE email = ?3 ORDER BY linked DESC LIMIT 1";

/**
 * `LOOKUP_SQL` with the invite by its hash (`?4`) folded into the same statement, for a sign-in that carries an
 * invite token: always one row, whose lookup columns are null when no account or user matched and whose invite
 * columns are null when no invite has that hash. One statement read like the plain lookup, so a sign-in with an
 * invite makes the same D1 round trip as one without (task invite-cpu; it was a `DB.batch` of two SELECTs).
 */
const LOOKUP_WITH_INVITE_SQL =
  `SELECT f.userId, f.userEmail, f.emailVerified, f.linked, f.hasWorkspace, i.id AS inviteId, ${inviteStateColumns("i.")} FROM (SELECT 1) AS one ` +
  `LEFT JOIN (${LOOKUP_SQL}) AS f ON 1 LEFT JOIN invites i ON i.token_hash = ?4`;

async function callback(c: C, provider: Provider): Promise<Response> {
  // The state cookie is single-use: cleared on every outcome.
  const stateCookie = getCookie(c, STATE_COOKIE);
  clearStateCookie(c);
  c.header("cache-control", "no-store");
  c.header("referrer-policy", "no-referrer");

  const cred = credentials(c.env, provider);
  if (!cred) return c.notFound();

  // 1. state (and the invite token, validated again: the cookie is ours, but cheap to check)
  const [cookieProvider, cookieState, verifier, cookieInvite, cookieNext] = (stateCookie ?? "").split(".");
  const inviteToken = cookieInvite !== undefined && TOKEN_SHAPE.test(cookieInvite) ? cookieInvite : null;
  const nextAuthorize = cookieNext === NEXT_AUTHORIZE;
  const state = c.req.query("state");
  if (!cookieState || !state || cookieState !== state || cookieProvider !== provider) return refuse(c, "state_mismatch");
  if (provider === "google" && !verifier) return refuse(c, "state_mismatch");

  // 2–3. code exchange and identity
  const code = c.req.query("code");
  if (c.req.query("error") !== undefined || !code) return refuse(c, "oauth_failed");
  const uri = redirectUri(c, provider);
  const id =
    provider === "google" ? await googleIdentity(cred, uri, code, verifier!) : await githubIdentity(cred, uri, code);
  if (typeof id === "string") return refuse(c, id);
  const email = id.email === null ? null : normaliseEmail(id.email);
  const emailVerified = id.emailVerified && email !== null;

  // 4. one D1 read: with an invite, the invite lookup is part of the same statement
  const db = c.env.DB;
  const now = Date.now();
  type Found = { userId: string; userEmail: string; emailVerified: number; linked: number; hasWorkspace: number };
  let found: Found | null;
  let invite: (InviteState & { id: string }) | null = null;
  try {
    if (inviteToken === null) {
      found = await db.prepare(LOOKUP_SQL).bind(provider, id.accountId, email).first<Found>();
    } else {
      type Row = { [K in keyof Found]: Found[K] | null } & { inviteId: string | null } & InviteState;
      const row = await db
        .prepare(LOOKUP_WITH_INVITE_SQL)
        .bind(provider, id.accountId, email, await sha256(inviteToken))
        .first<Row>();
      found =
        row?.userId == null
          ? null
          : {
              userId: row.userId,
              userEmail: row.userEmail ?? "",
              emailVerified: row.emailVerified ?? 0,
              linked: row.linked ?? 0,
              hasWorkspace: row.hasWorkspace ?? 0,
            };
      if (row?.inviteId != null) {
        const { expires_at, used_count, max_uses, signups, revoked_at } = row;
        invite = { id: row.inviteId, expires_at, used_count, max_uses, signups, revoked_at };
      }
    }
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
    // rule 1: an existing (provider, account id) signs in — when an allowlist is set, accounts with no workspace
    // membership must still be on the allowlist or arriving through a valid invite (blocks accounts created before
    // the allowlist was enabled or removed from every workspace).
    const storedEmail = normaliseEmail(found.userEmail);
    if (
      found.hasWorkspace !== 1 &&
      !(storedEmail !== null && signUpAllowed(c.env, storedEmail)) &&
      !(invite !== null && inviteStatus(invite, now) === "valid")
    ) {
      return refuse(c, "signup_not_allowed");
    }
    userId = found.userId;
  } else if (found) {
    // rule 2: link to the user with this email only when both sides say it is verified
    if (!emailVerified || found.emailVerified !== 1) return refuse(c, "account_not_linked");
    const storedEmail = normaliseEmail(found.userEmail);
    if (
      found.hasWorkspace !== 1 &&
      !(storedEmail !== null && signUpAllowed(c.env, storedEmail)) &&
      !(invite !== null && inviteStatus(invite, now) === "valid")
    ) {
      return refuse(c, "signup_not_allowed");
    }
    userId = found.userId;
    writes.push(insertAccount(userId));
  } else {
    // rule 3: a new user only from a provider-verified email on the allowlist, or (the email still verified
    // first) one a valid invite admits; that sign-up is counted, so a leaked link admits at most max_uses
    if (!emailVerified || email === null) return refuse(c, "email_not_verified");
    if (!signUpAllowed(c.env, email)) {
      if (invite === null || inviteStatus(invite, now) !== "valid") return refuse(c, "signup_not_allowed");
      writes.push(db.prepare("UPDATE invites SET signups = signups + 1 WHERE id = ?").bind(invite.id));
    }
    userId = crypto.randomUUID();
    writes.push(
      db
        .prepare(
          "INSERT INTO user (id, name, email, email_verified, image, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?, ?)",
        )
        .bind(userId, id.name, email, id.image, now, now),
      insertAccount(userId),
    );
  }

  // 6. one batched write
  const session = await createSession(db, userId, now);
  writes.push(session.statement);
  try {
    await db.batch(writes);
  } catch (e) {
    // The invite's last sign-up slot went to another sign-up since the read: D1 rolled the batch back.
    if (SIGNUPS_CHECK.test(String(e))) return refuse(c, "signup_not_allowed");
    return refuse(c, "sign_in_failed"); // e.g. two first sign-ups racing on the unique email
  }

  // 7. session cookie. The marker tells the app to drop the previous user's cached session and local
  // data before it reads them (apps/web/src/lib/session.ts), on any path. With an invite that exists, the
  // user lands on its page; the path is built here from the validated token, never taken from a request.
  setSessionCookie(c, session.token);
  if (invite !== null && inviteToken !== null) {
    // The invite wins over an agent's authorization carried alongside: that carry is dropped, not left to send
    // the next sign-in to a consent page the user has forgotten.
    clearCarry(c);
    return c.redirect(`/invite/${inviteToken}?signed-in=1`, 302);
  }
  // An agent's authorization that sent the user to sign in (Task 3.9): back to its consent page, rebuilt from the
  // carried request's checked fields (oauth/carry.ts). Read from a cookie: no D1 round trip is added.
  const authorize = nextAuthorize ? takeCarriedAuthorize(c) : null;
  return c.redirect(authorize ?? "/?signed-in=1", 302);
}

export const authRoutes = new Hono<{ Bindings: Env }>();

authRoutes.get("/providers", (c) => c.json({ providers: configuredProviders(c.env) }));

/**
 * Deletes the session, then asks each object of the user's workspaces to close that session's sockets
 * (4401), so an open tab stops receiving changes at once. Only this session's: the user's other devices
 * stay signed in. A failed close is logged; the session is gone either way.
 */
authRoutes.post("/sign-out", async (c) => {
  const token = sessionToken(c);
  const ended = token ? await deleteSession(c.env.DB, token) : null;
  clearSessionCookie(c);
  if (ended !== null) {
    const closes = ended.workspaceIds.map((workspaceId) =>
      forEachHost(c.env, workspaceId, (stub) => stub.closeSessionSockets(ended.sessionId)),
    );
    for (const r of await Promise.allSettled(closes)) {
      if (r.status === "rejected") console.error("filigree: closing sockets at sign-out failed", r.reason);
    }
  }
  return c.json({ ok: true });
});

// Constrained to the known providers, so /providers and /sign-out never match, whatever the order.
authRoutes.get("/:provider{google|github}", async (c) => {
  const provider = c.req.param("provider") as Provider;
  const cred = credentials(c.env, provider);
  if (!cred) return c.notFound();
  const state = randomToken();
  const verifier = provider === "google" ? randomToken() : "";
  // An invite token rides along as the cookie's fourth part, only in its own shape (it has no "."); anything
  // else is ignored and sign-in goes on without it. `next=authorize` (an agent's authorization waiting on this
  // sign-in, Task 3.9) rides as the fifth part, the fourth then empty when there is no invite.
  const invite = c.req.query("invite");
  const inviteToken = invite !== undefined && TOKEN_SHAPE.test(invite) ? invite : null;
  const next = c.req.query("next") === NEXT_AUTHORIZE ? `.${inviteToken ?? ""}.${NEXT_AUTHORIZE}` : inviteToken === null ? "" : `.${inviteToken}`;
  const url =
    provider === "google"
      ? await googleAuthorizationUrl(cred, redirectUri(c, provider), state, verifier)
      : githubAuthorizationUrl(cred, redirectUri(c, provider), state);
  setCookie(c, STATE_COOKIE, `${provider}.${state}.${verifier}${next}`, {
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
    path: "/",
    maxAge: STATE_TTL_S,
  });
  return c.redirect(url.href, 302);
});

authRoutes.get("/callback/:provider{google|github}", (c) => callback(c, c.req.param("provider") as Provider));
