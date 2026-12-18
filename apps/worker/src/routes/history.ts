// On-demand issue history (Task 4.1):
//   GET /api/w/:workspaceId/issues/:key/history?commentsCursor=&activityCursor=
// Returns the issue in domain shape, its label IDs, its live attachments, and one page (50 each, newest first)
// of its comments and activity. Used both to load older comments and activity for an active issue (activity is
// omitted from snapshots, comments capped at 20) and to open an archived or old (>180d) issue not held in the
// local store. Cursors are opaque base64url JSON; a malformed cursor answers 400 `bad_cursor`.
import { Hono } from "hono";
import { requireSession, type SessionVariables } from "../auth/session";
import type { Env } from "../env";
import { issueHistory } from "../workspace/cross-project";
import type { EntryCursor } from "../workspace/reads";
import { requireExpectedUser, requireProtocol, requireWorkspaceMembership } from "./sync";

type HistoryRoute = { Bindings: Env; Variables: SessionVariables };

export const historyRoutes = new Hono<HistoryRoute>();

const CURSOR_MAX_LENGTH = 512;

export function encodeEntryCursor(c: EntryCursor): string {
  const bytes = new TextEncoder().encode(JSON.stringify({ c: c.createdAt, i: c.id }));
  return btoa(String.fromCharCode(...bytes)).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

export function decodeEntryCursor(raw: string): EntryCursor | null {
  if (raw.length === 0 || raw.length > CURSOR_MAX_LENGTH || !/^[A-Za-z0-9_-]+$/.test(raw)) return null;
  try {
    const bin = atob(raw.replaceAll("-", "+").replaceAll("_", "/"));
    const parsed = JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (ch) => ch.charCodeAt(0)))) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const { c, i } = parsed as { c?: unknown; i?: unknown };
    if (typeof c !== "number" || !Number.isSafeInteger(c) || c < 0) return null;
    if (typeof i !== "string" || i.length === 0 || i.length > 128) return null;
    return { createdAt: c, id: i };
  } catch {
    return null;
  }
}

historyRoutes.get("/:workspaceId/issues/:key/history", requireProtocol, requireSession, requireExpectedUser, requireWorkspaceMembership, async (c) => {
  const rawComments = c.req.query("commentsCursor");
  const rawActivity = c.req.query("activityCursor");
  const commentsCursor = rawComments ? decodeEntryCursor(rawComments) : null;
  if (rawComments && commentsCursor === null) return c.json({ error: "bad_cursor" }, 400);
  const activityCursor = rawActivity ? decodeEntryCursor(rawActivity) : null;
  if (rawActivity && activityCursor === null) return c.json({ error: "bad_cursor" }, 400);

  const result = await issueHistory(c.env, c.req.param("workspaceId"), c.get("user").id, c.req.param("key"), {
    comments: commentsCursor,
    activity: activityCursor,
  });
  if ("error" in result) {
    return c.json({ error: result.error, message: result.message }, result.error === "invalid" ? 400 : 404);
  }
  return c.json({
    issue: result.issue,
    key: result.key,
    labelIds: result.labelIds,
    attachments: result.attachments,
    comments: {
      items: result.comments.items,
      nextCursor: result.comments.next === null ? null : encodeEntryCursor(result.comments.next),
    },
    activity: {
      items: result.activity.items,
      nextCursor: result.activity.next === null ? null : encodeEntryCursor(result.activity.next),
    },
  });
});
