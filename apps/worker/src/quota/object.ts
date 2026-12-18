// The quota object (Task 2.3, decision 0006): one per deployment, named `quota` (stub.ts), holding the
// exact counters behind the attachment caps. R2 has no blocking spend limit, so this is the hard stop.
//
// - `usage` (one row): stored bytes, this calendar month's Class A (uploads, sweep lists) and Class B
//   (downloads, avatar reads) operations, today's uploads (UTC), and `reserved_total`, the bytes reserved
//   minus those released, which the daily reconcile reads.
// - `user_uploads`: uploads per user in the current hour, reset in place when the hour changes, so the
//   table never grows past the number of uploaders. `WITHOUT ROWID` (no autoindex): 1 row written each.
//   It also holds the user's avatar: the size of the current avatar's object (`avatar_bytes`), the lock of an
//   avatar upload in flight (`avatar_pending_until`, owned by `avatar_lock`, a token only that upload holds),
//   and the size the upload in flight replaces (`avatar_prev_bytes`), so a replacement frees exactly the bytes
//   of the object it deletes, a failed one gives them back, and concurrent uploads never free them twice. Each
//   avatar version has its own key (`avatars/<userId>/<version>`, config/attachments.ts). The daily reconcile
//   corrects `avatar_bytes` from the sizes it lists.
// - `sweep` (one row): the daily reconcile's schedule and its progress through `FILES.list`, with the
//   pages listed so far (each a Class A operation, counted in `class_a_month` when the sweep ends).
// - `registrations` (one row, Task 3.9): today's dynamic OAuth client registrations (UTC), the cap that keeps
//   anonymous `POST /register` from spending the deployment's KV writes. Always bound, R2 or not; it never
//   sets the alarm.
// - `oauth_calls` (final review A-I4): the authenticated OAuth calls that spend KV, counted per grant or per user
//   (`OAUTH_CALL_LIMITS`), each row reset in place when its period changes. `WITHOUT ROWID` on `key`: 1 row written
//   per call counted, none for a refusal. One row per grant that ever refreshed and per user that ever approved or listed
//   agents; never pruned (Task 4.2's housekeeping may).
//
// A counter whose period has passed reads as 0 and is reset by the next write. Upload reservations are
// written at once, so the upload caps are exact. Download counts are kept in memory and flushed by the
// alarm (`FLUSH_DELAY_MS` after the first unflushed count); an evicted object loses its unflushed counts,
// a loss decision 0006 bounds and accepts. One alarm serves both the flush and the reconcile sweep, and it
// is set only while one of them is pending: the flush while there are unflushed counts, the sweep while one
// runs or once its daily time has come (noticed by the next call or alarm, or by `startSweep`). The alarm
// this object set is kept in memory, so a count never sets it again while it is already early enough.
//
// The counting functions take `now` and the object's SQL, so tests drive them across period boundaries.
import { DurableObject } from "cloudflare:workers";
import { attachmentLimits, type AttachmentLimits } from "../config/attachments";
import type { Env } from "../env";
import { IsolateStart, markRoute } from "../route-mark";
import { liveAttachmentIdsAcrossProjects } from "../workspace/cross-project";
import { migrate, type Migration } from "../workspace/migrate";

/** The name of the cap a refused upload or read hit (the 429, 503 and 507 bodies' `limit`). */
export type QuotaLimit = "user_uploads_per_hour" | "deployment_uploads_per_day" | "monthly_uploads" | "monthly_downloads" | "storage";
/** `avatar_busy`: another avatar upload by the same user is in flight (409); not a cap. */
/** `lock`: an avatar upload's lock token, which `avatarStored` and `release` must present. */
export type QuotaVerdict = { ok: true; lock?: string } | { ok: false; limit: QuotaLimit | "avatar_busy" };

/** A failed avatar upload, as `release` takes it: whose, and the lock its reservation returned. */
export type AvatarLock = { userId: string; lock: string };

/** The limits `reserve` checks. */
export type UploadLimits = Pick<AttachmentLimits, "storageCapBytes" | "monthlyUploads" | "userUploadsPerHour" | "deploymentUploadsPerDay">;

/** How long after the first unflushed download count the alarm flushes. */
export const FLUSH_DELAY_MS = 5 * 60 * 1000;
/** How long an avatar upload's lock lasts when its outcome never arrives (a Worker that died mid-upload). */
export const AVATAR_LOCK_MS = 15 * 60 * 1000;
/** The daily reconcile is due from this time of day (UTC), after Task 4.2's 03:17 cron. */
export const SWEEP_HOUR_UTC = 3;
export const SWEEP_MINUTE_UTC = 30;
/** Objects per `FILES.list` page (R2's maximum): one page per alarm invocation, one `sweep` row each. */
export const SWEEP_PAGE_SIZE = 1000;

export const QUOTA_MIGRATIONS: readonly Migration[] = [
  {
    version: 1,
    up: (sql) => {
      sql.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)");
      // `id` is the rowid (INTEGER PRIMARY KEY), so an update writes 1 row. `month` 'YYYY-MM', `day`
      // 'YYYY-MM-DD' (UTC); '' until the first write.
      sql.exec(`CREATE TABLE usage (
        id INTEGER PRIMARY KEY CHECK (id = 1), stored_bytes INTEGER NOT NULL, reserved_total INTEGER NOT NULL,
        month TEXT NOT NULL, class_a_month INTEGER NOT NULL, class_b_month INTEGER NOT NULL,
        day TEXT NOT NULL, uploads_day INTEGER NOT NULL)`);
      sql.exec("INSERT INTO usage VALUES (1, 0, 0, '', 0, 0, '', 0)");
      // `hour`: epoch hours (UTC).
      sql.exec("CREATE TABLE user_uploads (user_id TEXT PRIMARY KEY, hour INTEGER NOT NULL, count INTEGER NOT NULL) WITHOUT ROWID");
      // `due_at`: when the next daily sweep is due; `cursor` null and `running` 0 between sweeps.
      sql.exec(`CREATE TABLE sweep (
        id INTEGER PRIMARY KEY CHECK (id = 1), due_at INTEGER NOT NULL, running INTEGER NOT NULL, cursor TEXT,
        listed_bytes INTEGER NOT NULL, reserved_at_start INTEGER NOT NULL)`);
      sql.exec("INSERT INTO sweep VALUES (1, ?, 0, NULL, 0, 0)", nextSweepAt(Date.now()));
    },
  },
  {
    // Review fix round 1: the user's avatar size and upload lock, kept here so a replacement is exact; and
    // the sweep's page count, since its `FILES.list` calls are Class A operations.
    version: 2,
    up: (sql) => {
      sql.exec("ALTER TABLE user_uploads ADD COLUMN avatar_bytes INTEGER NOT NULL DEFAULT 0");
      sql.exec("ALTER TABLE user_uploads ADD COLUMN avatar_pending_until INTEGER NOT NULL DEFAULT 0");
      sql.exec("ALTER TABLE sweep ADD COLUMN pages INTEGER NOT NULL DEFAULT 0");
    },
  },
  {
    // Fix round 2: the avatar lock's owner (a token only the upload that took it holds), and when the
    // avatar was last reserved, so the reconcile never corrects a size newer than its list.
    version: 3,
    up: (sql) => {
      sql.exec("ALTER TABLE user_uploads ADD COLUMN avatar_lock TEXT");
      sql.exec("ALTER TABLE user_uploads ADD COLUMN avatar_at INTEGER NOT NULL DEFAULT 0");
    },
  },
  {
    // Final review fix (2026-12-14): avatars get a key per version, so a failed replacement keeps the old
    // avatar. The size the upload in flight replaces, given back if it fails.
    version: 4,
    up: (sql) => {
      sql.exec("ALTER TABLE user_uploads ADD COLUMN avatar_prev_bytes INTEGER NOT NULL DEFAULT 0");
    },
  },
  {
    // Task 3.9: today's dynamic client registrations (OAuth for MCP agents), counted against `DCR_PER_DAY`.
    // One row reset in place when the UTC day changes; `day` 'YYYY-MM-DD', '' until the first registration.
    version: 5,
    up: (sql) => {
      sql.exec("CREATE TABLE registrations (id INTEGER PRIMARY KEY CHECK (id = 1), day TEXT NOT NULL, count INTEGER NOT NULL)");
      sql.exec("INSERT INTO registrations VALUES (1, '', 0)");
    },
  },
  {
    // Final review (A-I4): per-grant and per-user counters of the OAuth calls that spend KV. `key` is
    // `<kind>:<subject>`, `period` the epoch hour or UTC day of `count`.
    version: 6,
    up: (sql) => {
      sql.exec("CREATE TABLE oauth_calls (key TEXT PRIMARY KEY, period INTEGER NOT NULL, count INTEGER NOT NULL) WITHOUT ROWID");
    },
  },
];

/**
 * The authenticated OAuth calls that spend the deployment's KV (Free: 1,000 writes and 1,000 lists a day, then every
 * further one fails until UTC midnight), each held to a count per period (final review A-I4, decision 0008):
 * - `refresh`: `POST /token` with a refresh token, per grant per hour (2 KV writes each; an agent refreshes about hourly);
 * - `authorize`: an approval on the consent page, per user per UTC day (1 KV list and 1 write, more to replace a grant);
 * - `agents`: `GET /api/agents`, per user per hour (1 KV list).
 */
export const OAUTH_CALL_LIMITS = {
  refresh: { limit: 30, periodMs: 3_600_000 },
  authorize: { limit: 20, periodMs: 86_400_000 },
  agents: { limit: 60, periodMs: 3_600_000 },
} as const;
export type OAuthCallKind = keyof typeof OAUTH_CALL_LIMITS;

/**
 * Counts one `kind` call by `subject` (a grant or a user) in the current period, or refuses it (false) when the period
 * already holds its limit. 1 row written when counted, none when refused.
 */
export function takeOAuthCall(sql: SqlStorage, kind: OAuthCallKind, subject: string, now: number): { ok: boolean; rowsWritten: number } {
  const { limit, periodMs } = OAUTH_CALL_LIMITS[kind];
  const key = `${kind}:${subject}`;
  const period = Math.floor(now / periodMs);
  const row = sql.exec<{ period: number; count: number }>("SELECT period, count FROM oauth_calls WHERE key = ?", key).toArray()[0];
  const count = row !== undefined && row.period === period ? row.count : 0;
  if (count >= limit) return { ok: false, rowsWritten: 0 };
  const cursor = sql.exec(
    "INSERT INTO oauth_calls (key, period, count) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET period = excluded.period, count = excluded.count",
    key,
    period,
    count + 1,
  );
  cursor.toArray();
  return { ok: true, rowsWritten: cursor.rowsWritten };
}

/**
 * Deletes expired-period rows from `oauth_calls` (Task 4.2, carried from Phase 3 final review / decision 0008).
 * Each kind has its own period length (`refresh` and `agents` hourly, `authorize` daily); any row strictly
 * older than the current period is dead and can be removed.
 */
export function pruneOAuthCalls(sql: SqlStorage, now: number): number {
  let deleted = 0;
  for (const [kind, { periodMs }] of Object.entries(OAUTH_CALL_LIMITS)) {
    const currentPeriod = Math.floor(now / periodMs);
    const cursor = sql.exec("DELETE FROM oauth_calls WHERE key LIKE ? AND period < ?", `${kind}:%`, currentPeriod);
    cursor.toArray();
    deleted += cursor.rowsWritten;
  }
  return deleted;
}

/**
 * Takes one of today's (UTC) client registration slots, or refuses when `limit` are taken. 1 row written on
 * ok, none on a refusal. A day that has passed reads as 0 and is reset by this write.
 */
export function takeRegistration(sql: SqlStorage, limit: number, now: number): { ok: boolean; rowsWritten: number } {
  const { day } = periodsOf(now);
  const row = sql.exec<{ day: string; count: number }>("SELECT day, count FROM registrations WHERE id = 1").one();
  const count = row.day === day ? row.count : 0;
  if (count >= limit) return { ok: false, rowsWritten: 0 };
  return { ok: true, rowsWritten: sql.exec("UPDATE registrations SET day = ?, count = ? WHERE id = 1", day, count + 1).rowsWritten };
}

/** The calendar month, day (UTC) and epoch hour of `now`. */
export function periodsOf(now: number): { month: string; day: string; hour: number } {
  const iso = new Date(now).toISOString();
  return { month: iso.slice(0, 7), day: iso.slice(0, 10), hour: Math.floor(now / 3_600_000) };
}

/** The first daily sweep time strictly after `now`. */
export function nextSweepAt(now: number): number {
  const d = new Date(now);
  const today = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), SWEEP_HOUR_UTC, SWEEP_MINUTE_UTC);
  return today > now ? today : today + 86_400_000;
}

type UsageRow = {
  stored_bytes: number;
  reserved_total: number;
  month: string;
  class_a_month: number;
  class_b_month: number;
  day: string;
  uploads_day: number;
};

/** The counters as of `now`: a counter of a period that has passed reads 0. */
export type Usage = {
  storedBytes: number;
  reservedTotal: number;
  month: string;
  classAMonth: number;
  classBMonth: number;
  day: string;
  uploadsDay: number;
};

export function readUsage(sql: SqlStorage, now: number): Usage {
  const row = sql.exec<UsageRow>("SELECT * FROM usage WHERE id = 1").one();
  const { month, day } = periodsOf(now);
  const thisMonth = row.month === month;
  return {
    storedBytes: row.stored_bytes,
    reservedTotal: row.reserved_total,
    month,
    classAMonth: thisMonth ? row.class_a_month : 0,
    classBMonth: thisMonth ? row.class_b_month : 0,
    day,
    uploadsDay: row.day === day ? row.uploads_day : 0,
  };
}

function writeUsage(sql: SqlStorage, u: Usage): number {
  return sql.exec(
    `UPDATE usage SET stored_bytes = ?, reserved_total = ?, month = ?, class_a_month = ?, class_b_month = ?, day = ?, uploads_day = ?
     WHERE id = 1`,
    u.storedBytes,
    u.reservedTotal,
    u.month,
    u.classAMonth,
    u.classBMonth,
    u.day,
    u.uploadsDay,
  ).rowsWritten;
}

type UserRow = { hour: number; count: number; avatar_bytes: number; avatar_pending_until: number };

/** The user's avatar as this object knows it: its stored size and whether an upload of it is in flight. */
export function readAvatar(sql: SqlStorage, userId: string, now: number): { bytes: number; locked: boolean } {
  const row = sql.exec<UserRow>("SELECT avatar_bytes, avatar_pending_until FROM user_uploads WHERE user_id = ?", userId).toArray()[0];
  return { bytes: row?.avatar_bytes ?? 0, locked: (row?.avatar_pending_until ?? 0) > now };
}

/**
 * Reserves one upload of `bytes` for `userId`, or names the cap it would pass. With `avatar`, the upload
 * replaces the user's avatar: stored bytes move by `bytes` minus the current avatar's size, which this
 * object holds, and the user's avatar is locked until `avatarStored` or a release (another avatar upload
 * meanwhile is refused `avatar_busy`), so the bytes freed are always those of the object R2 replaces.
 * On ok it writes 2 rows in one transaction: `usage` and the user's `user_uploads` row.
 */
export function reserveUpload(
  storage: DurableObjectStorage,
  userId: string,
  bytes: number,
  limits: UploadLimits,
  now: number,
  avatar = false,
): QuotaVerdict & { rowsWritten: number } {
  const sql = storage.sql;
  const u = readUsage(sql, now);
  const { hour } = periodsOf(now);
  const user = sql
    .exec<UserRow>("SELECT hour, count, avatar_bytes, avatar_pending_until FROM user_uploads WHERE user_id = ?", userId)
    .toArray()[0];
  const userCount = user !== undefined && user.hour === hour ? user.count : 0;
  const refuse = (limit: QuotaLimit | "avatar_busy") => ({ ok: false as const, limit, rowsWritten: 0 });
  if (avatar && user !== undefined && user.avatar_pending_until > now) return refuse("avatar_busy");
  if (userCount >= limits.userUploadsPerHour) return refuse("user_uploads_per_hour");
  if (u.uploadsDay >= limits.deploymentUploadsPerDay) return refuse("deployment_uploads_per_day");
  if (u.classAMonth >= limits.monthlyUploads) return refuse("monthly_uploads");
  const freed = avatar ? (user?.avatar_bytes ?? 0) : 0;
  const stored = Math.max(0, u.storedBytes - freed) + bytes;
  if (bytes > 0 && stored > limits.storageCapBytes) return refuse("storage");
  const avatarBytes = avatar ? bytes : (user?.avatar_bytes ?? 0);
  const prevBytes = avatar ? freed : 0;
  const pendingUntil = avatar ? now + AVATAR_LOCK_MS : (user?.avatar_pending_until ?? 0);
  const lock = avatar ? crypto.randomUUID() : null;
  const rowsWritten = storage.transactionSync(
    () =>
      writeUsage(sql, {
        ...u,
        storedBytes: stored,
        reservedTotal: u.reservedTotal + bytes,
        classAMonth: u.classAMonth + 1,
        uploadsDay: u.uploadsDay + 1,
      }) +
      sql.exec(
        `INSERT INTO user_uploads (user_id, hour, count, avatar_bytes, avatar_pending_until, avatar_lock, avatar_at, avatar_prev_bytes)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (user_id) DO UPDATE SET hour = excluded.hour, count = excluded.count,
           avatar_bytes = excluded.avatar_bytes, avatar_pending_until = excluded.avatar_pending_until,
           avatar_lock = CASE WHEN ? THEN excluded.avatar_lock ELSE avatar_lock END,
           avatar_at = CASE WHEN ? THEN excluded.avatar_at ELSE avatar_at END,
           avatar_prev_bytes = CASE WHEN ? THEN excluded.avatar_prev_bytes ELSE avatar_prev_bytes END`,
        userId,
        hour,
        userCount + 1,
        avatarBytes,
        pendingUntil,
        lock,
        avatar ? now : 0,
        prevBytes,
        avatar ? 1 : 0,
        avatar ? 1 : 0,
        avatar ? 1 : 0,
      ).rowsWritten,
  );
  return lock === null ? { ok: true, rowsWritten } : { ok: true, lock, rowsWritten };
}

/**
 * Returns a reservation's bytes after a failed put or add. Only the bytes: the upload still counts
 * against the rate limits and the month (a failed put may still have been a Class A operation, and
 * failing must not dodge a limit). 1 row. With `avatar`, a failed avatar upload, which deleted only its own
 * version's key: if it still owns the lock, the previous avatar is still there, so the size its reservation
 * freed (`avatar_prev_bytes`) is counted again and is the avatar's size once more, and the lock goes: 1 more
 * row. An upload whose lock lapsed and was taken by a newer one changes nothing of the newer one's.
 */
export function releaseUpload(storage: DurableObjectStorage, bytes: number, avatar?: AvatarLock): number {
  const sql = storage.sql;
  return storage.transactionSync(() => {
    // The previous avatar's size when this upload still owns the lock (freed at its reservation); else null.
    const owned =
      avatar === undefined
        ? undefined
        : sql
            .exec<{ prev: number }>("SELECT avatar_prev_bytes AS prev FROM user_uploads WHERE user_id = ? AND avatar_lock = ?", avatar.userId, avatar.lock)
            .toArray()[0];
    let rows = sql.exec(
      "UPDATE usage SET stored_bytes = max(0, stored_bytes - ? + ?), reserved_total = max(0, reserved_total - ?) WHERE id = 1",
      bytes,
      owned?.prev ?? 0,
      bytes,
    ).rowsWritten;
    if (avatar !== undefined && owned !== undefined) {
      rows += sql.exec(
        "UPDATE user_uploads SET avatar_bytes = avatar_prev_bytes, avatar_prev_bytes = 0, avatar_pending_until = 0, avatar_lock = NULL WHERE user_id = ? AND avatar_lock = ?",
        avatar.userId,
        avatar.lock,
      ).rowsWritten;
    }
    return rows;
  });
}

/**
 * An avatar upload was stored and recorded: its lock goes (`avatar_bytes` already holds its size), if it
 * still owns it. 1 row (0 when a newer upload holds the lock).
 */
export function avatarStored(sql: SqlStorage, userId: string, lock: string): number {
  return sql.exec(
    "UPDATE user_uploads SET avatar_pending_until = 0, avatar_lock = NULL, avatar_prev_bytes = 0 WHERE user_id = ? AND avatar_lock = ?",
    userId,
    lock,
  ).rowsWritten;
}

const AVATAR_PREFIX = "avatars/";

/**
 * The reconcile's avatar correction for one list page: each listed avatar's recorded size becomes the size
 * R2 holds, unless an upload of it is in flight or was reserved after the list began (`listedAt`). Writes
 * a row only where the size was wrong. Keys are `avatars/<userId>/<version>` (or `avatars/<userId>` from
 * before versions); a user with several keys on the page (an old version whose delete failed) is corrected
 * to the last one listed, the newest: versions are upload times of one length, and keys list in order.
 */
function correctAvatars(sql: SqlStorage, objects: readonly { key: string; size: number }[], listedAt: number): number {
  const sizes = new Map<string, number>();
  for (const o of objects) {
    if (!o.key.startsWith(AVATAR_PREFIX)) continue;
    const rest = o.key.slice(AVATAR_PREFIX.length);
    const slash = rest.indexOf("/");
    sizes.set(slash < 0 ? rest : rest.slice(0, slash), o.size);
  }
  let rows = 0;
  for (const [userId, size] of sizes) {
    rows += sql.exec(
      `UPDATE user_uploads SET avatar_bytes = ? WHERE user_id = ? AND avatar_bytes <> ? AND avatar_pending_until <= ? AND avatar_at < ?`,
      size,
      userId,
      size,
      listedAt,
      listedAt,
    ).rowsWritten;
  }
  return rows;
}

/** Subtracts the bytes of objects deleted after a removal. 1 row. */
export function removeBytes(sql: SqlStorage, bytes: number): number {
  return sql.exec("UPDATE usage SET stored_bytes = max(0, stored_bytes - ?) WHERE id = 1", bytes).rowsWritten;
}

/**
 * Adds `count` download reads made in `month` to `class_b_month`. A month that has passed since is
 * dropped (its counter is gone); a newer month resets both monthly counters first. 1 row (0 when dropped).
 */
export function flushReads(sql: SqlStorage, month: string, count: number): number {
  const row = sql.exec<{ month: string }>("SELECT month FROM usage WHERE id = 1").one();
  if (row.month > month) return 0;
  if (row.month === month) {
    return sql.exec("UPDATE usage SET class_b_month = class_b_month + ? WHERE id = 1", count).rowsWritten;
  }
  // The stored month is older: this is the first write of `month`.
  return sql.exec("UPDATE usage SET month = ?, class_a_month = 0, class_b_month = ? WHERE id = 1", month, count).rowsWritten;
}

type SweepRow = { due_at: number; running: number; cursor: string | null; listed_bytes: number; reserved_at_start: number; pages: number };

export function readSweep(sql: SqlStorage): SweepRow {
  return sql.exec<SweepRow>("SELECT due_at, running, cursor, listed_bytes, reserved_at_start, pages FROM sweep WHERE id = 1").one();
}

const ORPHAN_MIN_AGE_MS = 86_400_000;

export type SweepDeps = {
  env?: Pick<Env, "WORKSPACE" | "DB">;
  monthlyUploadsLimit?: number;
};

/**
 * Deletes orphaned R2 objects on one `FILES.list` page that are older than 1 day (Task 4.2, decision 0006):
 * - `<workspaceId>/att/<attachmentId>` with no live (`removed_at IS NULL`) row on any host of that workspace;
 * - `avatars/<userId>` or `avatars/<userId>/<version>` whose user has no matching `avatar_version` in D1.
 * Returns the keys that were successfully deleted from R2.
 */
async function deleteOrphansOnPage(
  files: R2Bucket,
  objects: readonly R2Object[],
  now: number,
  env: Pick<Env, "WORKSPACE" | "DB">,
): Promise<Set<string>> {
  const deleted = new Set<string>();
  const attByWorkspace = new Map<string, { key: string; id: string }[]>();
  const avatarCandidates: { key: string; userId: string; version: string | null }[] = [];

  for (const o of objects) {
    if (now - o.uploaded.getTime() < ORPHAN_MIN_AGE_MS) continue;
    if (o.key.startsWith(AVATAR_PREFIX)) {
      const rest = o.key.slice(AVATAR_PREFIX.length);
      const slash = rest.indexOf("/");
      const userId = slash < 0 ? rest : rest.slice(0, slash);
      const version = slash < 0 ? null : rest.slice(slash + 1);
      if (userId !== "") avatarCandidates.push({ key: o.key, userId, version });
      continue;
    }
    const parts = o.key.split("/");
    if (parts.length === 3 && parts[1] === "att" && parts[0] && parts[2]) {
      const list = attByWorkspace.get(parts[0]) ?? [];
      list.push({ key: o.key, id: parts[2] });
      attByWorkspace.set(parts[0], list);
    }
  }

  for (const [workspaceId, items] of attByWorkspace) {
    try {
      const live = await liveAttachmentIdsAcrossProjects(env, workspaceId, items.map((i) => i.id));
      for (const item of items) {
        if (live.has(item.id)) continue;
        try {
          await files.delete(item.key);
          deleted.add(item.key);
        } catch (e) {
          console.error("filigree: deleting orphaned attachment failed", item.key, e);
        }
      }
    } catch (e) {
      console.error("filigree: checking live attachments for orphan sweep failed", workspaceId, e);
    }
  }

  if (avatarCandidates.length > 0) {
    const userIds = [...new Set(avatarCandidates.map((a) => a.userId))];
    try {
      const placeholders = userIds.map(() => "?").join(", ");
      const { results } = await env.DB.prepare(`SELECT id, avatar_version FROM user WHERE id IN (${placeholders})`)
        .bind(...userIds)
        .all<{ id: string; avatar_version: number | null }>();
      const versions = new Map(results.map((r) => [r.id, r.avatar_version]));
      for (const a of avatarCandidates) {
        const current = versions.get(a.userId);
        // Keep if the user has an avatar_version matching this versioned key, or a legacy unversioned key when avatar_version is set.
        const isLive = current != null && (a.version === null || a.version === String(current));
        if (isLive) continue;
        try {
          await files.delete(a.key);
          deleted.add(a.key);
        } catch (e) {
          console.error("filigree: deleting orphaned avatar failed", a.key, e);
        }
      }
    } catch (e) {
      console.error("filigree: checking live avatars for orphan sweep failed", e);
    }
  }

  return deleted;
}

/**
 * One page of the reconcile sweep: lists `FILES` from the saved cursor, deletes orphaned objects older than
 * 1 day (when `deps.env` is supplied), and adds up surviving sizes. Stops for the day if `class_a_month` is
 * within 1 % of `MONTHLY_UPLOADS`. A page with more after it saves its progress and its page count (1 row);
 * the last page sets stored bytes to what R2 holds plus the bytes reserved since the sweep started, adds the
 * sweep's `FILES.list` calls to `class_a_month`, and ends the sweep (2 rows).
 */
export async function sweepPage(
  storage: DurableObjectStorage,
  files: R2Bucket,
  now: number,
  pageSize = SWEEP_PAGE_SIZE,
  deps: SweepDeps = {},
): Promise<{ done: boolean; rowsWritten: number }> {
  const sql = storage.sql;
  let sweep = readSweep(sql);
  const usageBefore = readUsage(sql, now);
  if (deps.monthlyUploadsLimit !== undefined && deps.monthlyUploadsLimit > 0) {
    const cap = Math.floor(deps.monthlyUploadsLimit * 0.99);
    if (usageBefore.classAMonth + sweep.pages >= cap) {
      // Stop for the day (within 1 % of MONTHLY_UPLOADS) and record the list calls spent so far.
      const rowsWritten = storage.transactionSync(
        () =>
          (sweep.pages > 0 ? writeUsage(sql, { ...usageBefore, classAMonth: usageBefore.classAMonth + sweep.pages }) : 0) +
          sql.exec(
            "UPDATE sweep SET due_at = ?, running = 0, cursor = NULL, listed_bytes = 0, reserved_at_start = 0, pages = 0 WHERE id = 1",
            nextSweepAt(now),
          ).rowsWritten,
      );
      return { done: true, rowsWritten };
    }
  }
  if (sweep.running === 0) {
    const reservedAtStart = usageBefore.reservedTotal;
    sweep = { due_at: nextSweepAt(now), running: 1, cursor: null, listed_bytes: 0, reserved_at_start: reservedAtStart, pages: 0 };
  }
  const listedAt = Date.now();
  const page = await files.list({ limit: pageSize, ...(sweep.cursor === null ? {} : { cursor: sweep.cursor }) });
  const deletedKeys = deps.env !== undefined ? await deleteOrphansOnPage(files, page.objects, now, deps.env) : new Set<string>();
  const surviving = deletedKeys.size === 0 ? page.objects : page.objects.filter((o) => !deletedKeys.has(o.key));
  const listed = sweep.listed_bytes + surviving.reduce((sum, o) => sum + o.size, 0);
  const pages = sweep.pages + 1;
  if (page.truncated) {
    const rowsWritten = storage.transactionSync(
      () =>
        correctAvatars(sql, surviving, listedAt) +
        sql.exec(
          "UPDATE sweep SET due_at = ?, running = 1, cursor = ?, listed_bytes = ?, reserved_at_start = ?, pages = ? WHERE id = 1",
          sweep.due_at,
          page.cursor,
          listed,
          sweep.reserved_at_start,
          pages,
        ).rowsWritten,
    );
    return { done: false, rowsWritten };
  }
  // Read after the list's await: reservations made meanwhile count.
  const u = readUsage(sql, now);
  const reservedSince = Math.max(0, u.reservedTotal - sweep.reserved_at_start);
  const rowsWritten = storage.transactionSync(
    () =>
      correctAvatars(sql, surviving, listedAt) +
      writeUsage(sql, { ...u, storedBytes: listed + reservedSince, classAMonth: u.classAMonth + pages }) +
      sql.exec(
        "UPDATE sweep SET due_at = ?, running = 0, cursor = NULL, listed_bytes = 0, reserved_at_start = 0, pages = 0 WHERE id = 1",
        sweep.due_at,
      ).rowsWritten,
  );
  return { done: true, rowsWritten };
}

/** Cold for the first invocation this object isolate handles, warm after (route-mark.ts). */
const isolateStart = new IsolateStart();

export class QuotaObject extends DurableObject<Env> {
  /** Download reads counted since the last flush, in `pendingMonth`. Lost if the object is evicted. */
  private pendingReads = 0;
  private pendingMonth = "";
  /** When the alarm flushes `pendingReads`; null while there are none. */
  private flushDueAt: number | null = null;
  /** The alarm that is set (read once at start, then kept), so an alarm already early enough is never set again. */
  private armedAt: number | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      migrate(ctx.storage, QUOTA_MIGRATIONS);
      this.armedAt = await ctx.storage.getAlarm();
    });
  }

  /**
   * Reserves an upload of `bytes` against `limits`. `avatar`: it replaces the user's avatar
   * (`reserveUpload`); the route then calls `avatarStored` or `release`.
   */
  async reserve(userId: string, bytes: number, limits: UploadLimits, avatar = false): Promise<QuotaVerdict> {
    markRoute(this.env, "quota rpc reserve", isolateStart.next());
    const now = Date.now();
    const r = reserveUpload(this.ctx.storage, userId, bytes, limits, now, avatar);
    // After the reservation is committed, nothing may fail the call (the route would release nothing).
    await this.sweepIfDue(now);
    if (!r.ok) return { ok: false, limit: r.limit };
    return r.lock === undefined ? { ok: true } : { ok: true, lock: r.lock };
  }

  /** Returns a failed upload's bytes (never its count against the rate limits); `avatar` for an avatar's. */
  async release(bytes: number, avatar?: AvatarLock): Promise<void> {
    markRoute(this.env, "quota rpc release", isolateStart.next());
    releaseUpload(this.ctx.storage, bytes, avatar);
  }

  /** An avatar upload was stored and recorded: its lock goes, if `lock` still owns it. */
  async avatarStored(userId: string, lock: string): Promise<void> {
    markRoute(this.env, "quota rpc avatarStored", isolateStart.next());
    avatarStored(this.ctx.storage.sql, userId, lock);
  }

  /** Subtracts the bytes of objects deleted after an `attachment.remove`. */
  async removed(bytes: number): Promise<void> {
    markRoute(this.env, "quota rpc removed", isolateStart.next());
    const now = Date.now();
    removeBytes(this.ctx.storage.sql, bytes);
    await this.sweepIfDue(now);
  }

  /**
   * Counts one Class B operation (a download, a ranged read, an avatar read) against `limit`, the
   * monthly cap, or refuses it. Counted in memory and flushed by the alarm, so a read writes no row; the
   * in-memory count still enforces the cap between flushes.
   */
  async countRead(limit: number): Promise<QuotaVerdict> {
    markRoute(this.env, "quota rpc countRead", isolateStart.next());
    const now = Date.now();
    const { month } = periodsOf(now);
    // Counts of a month that has ended are flushed to it before this month's count starts.
    if (this.pendingReads > 0 && this.pendingMonth !== month) this.flush();
    const stored = readUsage(this.ctx.storage.sql, now).classBMonth;
    if (stored + this.pendingReads >= limit) return { ok: false, limit: "monthly_downloads" };
    this.pendingReads++;
    this.pendingMonth = month;
    // Only the first unflushed count arms the flush.
    if (this.flushDueAt === null) {
      this.flushDueAt = now + FLUSH_DELAY_MS;
      await this.arm(now);
    }
    return { ok: true };
  }

  /**
   * Takes one of today's dynamic client registration slots (Task 3.9) under `limit`, the clamped
   * `DCR_PER_DAY`: true when the registration may go ahead. 1 row written per registration; it never sets
   * the alarm.
   */
  async registerClient(limit: number): Promise<boolean> {
    markRoute(this.env, "quota rpc registerClient", isolateStart.next());
    return takeRegistration(this.ctx.storage.sql, limit, Date.now()).ok;
  }

  /**
   * Counts one OAuth call that spends KV (`OAUTH_CALL_LIMITS`, final review A-I4): true when it may go ahead. 1 row
   * written per call counted; it never sets the alarm.
   */
  async oauthCall(kind: OAuthCallKind, subject: string): Promise<boolean> {
    markRoute(this.env, "quota rpc oauthCall", isolateStart.next());
    if (!Object.hasOwn(OAUTH_CALL_LIMITS, kind) || typeof subject !== "string" || subject.length === 0 || subject.length > 256) {
      throw new TypeError("oauthCall: a known kind and a subject of 1-256 characters");
    }
    return takeOAuthCall(this.ctx.storage.sql, kind, subject, Date.now()).ok;
  }

  /**
   * Dev only (`POST /api/dev/quota/reset-daily`, behind the dev-endpoint guard): sets today's upload count and
   * today's client registrations back to 0, and forgets the OAuth call counts, so repeated local e2e runs never spend a UTC day's caps. Stored
   * bytes, the monthly operation counts and the hourly per-user counts are left alone.
   */
  async devResetDailyCounters(): Promise<void> {
    markRoute(this.env, "quota rpc devResetDailyCounters", isolateStart.next());
    const sql = this.ctx.storage.sql;
    this.ctx.storage.transactionSync(() => {
      sql.exec("UPDATE usage SET uploads_day = 0 WHERE id = 1");
      sql.exec("UPDATE registrations SET count = 0 WHERE id = 1");
      sql.exec("DELETE FROM oauth_calls");
    });
  }

  /** Prunes expired-period `oauth_calls` rows (Task 4.2 daily cron; runs even without R2). */
  async pruneOAuthCalls(now = Date.now()): Promise<number> {
    markRoute(this.env, "quota rpc pruneOAuthCalls", isolateStart.next());
    return pruneOAuthCalls(this.ctx.storage.sql, now);
  }

  /** Starts the reconcile sweep now instead of at its daily time (Task 4.2's cron, tests). */
  async startSweep(): Promise<void> {
    markRoute(this.env, "quota rpc startSweep", isolateStart.next());
    const now = Date.now();
    this.ctx.storage.sql.exec("UPDATE sweep SET due_at = ? WHERE id = 1 AND running = 0", now);
    await this.arm(now);
  }

  /**
   * The one alarm: flushes the download counts if there are any, runs one sweep page if a sweep is
   * running or due, then sets the next alarm only if something is still pending.
   */
  override async alarm(): Promise<void> {
    markRoute(this.env, "quota alarm", isolateStart.next());
    // This alarm is spent; a call made while it awaits below may set the next one.
    this.armedAt = null;
    const now = Date.now();
    if (this.pendingReads > 0) this.flush();
    const files = this.env.FILES;
    if (files !== undefined) {
      const sweep = readSweep(this.ctx.storage.sql);
      if (sweep.running === 1 || now >= sweep.due_at) {
        const limits = attachmentLimits(this.env);
        await sweepPage(this.ctx.storage, files, now, SWEEP_PAGE_SIZE, {
          env: this.env,
          monthlyUploadsLimit: limits.monthlyUploads,
        });
      }
    }
    await this.arm(Date.now());
  }

  private flush(): void {
    flushReads(this.ctx.storage.sql, this.pendingMonth, this.pendingReads);
    this.pendingReads = 0;
    this.flushDueAt = null;
  }

  /**
   * A call that finds a sweep running (its alarm may have been dropped, say after its retries ran out) or
   * the daily sweep due sets the alarm to run it now; a no-op when that alarm is already set. Never
   * throws: it runs after the caller's own write is committed, and an error is logged.
   */
  private async sweepIfDue(now: number): Promise<void> {
    if (this.env.FILES === undefined) return;
    try {
      const sweep = readSweep(this.ctx.storage.sql);
      if (sweep.running === 1 || now >= sweep.due_at) await this.arm(now);
    } catch (e) {
      console.error("filigree: arming the reconcile sweep failed", e);
    }
  }

  /**
   * Sets the alarm to the earliest pending time, and only when something is pending: the flush while
   * there are unflushed counts; the sweep now while one runs or once its daily time has come (with R2
   * on). Nothing is set when the alarm already set is as early.
   */
  private async arm(now: number): Promise<void> {
    const due: number[] = [];
    if (this.pendingReads > 0 && this.flushDueAt !== null) due.push(this.flushDueAt);
    if (this.env.FILES !== undefined) {
      const sweep = readSweep(this.ctx.storage.sql);
      if (sweep.running === 1 || now >= sweep.due_at) due.push(now);
    }
    if (due.length === 0) return;
    const next = Math.min(...due);
    if (this.armedAt !== null && this.armedAt <= next) return;
    await this.ctx.storage.setAlarm(next);
    this.armedAt = next;
  }
}
