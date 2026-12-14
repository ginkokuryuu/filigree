// Attachment and avatar limits (Task 2.3, decision 0006). R2 has no blocking spend limit, so these caps
// are the hard stop: every upload and download passes through the Worker, which checks them, and the
// quota object (quota/object.ts) counts them exactly. Each sits below the R2 free tier.
import { ATTACHMENT_MAX_BYTES } from "@filigree/domain";

/** The largest file, upload or avatar: 10 MiB (10,485,760 bytes). */
export const MAX_FILE_BYTES = ATTACHMENT_MAX_BYTES;
/** Bytes stored per deployment: 8 GB (8 GiB). The free tier is 10 GB-month, the average of each day's peak. */
export const STORAGE_CAP_BYTES = 8 * 1024 ** 3;
/** Uploads a calendar month (UTC): half of the free 1M Class A operations a month. */
export const MONTHLY_UPLOADS = 500_000;
/** Downloads and avatar reads a calendar month (UTC): half of the free 10M Class B operations a month. */
export const MONTHLY_DOWNLOADS = 5_000_000;
/** Uploads per user per hour. */
export const USER_UPLOADS_PER_HOUR = 30;
/**
 * Uploads per deployment per day (UTC). Controller ruling 2026-12-13: a day at the cap writes 1,800 rows
 * (6 per upload), 18 % of decision 0003's 10,000-row reserve.
 */
export const DEPLOYMENT_UPLOADS_PER_DAY = 300;

export type AttachmentLimits = {
  maxFileBytes: number;
  storageCapBytes: number;
  monthlyUploads: number;
  monthlyDownloads: number;
  userUploadsPerHour: number;
  deploymentUploadsPerDay: number;
};

/** The vars a deployer may set to lower a limit, named as the constants. */
export const LIMIT_VARS = {
  MAX_FILE_BYTES: ["maxFileBytes", MAX_FILE_BYTES],
  STORAGE_CAP_BYTES: ["storageCapBytes", STORAGE_CAP_BYTES],
  MONTHLY_UPLOADS: ["monthlyUploads", MONTHLY_UPLOADS],
  MONTHLY_DOWNLOADS: ["monthlyDownloads", MONTHLY_DOWNLOADS],
  USER_UPLOADS_PER_HOUR: ["userUploadsPerHour", USER_UPLOADS_PER_HOUR],
  DEPLOYMENT_UPLOADS_PER_DAY: ["deploymentUploadsPerDay", DEPLOYMENT_UPLOADS_PER_DAY],
} as const satisfies Record<string, [keyof AttachmentLimits, number]>;

export type LimitVars = { [K in keyof typeof LIMIT_VARS]?: unknown };

/** A var's value as a limit: a whole number ≥ 0 (as a string or a number), else undefined. */
function wholeNumber(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  if (typeof value !== "string" || !/^\d+$/.test(value)) return undefined;
  const n = Number(value);
  return Number.isSafeInteger(n) ? n : undefined;
}

/**
 * The limits in force: each constant, lowered by the var of the same name. A var never raises a limit
 * (`min(constant, var)`); 0 switches that path off; a missing or invalid var means the constant.
 */
export function attachmentLimits(env: LimitVars): AttachmentLimits {
  const limits = {} as AttachmentLimits;
  for (const [name, [field, constant]] of Object.entries(LIMIT_VARS)) {
    const value = wholeNumber(env[name as keyof LimitVars]);
    limits[field] = value === undefined ? constant : Math.min(constant, value);
  }
  return limits;
}

/** Attachments and uploaded avatars are on only when the deployment binds R2 as `FILES` (Global Constraints). */
export function attachmentsEnabled(env: { FILES?: R2Bucket }): env is { FILES: R2Bucket } {
  return env.FILES !== undefined;
}

/**
 * An attachment's R2 key. Per workspace, not per project, so a project split never copies an object; the
 * row stores no key, so the key is always this derivation.
 */
export function attachmentKey(workspaceId: string, attachmentId: string): string {
  return `${workspaceId}/att/${attachmentId}`;
}

/**
 * The R2 key of a user's uploaded avatar, version `version` (`user.avatar_version`, the `v` of its URL). Each
 * version has its own key, so a failed or stale upload deletes only its own object, never the current avatar
 * (final review 2026-12-14); a replacement deletes the previous version's key once D1 records the new one.
 */
export function avatarKey(userId: string, version: number): string {
  return `avatars/${userId}/${version}`;
}

/** The one key per user that avatars used before versions had keys; read as a fallback, deleted on replacement. */
export function legacyAvatarKey(userId: string): string {
  return `avatars/${userId}`;
}
