// Task 3.4: the FTS5 index over existing issues, filled after the v9 migration without corrupting it.
//
// The migration creates `issues_fts` (external content over `issues`) and its triggers but indexes nothing
// (a migration never backfills rows, and about 5,000 staging issues would far exceed 10 ms in the constructor).
// It records `meta.fts_backfill = { upTo, done, day, rowsToday }`: rowids in `(done, upTo]` are not indexed yet.
// The triggers skip exactly those rows (an FTS5 'delete' of a document it never indexed corrupts an
// external-content index), and `ftsBackfillStep` indexes them in ascending order, one bounded batch per alarm,
// advancing `done` in the same transaction. A row edited before the backfill reaches it is indexed with its
// text at that time.

/** The `meta` key of the backfill's state. */
export const FTS_BACKFILL_KEY = "fts_backfill";

/**
 * Most issues the backfill indexes per UTC day: half of decision 0003's 10,000-row reserve for writes that are
 * not edits. Each indexed issue writes 1 counted row (a virtual-table write counts as one row written).
 */
export const FTS_BACKFILL_ROWS_PER_DAY = 5_000;

/**
 * Most issues per batch (one alarm), so 100 alarms index a day's cap. Measured in the workers pool
 * (`apps/worker/test/fts-backfill.timing.ts`, the `loadtest` seed's text, about 15.7 KB per 50 issues): median
 * 1 ms, 8th of 9 at 2-4 ms, against the 7 ms design line. 100 issues measured 4-5 ms (8th of 9), which leaves
 * too little margin for a slower Cloudflare CPU. At depth (4,500 documents already indexed, so automerge works on a
 * deeper segment tree) the 8th of 9 is 3-4 ms.
 */
export const FTS_BACKFILL_BATCH_ROWS = 50;

/**
 * Most text per batch, in UTF-8 bytes of title plus description: a batch of long descriptions stops early.
 * Always at least one issue, however long. Production workerd does not advance the clock during a
 * synchronous batch, so this, not the time check, is what bounds a batch of long text on Cloudflare.
 * Measured: 12 issues of 2,000-character descriptions per batch, median 1 ms, 8th of 9 at 1-2 ms.
 */
export const FTS_BACKFILL_BATCH_BYTES = 24 * 1024;

/** The time check: a batch stops once this much wall time has passed (where the clock moves: locally). */
export const FTS_BACKFILL_BATCH_MS = 5;

/**
 * Issues per INSERT statement inside a batch; the time check runs between statements. One statement per issue
 * cost about four times as much (a 50-issue batch took 3-4 ms at the median).
 */
const FTS_BACKFILL_CHUNK_ROWS = 10;

/** The backfill's state, stored as JSON in `meta`. `day` is the UTC day (`YYYY-MM-DD`) `rowsToday` counts. */
export type FtsBackfill = { upTo: number; done: number; day: string; rowsToday: number };

const DAY_MS = 86_400_000;
export const utcDay = (now: number): string => new Date(now).toISOString().slice(0, 10);
/** The first moment of the UTC day after `now`'s. */
const nextDayStart = (now: number): number => (Math.floor(now / DAY_MS) + 1) * DAY_MS;

/** `meta.fts_backfill`, or null on an object without it (none after v9: the migration writes it). */
export function readFtsBackfill(sql: SqlStorage): FtsBackfill | null {
  const row = sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", FTS_BACKFILL_KEY).toArray()[0];
  return row ? (JSON.parse(row.value) as FtsBackfill) : null;
}

/** When the backfill wants to run next: null once done, the next UTC day once today's cap is spent, else now. */
export function ftsBackfillNext(sql: SqlStorage, now = Date.now()): number | null {
  const state = readFtsBackfill(sql);
  if (state === null || state.done >= state.upTo) return null;
  if (state.day === utcDay(now) && state.rowsToday >= FTS_BACKFILL_ROWS_PER_DAY) return nextDayStart(now);
  return now;
}

export type FtsBatch = {
  /** Issues indexed by this batch. */
  indexed: number;
  /** Rows written, as billed: the index writes and the `meta` update. */
  rowsWritten: number;
  /** When the backfill wants to run again (as `ftsBackfillNext`). */
  next: number | null;
};

export type FtsBatchOptions = { now?: number; maxRows?: number; maxBytes?: number; maxMs?: number };

/**
 * One batch: indexes the next rowids in `(done, upTo]`, in ascending order, until `maxRows` issues,
 * `maxBytes` of text or `maxMs` of wall time (whichever comes first), or today's
 * `FTS_BACKFILL_ROWS_PER_DAY`, and advances `done` in the same transaction. Writes nothing when the
 * backfill is done or today's cap is spent.
 */
export function ftsBackfillBatch(storage: DurableObjectStorage, opts: FtsBatchOptions = {}): FtsBatch {
  const now = opts.now ?? Date.now();
  const maxRows = opts.maxRows ?? FTS_BACKFILL_BATCH_ROWS;
  const maxBytes = opts.maxBytes ?? FTS_BACKFILL_BATCH_BYTES;
  const maxMs = opts.maxMs ?? FTS_BACKFILL_BATCH_MS;
  const sql = storage.sql;
  return storage.transactionSync(() => {
    const state = readFtsBackfill(sql);
    if (state === null || state.done >= state.upTo) return { indexed: 0, rowsWritten: 0, next: null };
    const today = utcDay(now);
    const rowsToday = state.day === today ? state.rowsToday : 0;
    const room = Math.min(maxRows, FTS_BACKFILL_ROWS_PER_DAY - rowsToday);
    if (room <= 0) return { indexed: 0, rowsWritten: 0, next: nextDayStart(now) };

    const started = performance.now();
    // Sizes first, so a long description is read only when it is indexed.
    const candidates = sql
      .exec<{ rowid: number; bytes: number }>(
        `SELECT rowid, coalesce(octet_length(title), 0) + coalesce(octet_length(description), 0) AS bytes FROM issues
         WHERE rowid > ? AND rowid <= ? ORDER BY rowid LIMIT ?`,
        state.done,
        state.upTo,
        room,
      )
      .toArray();
    // The candidates the byte bound admits (at least one), indexed a chunk per statement with the time check
    // between chunks. A chunk's rows are every row in its rowid range: the candidates are consecutive.
    let take = 0;
    for (let bytes = 0; take < candidates.length; take++) {
      bytes += candidates[take]!.bytes;
      if (take > 0 && bytes > maxBytes) break;
    }
    let rowsWritten = 0;
    let done = state.done;
    let indexed = 0;
    while (indexed < take && (indexed === 0 || performance.now() - started < maxMs)) {
      const end = Math.min(take, indexed + FTS_BACKFILL_CHUNK_ROWS) - 1;
      const cursor = sql.exec(
        "INSERT INTO issues_fts (rowid, title, description) SELECT rowid, title, description FROM issues WHERE rowid > ? AND rowid <= ?",
        done,
        candidates[end]!.rowid,
      );
      cursor.toArray();
      rowsWritten += cursor.rowsWritten;
      done = candidates[end]!.rowid;
      indexed = end + 1;
    }
    // Every rowid up to `upTo` was seen when the query came back short and all of it was indexed (gaps are
    // rows deleted before the backfill reached them).
    if (indexed === candidates.length && candidates.length < room) done = state.upTo;
    const next: FtsBackfill = { upTo: state.upTo, done, day: today, rowsToday: rowsToday + indexed };
    const cursor = sql.exec("UPDATE meta SET value = ? WHERE key = ?", JSON.stringify(next), FTS_BACKFILL_KEY);
    cursor.toArray();
    rowsWritten += cursor.rowsWritten;
    const more = done < state.upTo;
    return { indexed, rowsWritten, next: !more ? null : next.rowsToday >= FTS_BACKFILL_ROWS_PER_DAY ? nextDayStart(now) : now };
  });
}

/** The alarm job: one batch; returns when it wants to run next, or null once the index is complete. */
export function ftsBackfillStep(storage: DurableObjectStorage, now = Date.now()): number | null {
  return ftsBackfillBatch(storage, { now }).next;
}

/** Free-text search before the index is complete (3.6 answers 503 `{ error: "index_building", progress }`). */
export class IndexBuildingError extends Error {
  constructor(readonly progress: number) {
    super(`the search index is still being built (${Math.floor(progress * 100)} %)`);
    this.name = "IndexBuildingError";
  }
}

/**
 * Throws `IndexBuildingError` while the backfill has rows left (`progress = done / upTo`, 0–1). Every server
 * search with free text (`hasFreeText`) calls it first; structured-only queries run normally.
 */
export function assertFtsReady(sql: SqlStorage): void {
  const state = readFtsBackfill(sql);
  if (state !== null && state.done < state.upTo) throw new IndexBuildingError(state.upTo > 0 ? state.done / state.upTo : 0);
}
