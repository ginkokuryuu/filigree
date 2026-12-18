// Attachments through the R2 binding (Task 2.3, decision 0006). Every byte goes through the Worker and
// `env.FILES`, past Filigree's own guards: no presigned URL, no R2 token, a private bucket.
//
// POST /api/w/:workspaceId/issues/:issueId/attachments: the body is the raw file, with `Content-Length`
// (required), `X-Filename` (URL-encoded) and `Content-Type` (advisory). Checks, in order: the session, D1
// membership, then the issue's visibility and the caller's role (the issue's host); `X-Filename` and
// `Content-Length` before any body read; the sniffed type; a reservation in the quota object. Then the
// counted put, then `attachment.add` through `submit` as the caller. Requests: 1 Worker, 3 object (the
// lookup, `reserve`, `submit`; +1 `release` on a failure).
//
// GET /api/w/:workspaceId/files/:attachmentId: the session, D1 membership, the attachment's visibility,
// one Class B operation counted in the quota object, then the stored bytes, a single `Range` honoured.
// Requests: 1 Worker, 2 object (the lookup, `countRead`).
import { ATTACHMENT_TYPES, attachmentName, storedFileName, type AttachmentType } from "@filigree/domain";
import type { Transaction } from "@filigree/sync";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { requireSession, type SessionVariables } from "../auth/session";
import { BodyLengthError, putCounted, readHead } from "../attachments/body";
import { downloadHeaders, parseRange } from "../attachments/headers";
import { SNIFF_BYTES, sniff } from "../attachments/sniff";
import { attachmentKey, attachmentLimits, attachmentsEnabled, type AttachmentLimits } from "../config/attachments";
import type { Env } from "../env";
import { txLog } from "../log";
import type { AvatarLock, QuotaVerdict } from "../quota/object";
import { quotaStub } from "../quota/stub";
import { downloadTarget, projectHostStub, uploadTarget } from "../workspace/cross-project";
import type { ApplyResult } from "../workspace/apply";
import { REJECT_STATUS } from "./members";
import { requireWorkspaceMembership } from "./sync";

type FileRoute = { Bindings: Env; Variables: SessionVariables };
type FileContext = Context<FileRoute>;

export const attachmentRoutes = new Hono<FileRoute>();

/** 501 `attachments_disabled` on a deployment without R2, before anything else. */
export const requireFiles: MiddlewareHandler<FileRoute> = async (c, next) => {
  if (!attachmentsEnabled(c.env)) return c.json({ error: "attachments_disabled" }, 501);
  await next();
};

/**
 * The answer to a refused reservation or read: 507 for stored bytes, 503 for downloads, else 429; 409
 * `avatar_upload_in_progress` when another avatar upload by the same user is in flight.
 */
export function limitResponse(c: FileContext, verdict: Extract<QuotaVerdict, { ok: false }>): Response {
  if (verdict.limit === "avatar_busy") return c.json({ error: "avatar_upload_in_progress" }, 409);
  const status = verdict.limit === "storage" ? 507 : verdict.limit === "monthly_downloads" ? 503 : 429;
  return c.json({ error: "attachments_limit", limit: verdict.limit }, status);
}

/** A file read up to its sniffed type, ready for `putCounted`. */
export type IncomingFile = { head: Uint8Array; rest: ReadableStream<Uint8Array> | null; length: number; contentType: AttachmentType };

/**
 * The checks every upload shares, attachment or avatar: `Content-Length` present (411) and within
 * `maxFileBytes` (413) before any body read, then the type sniffed from the first bytes against `allowed`
 * (415, whatever the declared type).
 */
export async function receiveFile(
  c: FileContext,
  limits: AttachmentLimits,
  allowed: readonly AttachmentType[],
): Promise<{ ok: true; file: IncomingFile } | { ok: false; response: Response }> {
  const declared = c.req.header("content-length");
  if (declared === undefined) return { ok: false, response: c.json({ error: "length_required" }, 411) };
  const length = /^\d+$/.test(declared) ? Number(declared) : Number.NaN;
  if (!Number.isSafeInteger(length)) return { ok: false, response: c.json({ error: "invalid_length" }, 400) };
  if (length > limits.maxFileBytes) return { ok: false, response: c.json({ error: "too_large", maxBytes: limits.maxFileBytes }, 413) };
  const { head, rest } = await readHead(c.req.raw.body, Math.min(SNIFF_BYTES, length));
  const type = sniff(head);
  if (type === null || !allowed.includes(type)) {
    await rest?.cancel().catch(() => {});
    return { ok: false, response: c.json({ error: "unsupported_type" }, 415) };
  }
  return { ok: true, file: { head, rest, length, contentType: type } };
}

/**
 * Stores `file` under `key`. On failure the key is deleted (free; R2 may have stored the object before
 * the Worker saw the error) and the reservation released, and the answer is returned: 400 for a body
 * that did not match its length, 502 when R2 failed.
 */
export async function storeFile(c: FileContext, key: string, file: IncomingFile, release: () => Promise<void>): Promise<Response | null> {
  const files = c.env.FILES!;
  try {
    await putCounted(files, key, file);
    return null;
  } catch (e) {
    if (!(e instanceof BodyLengthError)) console.error("filigree: storing an upload failed", key, e);
    await files.delete(key).catch((err: unknown) => console.error("filigree: deleting a failed upload failed", key, err));
    await release();
    return e instanceof BodyLengthError ? c.json({ error: "length_mismatch" }, 400) : c.json({ error: "storage_failed" }, 502);
  }
}

/**
 * Returns a reservation's bytes, logging a failure (the daily reconcile corrects the count). `avatar`: a
 * failed avatar upload's user and lock: the quota object gives back the size of the avatar it replaced and unlocks
 * (if that upload still owns the lock).
 */
export function releaser(env: Env, bytes: number, avatar?: AvatarLock): () => Promise<void> {
  return () =>
    quotaStub(env)
      .release(bytes, avatar)
      .catch((e: unknown) => console.error("filigree: releasing an upload reservation failed", bytes, e));
}

attachmentRoutes.post("/:workspaceId/issues/:issueId/attachments", requireFiles, requireSession, requireWorkspaceMembership, async (c) => {
  const workspaceId = c.req.param("workspaceId");
  const issueId = c.req.param("issueId");
  const userId = c.get("user").id;
  const limits = attachmentLimits(c.env);

  // 1. The issue's visibility and the caller's role.
  const target = await uploadTarget(c.env, workspaceId, userId, issueId);
  if (!target.ok) return c.json({ error: target.code }, target.code === "not_found" ? 404 : 403);

  // 2. Headers, before any body read.
  let name: string;
  try {
    name = decodeURIComponent(c.req.header("x-filename") ?? "");
  } catch {
    return c.json({ error: "invalid_filename" }, 400);
  }
  if (!attachmentName.safeParse(name).success) return c.json({ error: "invalid_filename" }, 400);

  // 2-3. Length, then the sniffed type.
  const received = await receiveFile(c, limits, ATTACHMENT_TYPES);
  if (!received.ok) return received.response;
  const file = received.file;

  // 4. The reservation. If it fails or its answer is lost, nothing is released (fail closed).
  let verdict: QuotaVerdict;
  try {
    verdict = await quotaStub(c.env).reserve(userId, file.length, limits);
  } catch (e) {
    console.error("filigree: reserving an upload failed", e);
    await file.rest?.cancel().catch(() => {});
    return c.json({ error: "quota_unavailable" }, 503);
  }
  if (!verdict.ok) {
    await file.rest?.cancel().catch(() => {});
    return limitResponse(c, verdict);
  }
  const release = releaser(c.env, file.length);

  // The bytes, counted on the way in.
  const attachmentId = crypto.randomUUID();
  const key = attachmentKey(workspaceId, attachmentId);
  const failed = await storeFile(c, key, file, release);
  if (failed !== null) return failed;

  // The row, as a server-built transaction with the caller as actor. On a refusal the object and the
  // reservation go; on a lost answer the row is looked for first (the add may have committed).
  const tx: Transaction = {
    id: crypto.randomUUID(),
    projectId: target.projectId,
    // Stored without bidi or control characters, ending in the sniffed type's extension (`storedFileName`).
    ops: [{ kind: "attachment.add", attachmentId, issueId, name: storedFileName(name, file.contentType), contentType: file.contentType, size: file.length }],
  };
  const undo = async () => {
    await c.env.FILES!.delete(key).catch((e: unknown) => console.error(txLog("deleting an unrecorded upload failed", tx.id), key, e));
    await release();
  };
  let result: ApplyResult;
  try {
    const stub = await projectHostStub(c.env, workspaceId, target.projectId);
    result = await stub.submit({ userId, via: null }, tx);
  } catch (e) {
    console.error(txLog("recording an upload failed", tx.id), workspaceId, e);
    const recorded = await downloadTarget(c.env, workspaceId, userId, attachmentId, target.projectId).then(
      (row) => row !== null,
      () => true, // unknown: keep the object, as the row may point at it
    );
    if (recorded) return c.json({ error: "internal", message: "the upload may have been recorded; reload to see it" }, 500);
    await undo();
    return c.json({ error: "internal", message: "internal error" }, 500);
  }
  if (!result.ok) {
    await undo();
    return c.json({ error: result.code, message: result.message }, REJECT_STATUS[result.code]);
  }
  const row = result.changes.find((ch) => ch.entity === "attachment")?.data;
  return c.json(row, 201);
});

attachmentRoutes.get("/:workspaceId/files/:attachmentId", requireFiles, requireSession, requireWorkspaceMembership, async (c) => {
  const workspaceId = c.req.param("workspaceId");
  const attachmentId = c.req.param("attachmentId");
  const projectId = c.req.query("p") || undefined;
  const file = await downloadTarget(c.env, workspaceId, c.get("user").id, attachmentId, projectId);
  if (file === null) return c.json({ error: "not_found" }, 404);
  const range = parseRange(c.req.header("range"), file.size);
  if (range === "unsatisfiable") return c.body(null, 416, { "content-range": `bytes */${file.size}` });
  // One Class B operation per read, a ranged read included.
  const verdict = await quotaStub(c.env).countRead(attachmentLimits(c.env).monthlyDownloads);
  if (!verdict.ok) return limitResponse(c, verdict);
  const object = await c.env.FILES!.get(attachmentKey(workspaceId, attachmentId), range === null ? undefined : { range });
  if (object === null) return c.json({ error: "not_found" }, 404);
  return new Response(object.body, { status: range === null ? 200 : 206, headers: downloadHeaders(file, range) });
});
