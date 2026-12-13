// The quota object (Task 2.3, decision 0006): one per deployment, named `quota` (stub.ts), holding the
// exact counters behind the attachment caps. R2 has no blocking spend limit, so this is the hard stop.
//
// - `usage` (one row): stored bytes, this calendar month's Class A (uploads) and Class B (downloads,
//   avatar reads) operations, today's uploads (UTC), and `reserved_total`, the bytes reserved minus those
//   released, which the daily reconcile reads.
// - `user_uploads`: uploads per user in the current hour, reset in place when the hour changes, so the
//   table never grows past the number of uploaders. `WITHOUT ROWID` (no autoindex): 1 row written each.
// - `sweep` (one row): the daily reconcile's schedule and its progress through `FILES.list`.
//
// A counter whose period has passed reads as 0 and is reset by the next write. Upload reservations are
// written at once, so the upload caps are exact. Download counts are kept in memory and flushed by the
// alarm (`FLUSH_DELAY_MS` after the first unflushed count); an evicted object loses its unflushed counts,
// a loss decision 0006 bounds and accepts. One alarm serves both the flush and the reconcile sweep: it is
// armed at the earliest time either is due.
//
// The counting functions take `now` and the object's SQL, so tests drive them across period boundaries.
import { DurableObject } from "cloudflare:workers";
import type { AttachmentLimits } from "../config/attachments";
import type { Env } from "../env";
import { IsolateStart, markRoute } from "../tail/trace";
import { migrate, type Migration } from "../workspace/migrate";

/** The name of the cap a refused upload or read hit (the 429, 503 and 507 bodies' `limit`). */
export type QuotaLimit = "user_uploads_per_hour" | "deployment_uploads_per_day" | "monthly_uploads" | "monthly_downloads" | "storage";
export type QuotaVerdict = { ok: true } | { ok: false; limit: QuotaLimit };

/** The limits `reserve` checks. */
export type UploadLimits = Pick<AttachmentLimits, "storageCapBytes" | "monthlyUploads" | "userUploadsPerHour" | "deploymentUploadsPerDay">;

/** How long after the first unflushed download count the alarm flushes. */
export const FLUSH_DELAY_MS = 5 * 60 * 1000;
/** The daily reconcile starts at this time of day (UTC), after Task 4.2's 03:17 cron. */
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
      // `due_at`: when the next daily sweep starts; `cursor` null and `running` 0 between sweeps.
      sql.exec(`CREATE TABLE sweep (
        id INTEGER PRIMARY KEY CHECK (id = 1), due_at INTEGER NOT NULL, running INTEGER NOT NULL, cursor TEXT,
        listed_bytes INTEGER NOT NULL, reserved_at_start INTEGER NOT NULL)`);
      sql.exec("INSERT INTO sweep VALUES (1, ?, 0, NULL, 0, 0)", nextSweepAt(Date.now()));
    },
  },
];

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

/**
 * Reserves one upload of `bytes` for `userId`, or names the cap it would pass. `freed`: the bytes the
 * upload replaces (an avatar's previous size), so stored bytes move by `bytes - freed`. On ok it writes
 * 2 rows in one transaction: `usage` and the user's `user_uploads` row.
 */
export function reserveUpload(
  storage: DurableObjectStorage,
  userId: string,
  bytes: number,
  freed: number,
  limits: UploadLimits,
  now: number,
): QuotaVerdict & { rowsWritten: number } {
  const sql = storage.sql;
  const u = readUsage(sql, now);
  const { hour } = periodsOf(now);
  const user = sql.exec<{ hour: number; count: number }>("SELECT hour, count FROM user_uploads WHERE user_id = ?", userId).toArray()[0];
  const userCount = user !== undefined && user.hour === hour ? user.count : 0;
  const refuse = (limit: QuotaLimit) => ({ ok: false as const, limit, rowsWritten: 0 });
  if (userCount >= limits.userUploadsPerHour) return refuse("user_uploads_per_hour");
  if (u.uploadsDay >= limits.deploymentUploadsPerDay) return refuse("deployment_uploads_per_day");
  if (u.classAMonth >= limits.monthlyUploads) return refuse("monthly_uploads");
  const stored = Math.max(0, u.storedBytes - freed) + bytes;
  if (bytes > 0 && stored > limits.storageCapBytes) return refuse("storage");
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
        "INSERT INTO user_uploads (user_id, hour, count) VALUES (?, ?, ?) ON CONFLICT (user_id) DO UPDATE SET hour = excluded.hour, count = excluded.count",
        userId,
        hour,
        userCount + 1,
      ).rowsWritten,
  );
  return { ok: true, rowsWritten };
}

/**
 * Returns a reservation's bytes after a failed put or add. Only the bytes: the upload still counts
 * against the rate limits and the month (a failed put may still have been a Class A operation, and
 * failing must not dodge a limit). 1 row.
 */
export function releaseUpload(sql: SqlStorage, bytes: number): number {
  return sql.exec(
    "UPDATE usage SET stored_bytes = max(0, stored_bytes - ?), reserved_total = max(0, reserved_total - ?) WHERE id = 1",
    bytes,
    bytes,
  ).rowsWritten;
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

type SweepRow = { due_at: number; running: number; cursor: string | null; listed_bytes: number; reserved_at_start: number };

export function readSweep(sql: SqlStorage): SweepRow {
  return sql.exec<SweepRow>("SELECT due_at, running, cursor, listed_bytes, reserved_at_start FROM sweep WHERE id = 1").one();
}

/**
 * One page of the reconcile sweep: lists `FILES` from the saved cursor and adds up the sizes. A page
 * with more after it saves its progress (1 row); the last page sets stored bytes to what R2 holds plus
 * the bytes reserved since the sweep started (an upload in flight may not be listed yet), and ends the
 * sweep (2 rows). Over-counting while a sweep runs fails closed and is corrected by the next one.
 */
export async function sweepPage(storage: DurableObjectStorage, files: R2Bucket, now: number, pageSize = SWEEP_PAGE_SIZE): Promise<{ done: boolean; rowsWritten: number }> {
  const sql = storage.sql;
  let sweep = readSweep(sql);
  if (sweep.running === 0) {
    sweep = { due_at: nextSweepAt(now), running: 1, cursor: null, listed_bytes: 0, reserved_at_start: readUsage(sql, now).reservedTotal };
  }
  const page = await files.list({ limit: pageSize, ...(sweep.cursor === null ? {} : { cursor: sweep.cursor }) });
  const listed = sweep.listed_bytes + page.objects.reduce((sum, o) => sum + o.size, 0);
  if (page.truncated) {
    const rowsWritten = sql.exec(
      "UPDATE sweep SET due_at = ?, running = 1, cursor = ?, listed_bytes = ?, reserved_at_start = ? WHERE id = 1",
      sweep.due_at,
      page.cursor,
      listed,
      sweep.reserved_at_start,
    ).rowsWritten;
    return { done: false, rowsWritten };
  }
  // Read after the list's await: reservations made meanwhile count.
  const reservedSince = Math.max(0, readUsage(sql, now).reservedTotal - sweep.reserved_at_start);
  const rowsWritten = storage.transactionSync(
    () =>
      sql.exec("UPDATE usage SET stored_bytes = ? WHERE id = 1", listed + reservedSince).rowsWritten +
      sql.exec("UPDATE sweep SET due_at = ?, running = 0, cursor = NULL, listed_bytes = 0, reserved_at_start = 0 WHERE id = 1", sweep.due_at)
        .rowsWritten,
  );
  return { done: true, rowsWritten };
}

/** Cold for the first invocation this object isolate handles, warm after (tail/trace.ts). */
const isolateStart = new IsolateStart();

export class QuotaObject extends DurableObject<Env> {
  /** Download reads counted since the last flush, in `pendingMonth`. Lost if the object is evicted. */
  private pendingReads = 0;
  private pendingMonth = "";
  /** When the alarm flushes `pendingReads`; null while there are none. */
  private flushDueAt: number | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      migrate(ctx.storage, QUOTA_MIGRATIONS);
      // The daily sweep needs a standing alarm; one is set the first time the object starts with R2 on.
      if ((await ctx.storage.getAlarm()) === null) await this.arm();
    });
  }

  /** Reserves an upload of `bytes` (replacing `freed` bytes: an avatar's previous size) against `limits`. */
  async reserve(userId: string, bytes: number, limits: UploadLimits, freed = 0): Promise<QuotaVerdict> {
    markRoute(this.env, "quota rpc reserve", isolateStart.next());
    const r = reserveUpload(this.ctx.storage, userId, bytes, freed, limits, Date.now());
    return r.ok ? { ok: true } : { ok: false, limit: r.limit };
  }

  /** Returns a failed upload's bytes (never its count against the rate limits). */
  async release(bytes: number): Promise<void> {
    markRoute(this.env, "quota rpc release", isolateStart.next());
    releaseUpload(this.ctx.storage.sql, bytes);
  }

  /** Subtracts the bytes of objects deleted after an `attachment.remove`. */
  async removed(bytes: number): Promise<void> {
    markRoute(this.env, "quota rpc removed", isolateStart.next());
    removeBytes(this.ctx.storage.sql, bytes);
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
    if (this.flushDueAt === null) {
      this.flushDueAt = now + FLUSH_DELAY_MS;
      await this.arm();
    }
    return { ok: true };
  }

  /** Starts the reconcile sweep now instead of at its daily time (for Task 4.2 and tests). */
  async startSweep(): Promise<void> {
    markRoute(this.env, "quota rpc startSweep", isolateStart.next());
    this.ctx.storage.sql.exec("UPDATE sweep SET due_at = ? WHERE id = 1 AND running = 0", Date.now());
    await this.arm();
  }

  /**
   * The one alarm: flushes the download counts if there are any, runs one sweep page if a sweep is
   * running or due, then arms itself for whichever is due next.
   */
  override async alarm(): Promise<void> {
    markRoute(this.env, "quota alarm", isolateStart.next());
    const now = Date.now();
    if (this.pendingReads > 0) this.flush();
    const files = this.env.FILES;
    if (files !== undefined) {
      const sweep = readSweep(this.ctx.storage.sql);
      if (sweep.running === 1 || now >= sweep.due_at) await sweepPage(this.ctx.storage, files, now);
    }
    // The alarm that is running counts as set until it returns: set the next one whatever it was.
    await this.arm(true);
  }

  private flush(): void {
    flushReads(this.ctx.storage.sql, this.pendingMonth, this.pendingReads);
    this.pendingReads = 0;
    this.flushDueAt = null;
  }

  /**
   * Sets the alarm to the earliest pending time: the flush while there are unflushed counts; the sweep
   * now while one is running, else at its daily time (only with R2 on: without it nothing is stored).
   */
  private async arm(replace = false): Promise<void> {
    const due: number[] = [];
    if (this.pendingReads > 0 && this.flushDueAt !== null) due.push(this.flushDueAt);
    if (this.env.FILES !== undefined) {
      const sweep = readSweep(this.ctx.storage.sql);
      due.push(sweep.running === 1 ? Date.now() : sweep.due_at);
    }
    if (due.length === 0) return;
    const next = Math.min(...due);
    const armed = await this.ctx.storage.getAlarm();
    if (replace || armed === null || next < armed) await this.ctx.storage.setAlarm(next);
  }
}
