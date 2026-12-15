// The authorization request carried through sign-in (Task 3.9). `GET /authorize` without a session stores the
// request it validated in a short-lived cookie (not KV, which would cost a write per attempt) and sends the
// browser to sign in; the sign-in callback, seeing `next=authorize` in its state cookie, sends the browser back
// to `/authorize?…`. That URL is rebuilt from the carried request's fields, each checked again, never taken
// from a request parameter or from the cookie's text (decision 0005); `/authorize` then validates it in full.
import type { Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import type { AuthRequest } from "@cloudflare/workers-oauth-provider";
import { grantedScopes } from "./grants";

export const AUTHORIZE_COOKIE = "__Host-filigree_authorize";
const AUTHORIZE_TTL_S = 10 * 60;
/** The longest carried request: the cookie must stay inside the browser's 4 KB per cookie. */
export const CARRY_MAX = 3000;

/** The fields of an authorization request `/authorize` needs, each in a checked shape. */
export type CarriedRequest = Pick<AuthRequest, "clientId" | "redirectUri" | "scope" | "state" | "codeChallenge" | "resource">;

// The library's client ids are 16 characters of base64url; CIMD (URL client ids) is off.
const CLIENT_ID = /^[A-Za-z0-9_-]{1,64}$/;
// RFC 7636: 43 to 128 unreserved characters.
const CODE_CHALLENGE = /^[A-Za-z0-9._~-]{43,128}$/;
// Visible ASCII and space only (RFC 6749 §4.1.1 leaves `state` opaque; this is what any client sends).
const STATE = /^[\x20-\x7e]{0,512}$/;
const URI_MAX = 2048;

function httpUrl(s: string | null | undefined): string | null {
  if (!s || s.length > URI_MAX) return null;
  try {
    const u = new URL(s);
    return u.protocol === "https:" || u.protocol === "http:" ? s : null;
  } catch {
    return null;
  }
}

/** The request's fields when each has a valid shape; null otherwise. Scopes are those it would be granted. */
export function checkCarried(r: Partial<Record<keyof CarriedRequest, unknown>>): CarriedRequest | null {
  const { clientId, redirectUri, scope, state, codeChallenge, resource } = r;
  if (typeof clientId !== "string" || !CLIENT_ID.test(clientId)) return null;
  if (typeof redirectUri !== "string" || httpUrl(redirectUri) === null) return null;
  if (typeof state !== "string" || !STATE.test(state)) return null;
  if (typeof codeChallenge !== "string" || !CODE_CHALLENGE.test(codeChallenge)) return null;
  if (resource !== undefined && (typeof resource !== "string" || httpUrl(resource) === null)) return null;
  // As granted (`grantedScopes`), so the way back through sign-in never widens a request that named only unknown
  // scopes; a request that named none stays so, and the consent page grants its default.
  const named = Array.isArray(scope) ? scope.filter((s): s is string => typeof s === "string" && s !== "") : [];
  const scopes = named.length === 0 ? [] : grantedScopes(named);
  return { clientId, redirectUri, scope: scopes, state, codeChallenge, ...(resource === undefined ? {} : { resource }) };
}

/** The query string of `/authorize` for a checked request: always the code flow with S256 PKCE. */
export function authorizeQuery(r: CarriedRequest): string {
  const q = new URLSearchParams({ response_type: "code", client_id: r.clientId, redirect_uri: r.redirectUri });
  if (r.scope.length > 0) q.set("scope", r.scope.join(" "));
  if (r.state !== "") q.set("state", r.state);
  q.set("code_challenge", r.codeChallenge!);
  q.set("code_challenge_method", "S256");
  if (typeof r.resource === "string") q.set("resource", r.resource);
  return q.toString();
}

/** Stores a checked request for the way back from sign-in; false when it is too long to carry. */
export function setCarryCookie(c: Context, r: CarriedRequest): boolean {
  const value = authorizeQuery(r);
  if (value.length > CARRY_MAX) return false;
  setCookie(c, AUTHORIZE_COOKIE, value, { httpOnly: true, secure: true, sameSite: "Lax", path: "/", maxAge: AUTHORIZE_TTL_S });
  return true;
}

/** Drops a carried request, if the browser sent one: the sign-in it waited on is over, whichever way it went. */
export function clearCarry(c: Context): void {
  if (getCookie(c, AUTHORIZE_COOKIE) === undefined) return;
  setCookie(c, AUTHORIZE_COOKIE, "", { httpOnly: true, secure: true, sameSite: "Lax", path: "/", maxAge: 0 });
}

/**
 * The `/authorize?…` path to return to after sign-in, rebuilt from the carried request's checked fields, or null
 * when there is none or it does not check. The cookie is single-use: cleared here whatever it held.
 */
export function takeCarriedAuthorize(c: Context): string | null {
  const raw = getCookie(c, AUTHORIZE_COOKIE);
  if (raw === undefined) return null;
  clearCarry(c);
  if (raw.length > CARRY_MAX) return null;
  const q = new URLSearchParams(raw);
  if (q.get("response_type") !== "code" || q.get("code_challenge_method") !== "S256") return null;
  const carried = checkCarried({
    clientId: q.get("client_id"),
    redirectUri: q.get("redirect_uri"),
    scope: (q.get("scope") ?? "").split(" ").filter(Boolean),
    state: q.get("state") ?? "",
    codeChallenge: q.get("code_challenge"),
    resource: q.get("resource") ?? undefined,
  });
  return carried === null ? null : `/authorize?${authorizeQuery(carried)}`;
}
