// Uploaded avatars through the R2 binding (Task 2.3, decision 0006): the same path as an attachment.
//
// PUT /api/me/avatar: the raw image with `Content-Length`; images only (PNG, JPEG, GIF, WebP), the same
// caps, one object per version at `avatars/<userId>/<version>` (`avatarKey`). The version is the upload time,
// the `v` of its URL. Once the new object is stored, D1 records `user.avatar_version` and `user.avatar_size`,
// and only then is the previous version's key deleted; a failed upload deletes only its own key, so the
// current avatar survives it (final review 2026-12-14). Stored bytes move by the new size minus the size of
// the object it replaces, which the quota object holds (and gives back on a failure), and one avatar upload
// per user runs at a time (another gets 409). Requests: 1 Worker, 2 object (`reserve`, `avatarStored`;
// `release` on a failure), 1 D1 read (the version being replaced) and 1 write.
//
// GET /api/avatars/:userId?v=<avatar_version>: to signed-in users who share a workspace with that user
// (one D1 read; anyone else gets 404), one Class B operation counted (503 at the cap, and the client falls
// back to the provider image), then the current bytes with the download headers: inline and immutable,
// since a new avatar has a new `v`. Any `v` serves the current avatar, so a workspace's copy of an older
// URL still shows one. Requests: 1 Worker, 1 D1 read, 1 object (`countRead`).
//
// The provider's picture (`user.image`) is never overwritten. `members.image` stays a copy made at join
// time (`profileImage`), so a new avatar does not reach workspaces the user already belongs to.
import { AVATAR_TYPES } from "@filigree/domain";
import { Hono } from "hono";
import { requireSession, type SessionUser, type SessionVariables, type UploadedAvatar } from "../auth/session";
import { downloadHeaders } from "../attachments/headers";
import { attachmentLimits, attachmentsEnabled, avatarKey, legacyAvatarKey } from "../config/attachments";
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
  const limits = attachmentLimits(c.env);
  const received = await receiveFile(c, limits, AVATAR_TYPES);
  if (!received.ok) return received.response;
  const file = received.file;

  // The quota object frees the size of the avatar it recorded (the object this put replaces) and locks the
  // user's avatar until `avatarStored` or the release, so concurrent uploads never free it twice (409).
  let verdict: QuotaVerdict;
  try {
    verdict = await quotaStub(c.env).reserve(user.id, file.length, limits, true);
  } catch (e) {
    console.error("filigree: reserving an avatar upload failed", e);
    await file.rest?.cancel().catch(() => {});
    return c.json({ error: "quota_unavailable" }, 503);
  }
  if (!verdict.ok) {
    await file.rest?.cancel().catch(() => {});
    return limitResponse(c, verdict);
  }

  // The lock token only this upload holds: an upload whose lock lapsed cannot unlock or change a newer one.
  const lock = verdict.lock ?? "";
  // On a failure only this version's key is deleted (storeFile, or below): the current avatar and its D1 row
  // stay, and the release gives back the bytes the reservation freed for it.
  const release = releaser(c.env, file.length, { userId: user.id, lock });
  const version = Date.now();
  const key = avatarKey(user.id, version);
  // The version this one replaces, read under the lock (the session's copy may predate an upload that just
  // finished).
  let previous: number | null;
  try {
    previous = (await c.env.DB.prepare("SELECT avatar_version AS v FROM user WHERE id = ?").bind(user.id).first<{ v: number | null }>())?.v ?? null;
  } catch (e) {
    console.error("filigree: reading the current avatar failed", user.id, e);
    await file.rest?.cancel().catch(() => {});
    await release();
    return c.json({ error: "internal", message: "internal error" }, 500);
  }
  const failed = await storeFile(c, key, file, release);
  if (failed !== null) return failed;

  try {
    await c.env.DB.prepare("UPDATE user SET avatar_version = ?, avatar_size = ? WHERE id = ?").bind(version, file.length, user.id).run();
  } catch (e) {
    console.error("filigree: recording an avatar failed", user.id, e);
    await c.env.FILES!.delete(key).catch((err: unknown) => console.error("filigree: deleting an unrecorded avatar failed", key, err));
    await release();
    return c.json({ error: "internal", message: "internal error" }, 500);
  }
  // Unlocks the user's avatar. If this call is lost, the lock lapses after `AVATAR_LOCK_MS`.
  await quotaStub(c.env)
    .avatarStored(user.id, lock)
    .catch((e: unknown) => console.error("filigree: unlocking an avatar upload failed", user.id, e));
  // The replaced version's object goes now that D1 points at the new one (its bytes were freed by the
  // reservation); so does the key from before versions. A delete that fails leaves a stray object the daily
  // reconcile counts.
  const stale = previous === null ? [legacyAvatarKey(user.id)] : [avatarKey(user.id, previous), legacyAvatarKey(user.id)];
  await c.env.FILES!.delete(stale).catch((e: unknown) => console.error("filigree: deleting a replaced avatar failed", user.id, e));
  return c.json({ image: avatarUrl(user.id, version) });
});

avatarRoutes.get("/avatars/:userId", requireFiles, requireSession, async (c) => {
  const viewer = c.get("user").id;
  const userId = c.req.param("userId");
  // One D1 read: whether there is an avatar, and whether the two share a workspace. Any `v` serves the
  // current avatar: a workspace's copy of an older URL (`members.image`) still shows a picture, and a
  // browser that cached the older one keeps it until the copy is refreshed.
  const row = await c.env.DB.prepare(
    `SELECT avatar_version AS version,
       (id = ? OR EXISTS (SELECT 1 FROM workspace_memberships a JOIN workspace_memberships b ON b.workspace_id = a.workspace_id
                          WHERE a.user_id = ? AND b.user_id = user.id)) AS shared
     FROM user WHERE id = ?`,
  )
    .bind(viewer, viewer, userId)
    .first<{ version: number | null; shared: number }>();
  if (row === null || row.shared !== 1 || row.version === null) return c.json({ error: "not_found" }, 404);
  const verdict = await quotaStub(c.env).countRead(attachmentLimits(c.env).monthlyDownloads);
  if (!verdict.ok) return limitResponse(c, verdict);
  // The current version's object; an avatar stored before versions had keys is at the legacy key.
  const object = (await c.env.FILES!.get(avatarKey(userId, row.version))) ?? (await c.env.FILES!.get(legacyAvatarKey(userId)));
  if (object === null) return c.json({ error: "not_found" }, 404);
  const contentType = object.httpMetadata?.contentType ?? "application/octet-stream";
  const name = `avatar.${contentType.slice(contentType.indexOf("/") + 1)}`;
  return new Response(object.body, { headers: downloadHeaders({ contentType, size: object.size, name }) });
});
