// Google and GitHub authorization-code flows, WebCrypto and fetch only. Replaces Arctic (deprecated upstream on
// 2026-07-29, user ruling 2026-12-12) and makes the same requests it made, so the measured CPU shape holds:
// Google's token request; GitHub's token request, then /user and /user/emails in parallel.
import { base64url } from "./session";

export type Provider = "google" | "github";
export type Credentials = { id: string; secret: string };
export type ProviderError = "oauth_failed" | "invalid_id_token";

/** What the provider says about the person signing in. `email` is as the provider sent it (not normalised);
 *  null when GitHub has no primary email. */
export type ProviderIdentity = {
  accountId: string;
  email: string | null;
  emailVerified: boolean;
  name: string | null;
  image: string | null;
};

const GOOGLE_AUTHORIZE = "https://accounts.google.com/o/oauth2/v2/auth";
const GOOGLE_TOKEN = "https://oauth2.googleapis.com/token";
const GOOGLE_ISSUERS = new Set(["https://accounts.google.com", "accounts.google.com"]);
const GITHUB_AUTHORIZE = "https://github.com/login/oauth/authorize";
const GITHUB_TOKEN = "https://github.com/login/oauth/access_token";
const GITHUB_API = "https://api.github.com";

/** 32 random bytes, base64url: an OAuth state or a PKCE code verifier. */
export const randomToken = (): string => base64url(crypto.getRandomValues(new Uint8Array(32)));

/** The PKCE S256 code challenge: base64url(SHA-256(verifier)). */
export async function s256(verifier: string): Promise<string> {
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
}

function authorizationUrl(endpoint: string, params: Record<string, string>): URL {
  const url = new URL(endpoint);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  // Without the account picker, someone who signed out of Filigree on a shared machine is signed straight back
  // in to the previous provider account.
  url.searchParams.set("prompt", "select_account");
  return url;
}

export async function googleAuthorizationUrl(
  cred: Credentials,
  redirectUri: string,
  state: string,
  verifier: string,
): Promise<URL> {
  return authorizationUrl(GOOGLE_AUTHORIZE, {
    response_type: "code",
    client_id: cred.id,
    redirect_uri: redirectUri,
    state,
    scope: "openid email profile",
    code_challenge_method: "S256",
    code_challenge: await s256(verifier),
  });
}

export function githubAuthorizationUrl(cred: Credentials, redirectUri: string, state: string): URL {
  return authorizationUrl(GITHUB_AUTHORIZE, {
    response_type: "code",
    client_id: cred.id,
    redirect_uri: redirectUri,
    state,
    scope: "user:email",
  });
}

/** The token request: a form POST, client credentials in HTTP Basic auth (RFC 6749 2.3.1), JSON answer. Null
 *  when the request fails, the status is not 200, the body is not a JSON object, or it carries `error` (GitHub
 *  reports a bad code with status 200 and an `error` field). */
async function tokenRequest(
  endpoint: string,
  cred: Credentials,
  params: Record<string, string>,
): Promise<Record<string, unknown> | null> {
  const basic = btoa(`${encodeURIComponent(cred.id)}:${encodeURIComponent(cred.secret)}`);
  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: {
        authorization: `Basic ${basic}`,
        "content-type": "application/x-www-form-urlencoded",
        accept: "application/json",
        "user-agent": "filigree",
      },
      body: new URLSearchParams({ grant_type: "authorization_code", ...params }).toString(),
    });
    if (res.status !== 200) {
      await res.body?.cancel();
      return null;
    }
    const data: unknown = await res.json();
    if (typeof data !== "object" || data === null || Array.isArray(data) || "error" in data) return null;
    return data as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** A JWT's payload as a JSON object, or null when the token is malformed. No signature check. */
export function decodeJwtPayload(jwt: string): Record<string, unknown> | null {
  const parts = jwt.split(".");
  if (parts.length !== 3 || !parts[1]) return null;
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const bytes = Uint8Array.from(atob(b64.padEnd(b64.length + ((4 - (b64.length % 4)) % 4), "=")), (ch) =>
      ch.charCodeAt(0),
    );
    const payload: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(bytes));
    return typeof payload === "object" && payload !== null && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Google: the id_token from the token response. It came straight from Google's token endpoint over TLS, so it
 *  is not signature-checked and no JWKS is fetched (OIDC Core 3.1.3.7, step 6). iss, aud and exp are still
 *  checked, offline. A missing or malformed id_token, or one without `sub` or `email`, is `invalid_id_token`. */
export async function googleIdentity(
  cred: Credentials,
  redirectUri: string,
  code: string,
  verifier: string,
): Promise<ProviderIdentity | ProviderError> {
  const tokens = await tokenRequest(GOOGLE_TOKEN, cred, { code, code_verifier: verifier, redirect_uri: redirectUri });
  if (!tokens) return "oauth_failed";
  const claims = typeof tokens.id_token === "string" ? decodeJwtPayload(tokens.id_token) : null;
  if (!claims) return "invalid_id_token";
  const { iss, aud, exp, sub, email } = claims;
  if (
    typeof iss !== "string" ||
    !GOOGLE_ISSUERS.has(iss) ||
    aud !== cred.id ||
    typeof exp !== "number" ||
    exp * 1000 <= Date.now() ||
    typeof sub !== "string" ||
    !sub ||
    typeof email !== "string" ||
    !email
  ) {
    return "invalid_id_token";
  }
  return {
    accountId: sub,
    email,
    emailVerified: claims.email_verified === true,
    name: typeof claims.name === "string" ? claims.name : null,
    image: typeof claims.picture === "string" ? claims.picture : null,
  };
}

type GithubUser = { id?: unknown; login?: unknown; name?: unknown; avatar_url?: unknown };
type GithubEmail = { email?: unknown; primary?: unknown; verified?: unknown };
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

/** GitHub: the token exchange, then /user and /user/emails in parallel. Only the primary email counts, with its
 *  own verified flag; there is no fallback to another address. */
export async function githubIdentity(
  cred: Credentials,
  redirectUri: string,
  code: string,
): Promise<ProviderIdentity | ProviderError> {
  const tokens = await tokenRequest(GITHUB_TOKEN, cred, { code, redirect_uri: redirectUri });
  const accessToken = str(tokens?.access_token);
  if (!accessToken) return "oauth_failed";
  const headers = {
    authorization: `Bearer ${accessToken}`,
    accept: "application/vnd.github+json",
    "user-agent": "filigree",
    "x-github-api-version": "2022-11-28",
  };
  try {
    const [userRes, emailsRes] = await Promise.all([
      fetch(`${GITHUB_API}/user`, { headers }),
      fetch(`${GITHUB_API}/user/emails`, { headers }),
    ]);
    if (!userRes.ok || !emailsRes.ok) {
      await Promise.all([userRes.body?.cancel(), emailsRes.body?.cancel()]);
      return "oauth_failed";
    }
    const [user, emails] = (await Promise.all([userRes.json(), emailsRes.json()])) as [GithubUser | null, unknown];
    if (typeof user?.id !== "number" || !Array.isArray(emails)) return "oauth_failed";
    const primary = (emails as (GithubEmail | null)[]).find((e) => e?.primary === true);
    const email = str(primary?.email);
    return {
      accountId: String(user.id),
      email,
      emailVerified: email !== null && primary?.verified === true,
      name: str(user.name) ?? str(user.login),
      image: str(user.avatar_url),
    };
  } catch {
    return "oauth_failed";
  }
}
