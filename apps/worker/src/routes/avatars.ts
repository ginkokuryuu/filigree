// Uploaded avatars through the R2 binding (Task 2.3, decision 0006): the same path as an attachment.
//
// PUT /api/me/avatar: the raw image with `Content-Length`; images only (PNG, JPEG, GIF, WebP), the same
// caps, one object per user at `avatars/<userId>`, overwritten. Sets `user.avatar_version` (the upload
// time, the `v` of its URL) and `user.avatar_size` in D1; stored bytes move by the new size minus the old.
//
// GET /api/avatars/:userId?v=<avatar_version>: to signed-in users who share a workspace with that user
// (one D1 read; anyone else, and any other `v`, gets 404), one Class B operation counted (503 at the cap,
// and the client falls back to the provider image), then the bytes with the download headers: inline and
// immutable, since a new avatar has a new `v`. Requests: 1 Worker, 1 D1 read, 1 object (`countRead`).
//
// The provider's picture (`user.image`) is never overwritten. `members.image` stays a copy made at join
// time (`profileImage`), so a new avatar does not reach workspaces the user already belongs to.
import { AVATAR_TYPES } from "@filigree/domain";
import { Hono } from "hono";
import { requireSession, type SessionUser, type SessionVariables, type UploadedAvatar } from "../auth/session";
import { downloadHeaders } from "../attachments/headers";
import { attachmentLimits, attachmentsEnabled, avatarKey } from "../config/attachments";
import type { Env } from "../env";
import type { QuotaVerdict } from "../quota/object";
import { quotaStub } from "../quota/stub";
import { limitResponse, receiveFile, releaser, requireFiles, storeFile } from "./attachments";

type AvatarRoute = { Bindings: Env; Variables: SessionVariables };

export const avatarRoutes = new Hono<AvatarRoute>();

/** The URL of a user's uploaded avatar, version `version`. */
export function avatarUrl(userId: string, version: number): string {
  return `/api/avatars/${encodeURIComponent(userId)}?v=${version}`;
}

/**
 * The picture to show for the user: their uploaded avatar while R2 is on, else the provider's. What
 * `GET /api/me` reports, and what a workspace copies into `members.image` when they join it.
 */
export function profileImage(env: { FILES?: R2Bucket }, user: SessionUser, avatar: UploadedAvatar | null): string | null {
  return avatar !== null && attachmentsEnabled(env) ? avatarUrl(user.id, avatar.version) : user.image;
}

avatarRoutes.put("/me/avatar", requireFiles, requireSession, async (c) => {
  const user = c.get("user");
  const previous = c.get("avatar");
  const limits = attachmentLimits(c.env);
  const received = await receiveFile(c, limits, AVATAR_TYPES);
  if (!received.ok) return received.response;
  const file = received.file;

  // The new size minus the old: the old object is overwritten.
  let verdict: QuotaVerdict;
  try {
    verdict = await quotaStub(c.env).reserve(user.id, file.length, limits, previous?.size ?? 0);
  } catch (e) {
    console.error("filigree: reserving an avatar upload failed", e);
    await file.rest?.cancel().catch(() => {});
    return c.json({ error: "quota_unavailable" }, 503);
  }
  if (!verdict.ok) {
    await file.rest?.cancel().catch(() => {});
    return limitResponse(c, verdict);
  }

  // On a failed put the key is deleted, old avatar included, so the D1 row is cleared to match: the
  // release returns the new bytes and the old ones stay freed.
  const key = avatarKey(user.id);
  const release = releaser(c.env, file.length);
  const clearRow = () =>
    c.env.DB.prepare("UPDATE user SET avatar_version = NULL, avatar_size = NULL WHERE id = ?")
      .bind(user.id)
      .run()
      .catch((e: unknown) => console.error("filigree: clearing a failed avatar failed", user.id, e));
  const failed = await storeFile(c, key, file, async () => {
    await release();
    await clearRow();
  });
  if (failed !== null) return failed;

  const version = Date.now();
  try {
    await c.env.DB.prepare("UPDATE user SET avatar_version = ?, avatar_size = ? WHERE id = ?").bind(version, file.length, user.id).run();
  } catch (e) {
    console.error("filigree: recording an avatar failed", user.id, e);
    await c.env.FILES!.delete(key).catch((err: unknown) => console.error("filigree: deleting an unrecorded avatar failed", key, err));
    await release();
    return c.json({ error: "internal", message: "internal error" }, 500);
  }
  return c.json({ image: avatarUrl(user.id, version) });
});

avatarRoutes.get("/avatars/:userId", requireFiles, requireSession, async (c) => {
  const viewer = c.get("user").id;
  const userId = c.req.param("userId");
  // One D1 read: the avatar's version, and whether the two share a workspace.
  const row = await c.env.DB.prepare(
    `SELECT avatar_version AS version, avatar_size AS size,
       (id = ? OR EXISTS (SELECT 1 FROM workspace_memberships a JOIN workspace_memberships b ON b.workspace_id = a.workspace_id
                          WHERE a.user_id = ? AND b.user_id = user.id)) AS shared
     FROM user WHERE id = ?`,
  )
    .bind(viewer, viewer, userId)
    .first<{ version: number | null; size: number | null; shared: number }>();
  if (row === null || row.shared !== 1 || row.version === null || c.req.query("v") !== String(row.version)) {
    return c.json({ error: "not_found" }, 404);
  }
  const verdict = await quotaStub(c.env).countRead(attachmentLimits(c.env).monthlyDownloads);
  if (!verdict.ok) return limitResponse(c, verdict);
  const object = await c.env.FILES!.get(avatarKey(userId));
  if (object === null) return c.json({ error: "not_found" }, 404);
  const contentType = object.httpMetadata?.contentType ?? "application/octet-stream";
  const name = `avatar.${contentType.slice(contentType.indexOf("/") + 1)}`;
  return new Response(object.body, { headers: downloadHeaders({ contentType, size: object.size, name }) });
});
