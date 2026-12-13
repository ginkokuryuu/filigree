// D1 sessions (decision 0005). The cookie holds a random token; D1 stores only its SHA-256. A session lasts
// 7 days from sign-in with no sliding renewal, so reading one never writes. Expired rows are deleted by the
// daily cron (Task 4.2). No IP address or user agent is stored.
import type { Context, MiddlewareHandler } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import type { Env } from "../env";

export type SessionUser = { id: string; name: string | null; email: string; image: string | null };
/** The user's uploaded avatar (Task 2.3): its version (the `v` of its URL) and size in bytes. */
export type UploadedAvatar = { version: number; size: number };
/**
 * `sessionId`: the session row's id (not its token), which tags the session's sync sockets. `avatar`:
 * the user's uploaded avatar, null when there is none (`user.image` is always the provider's picture).
 */
export type SessionVariables = { user: SessionUser; sessionExpiresAt: number; sessionId: string; avatar: UploadedAvatar | null };

export const SESSION_COOKIE = "__Host-filigree_session";
const SESSION_TTL_S = 7 * 24 * 60 * 60;
/** 32 random bytes, base64url without padding: a session token and an invite token alike. */
export const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

export const base64url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes))
    .replace(/=+$/, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");

/** The SHA-256 of a token, base64url: the only form a session or invite token is stored in. */
export const sha256 = async (s: string): Promise<string> =>
  base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));

/** A new random token (`TOKEN_SHAPE`). */
export const newToken = (): string => base64url(crypto.getRandomValues(new Uint8Array(32)));

/** A new session for `userId`. The insert is returned unexecuted so the caller can batch it. */
export async function createSession(
  db: D1Database,
  userId: string,
  now: number,
): Promise<{ statement: D1PreparedStatement; token: string; expiresAt: number }> {
  const token = newToken();
  const expiresAt = now + SESSION_TTL_S * 1000;
  const statement = db
    .prepare("INSERT INTO session (id, token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?)")
    .bind(crypto.randomUUID(), await sha256(token), userId, expiresAt, now);
  return { statement, token, expiresAt };
}

/** A verified user `userId` (email `<userId>@dev.invalid`, created if missing) with a new session. Used by the
 *  test helper `signIn` and the dev-only session endpoint (Task 1.9); never reachable from sign-in. */
export async function createDevSession(db: D1Database, userId: string): Promise<{ token: string }> {
  const now = Date.now();
  const { statement, token } = await createSession(db, userId, now);
  await db.batch([
    db
      .prepare(
        "INSERT INTO user (id, name, email, email_verified, image, created_at, updated_at) VALUES (?, ?, ?, 1, NULL, ?, ?) ON CONFLICT (id) DO NOTHING",
      )
      .bind(userId, userId, `${userId}@dev.invalid`, now, now),
    statement,
  ]);
  return { token };
}

/** A valid session as `validateSession` reads it. */
export type ValidSession = { user: SessionUser; expiresAt: number; sessionId: string; avatar: UploadedAvatar | null };

/**
 * The session lookup, in parts, so a route can read the session and its own rows in one statement
 * (`POST /api/invites/:token/accept`) under exactly the rules `validateSession` applies: the columns
 * `sessionFromRow` reads, the join, and the condition, which binds `?1` to the token's SHA-256 and `?2`
 * to now (an expired session matches nothing).
 */
export const SESSION_COLUMNS =
  "u.id, u.name, u.email, u.image, u.avatar_version AS avatarVersion, u.avatar_size AS avatarSize, s.expires_at AS expiresAt, s.id AS sessionId";
export const SESSION_FROM = "session s JOIN user u ON u.id = s.user_id";
export const SESSION_WHERE = "s.token_hash = ?1 AND s.expires_at > ?2";
export type SessionRow = SessionUser & { avatarVersion: number | null; avatarSize: number | null; expiresAt: number; sessionId: string };

const SESSION_SQL = `SELECT ${SESSION_COLUMNS} FROM ${SESSION_FROM} WHERE ${SESSION_WHERE}`;

/** A row of `SESSION_COLUMNS` as the session. */
export function sessionFromRow(row: SessionRow): ValidSession {
  return {
    user: { id: row.id, name: row.name, email: row.email, image: row.image },
    expiresAt: row.expiresAt,
    sessionId: row.sessionId,
    avatar: row.avatarVersion === null ? null : { version: row.avatarVersion, size: row.avatarSize ?? 0 },
  };
}

/** The session's user, from one query joining `session` and `user`; null when unknown or expired. */
export async function validateSession(db: D1Database, token: string): Promise<ValidSession | null> {
  if (!TOKEN_SHAPE.test(token)) return null;
  const row = await db.prepare(SESSION_SQL).bind(await sha256(token), Date.now()).first<SessionRow>();
  return row ? sessionFromRow(row) : null;
}

/** Most workspaces one user is listed in (`GET /api/me`) and signed out of (sign-out's socket closes). */
export const WORKSPACES_PER_USER_MAX = 200;

/**
 * Deletes the session the token names, if any. Returns its id and the workspaces its user belongs to,
 * at most `WORKSPACES_PER_USER_MAX` (read by the same statement), so sign-out can close that session's
 * sockets with a bounded number of RPCs; null when there was none.
 */
export async function deleteSession(db: D1Database, token: string): Promise<{ sessionId: string; workspaceIds: string[] } | null> {
  if (!TOKEN_SHAPE.test(token)) return null;
  const row = await db
    .prepare(
      "DELETE FROM session WHERE token_hash = ? RETURNING id, (SELECT json_group_array(workspace_id) FROM (SELECT workspace_id FROM workspace_memberships WHERE user_id = session.user_id ORDER BY workspace_id LIMIT ?)) AS workspaceIds",
    )
    .bind(await sha256(token), WORKSPACES_PER_USER_MAX)
    .first<{ id: string; workspaceIds: string }>();
  return row ? { sessionId: row.id, workspaceIds: JSON.parse(row.workspaceIds) as string[] } : null;
}

export function setSessionCookie(c: Context, token: string): void {
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    secure: true,
    sameSite: "Lax",
    path: "/",
    maxAge: SESSION_TTL_S,
  });
}

export function clearSessionCookie(c: Context): void {
  setCookie(c, SESSION_COOKIE, "", { httpOnly: true, secure: true, sameSite: "Lax", path: "/", maxAge: 0 });
}

export const sessionToken = (c: Context): string | undefined => getCookie(c, SESSION_COOKIE);

/** 401 `{ error: "unauthenticated" }` unless the request carries a valid session; sets `user`,
 *  `sessionExpiresAt` and `sessionId` otherwise. */
export const requireSession: MiddlewareHandler<{ Bindings: Env; Variables: SessionVariables }> = async (c, next) => {
  const token = sessionToken(c);
  const session = token ? await validateSession(c.env.DB, token) : null;
  if (!session) return c.json({ error: "unauthenticated" }, 401);
  c.set("user", session.user);
  c.set("sessionExpiresAt", session.expiresAt);
  c.set("sessionId", session.sessionId);
  c.set("avatar", session.avatar);
  await next();
};
