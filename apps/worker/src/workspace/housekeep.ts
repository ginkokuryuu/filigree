// Task 4.2: per-object housekeeping (pruning sync_log, applied_tx, trash, notifications, removed_members).
// Runs in bounded batches under the 10 ms CPU limit; if more rows remain, records `meta.housekeep_due` and
// returns the next alarm time to `WorkspaceObject.alarm()`'s multiplexer (Task 3.4).
//
// Invariants:
// - Never delete the newest `sync_log` row (decision 0003: emptying `sync_log` would restart `sync_id` at 1).
// - Never prune `sync_log` below `meta.split_floor` (an active Task 4.3 split's copy position).
// - Prune `applied_tx` by `created_at`, never by `tx_id` order (Spike 0.8: skewed client clocks).
// - Trash purge hard-deletes issues deleted > 30 days ago via `issues_deleted` partial index and logs `delete`
//   changes for the issue and its logged children (`comment`, `issue_label`, `attachment`; `activity` is not logged,
//   decision 0004 rule 9), broadcasts them to open sockets, and best-effort deletes their R2 attachment objects.
import { NOTIFICATION_RETENTION_DAYS, type Actor } from "@filigree/sync";
import { attachmentKey } from "../config/attachments";
import type { Env } from "../env";
import { quotaStub } from "../quota/stub";
import { appendChange, CountingSql, type LoggedChange } from "./apply";

const DAY_MS = 86_400_000;
export const LOG_RETENTION_MS = 30 * DAY_MS;
export const TRASH_RETENTION_MS = 30 * DAY_MS;
export const NOTIFICATION_RETENTION_MS = NOTIFICATION_RETENTION_DAYS * DAY_MS;
/** `removed_members` tombstones are only needed for `REMOVED_MEMBER_HOLD_MS` (10 min); prune after 1 day. */
export const TOMBSTONE_RETENTION_MS = DAY_MS;

export const HOUSEKEEP_SYNC_BATCH = 500;
export const HOUSEKEEP_TX_BATCH = 500;
export const HOUSEKEEP_TRASH_BATCH = 10;
export const HOUSEKEEP_NOTIFY_BATCH = 500;
export const HOUSEKEEP_TIME_BUDGET_MS = 6;
export const HOUSEKEEP_RETRY_MS = 100;

export const HOUSEKEEP_DUE_KEY = "housekeep_due";
export const SPLIT_FLOOR_KEY = "split_floor";

const SYSTEM_ACTOR: Actor = { userId: "system", via: "housekeeping" };

export type HousekeepEnv = Partial<Pick<Env, "FILES" | "QUOTA">>;

export type HousekeepResult = {
  more: boolean;
  syncLogDeleted: number;
  appliedTxDeleted: number;
  trashPurged: number;
  notificationsDeleted: number;
  tombstonesDeleted: number;
  prunedFloor: number;
  purgedChanges: LoggedChange[];
  r2Deletes: { key: string; bytes: number }[];
};

/** Next wanted alarm time if a previous housekeeping run left more batches, or null. */
export function housekeepNext(sql: SqlStorage): number | null {
  const row = sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", HOUSEKEEP_DUE_KEY).toArray()[0];
  if (row === undefined) return null;
  const at = Number(row.value);
  return Number.isFinite(at) ? at : Date.now();
}

/**
 * Runs one CPU-bounded housekeeping step inside the object. Sets `meta.housekeep_due` when more work remains
 * and clears it when done. Caller broadcasts `purgedChanges` and runs best-effort R2 deletes after commit.
 */
export function housekeepStep(storage: DurableObjectStorage, now: number): HousekeepResult {
  const sql = storage.sql;
  const started = performance.now();
  const logCutoff = now - LOG_RETENTION_MS;
  const trashCutoff = now - TRASH_RETENTION_MS;
  const notifyCutoff = now - NOTIFICATION_RETENTION_MS;
  const tombstoneCutoff = now - TOMBSTONE_RETENTION_MS;

  let syncLogDeleted = 0;
  let appliedTxDeleted = 0;
  let trashPurged = 0;
  let notificationsDeleted = 0;
  let tombstonesDeleted = 0;
  let more = false;
  const purgedChanges: LoggedChange[] = [];
  const r2Deletes: { key: string; bytes: number }[] = [];

  const workspaceId = sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'workspace_id'").toArray()[0]?.value ?? "";
  let prunedFloor = Number(sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'pruned_floor'").toArray()[0]?.value ?? "0");

  const overBudget = () => performance.now() - started >= HOUSEKEEP_TIME_BUDGET_MS;

  // 1. Prune `sync_log` older than 30 days, never deleting the newest row and never crossing `meta.split_floor`.
  if (!overBudget()) {
    const syncRes = storage.transactionSync(() => {
      const maxId = sql.exec<{ m: number }>("SELECT COALESCE(MAX(sync_id), 0) AS m FROM sync_log").one().m;
      const splitFloorRaw = sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", SPLIT_FLOOR_KEY).toArray()[0]?.value;
      const splitFloor = splitFloorRaw !== undefined && Number.isFinite(Number(splitFloorRaw)) ? Number(splitFloorRaw) : Infinity;
      const ceiling = Math.min(maxId, splitFloor);
      if (ceiling <= 0) return { deleted: 0, hitBatch: false, floor: prunedFloor };
      const ids = sql
        .exec<{ sync_id: number }>(
          "SELECT sync_id FROM sync_log WHERE created_at < ? AND sync_id < ? ORDER BY sync_id LIMIT ?",
          logCutoff,
          ceiling,
          HOUSEKEEP_SYNC_BATCH,
        )
        .toArray()
        .map((r) => r.sync_id);
      if (ids.length === 0) return { deleted: 0, hitBatch: false, floor: prunedFloor };
      const lastId = ids[ids.length - 1]!;
      sql.exec("DELETE FROM sync_log WHERE sync_id <= ? AND created_at < ? AND sync_id < ?", lastId, logCutoff, ceiling);
      const minRemaining = sql.exec<{ m: number | null }>("SELECT MIN(sync_id) AS m FROM sync_log").one().m;
      const nextFloor = minRemaining !== null ? Math.max(prunedFloor, minRemaining) : prunedFloor;
      if (nextFloor > prunedFloor) {
        sql.exec("INSERT INTO meta (key, value) VALUES ('pruned_floor', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", String(nextFloor));
      }
      return { deleted: ids.length, hitBatch: ids.length === HOUSEKEEP_SYNC_BATCH, floor: nextFloor };
    });
    syncLogDeleted = syncRes.deleted;
    prunedFloor = syncRes.floor;
    if (syncRes.hitBatch) more = true;
  } else {
    more = true;
  }

  // 2. Prune `applied_tx` older than 30 days by `created_at` (never by `tx_id` order).
  if (!overBudget()) {
    const txRes = storage.transactionSync(() => {
      const ids = sql
        .exec<{ tx_id: string }>("SELECT tx_id FROM applied_tx WHERE created_at < ? LIMIT ?", logCutoff, HOUSEKEEP_TX_BATCH)
        .toArray()
        .map((r) => r.tx_id);
      if (ids.length === 0) return { deleted: 0, hitBatch: false };
      sql.exec("DELETE FROM applied_tx WHERE tx_id IN (SELECT value FROM json_each(?))", JSON.stringify(ids));
      return { deleted: ids.length, hitBatch: ids.length === HOUSEKEEP_TX_BATCH };
    });
    appliedTxDeleted = txRes.deleted;
    if (txRes.hitBatch) more = true;
  } else {
    more = true;
  }

  // 3. Purge trash older than 30 days via `issues_deleted` partial index (logs deletes for issue & logged children).
  if (!overBudget()) {
    const trashRes = storage.transactionSync(() => {
      const db = new CountingSql(sql);
      const due = db.all<{ id: string; project_id: string }>(
        "SELECT id, project_id FROM issues WHERE deleted_at IS NOT NULL AND deleted_at < ? ORDER BY deleted_at LIMIT ?",
        trashCutoff,
        HOUSEKEEP_TRASH_BATCH,
      );
      if (due.length === 0) return { purged: 0, hitBatch: false };
      const txId = `purge:${now}:${crypto.randomUUID().slice(0, 8)}`;
      for (const issue of due) {
        const comments = db.all<{ id: string }>("SELECT id FROM comments WHERE issue_id = ?", issue.id);
        for (const c of comments) {
          purgedChanges.push(
            appendChange(db, { txId, actor: SYSTEM_ACTOR, entity: "comment", entityId: c.id, projectId: issue.project_id, action: "delete", data: {} }, now),
          );
        }
        const links = db.all<{ label_id: string }>("SELECT label_id FROM issue_labels WHERE issue_id = ?", issue.id);
        for (const l of links) {
          purgedChanges.push(
            appendChange(
              db,
              { txId, actor: SYSTEM_ACTOR, entity: "issue_label", entityId: `${issue.id}\u0000${l.label_id}`, projectId: issue.project_id, action: "delete", data: {} },
              now,
            ),
          );
        }
        const attachments = db.all<{ id: string; size: number; removed_at: number | null }>(
          "SELECT id, size, removed_at FROM attachments WHERE issue_id = ?",
          issue.id,
        );
        for (const a of attachments) {
          if (a.removed_at === null) {
            purgedChanges.push(
              appendChange(db, { txId, actor: SYSTEM_ACTOR, entity: "attachment", entityId: a.id, projectId: issue.project_id, action: "delete", data: {} }, now),
            );
            if (workspaceId !== "") r2Deletes.push({ key: attachmentKey(workspaceId, a.id), bytes: a.size });
          }
        }
        purgedChanges.push(
          appendChange(db, { txId, actor: SYSTEM_ACTOR, entity: "issue", entityId: issue.id, projectId: issue.project_id, action: "delete", data: {} }, now),
        );
        db.all("DELETE FROM comments WHERE issue_id = ?", issue.id);
        db.all("DELETE FROM issue_labels WHERE issue_id = ?", issue.id);
        db.all("DELETE FROM attachments WHERE issue_id = ?", issue.id);
        db.all("DELETE FROM activity WHERE issue_id = ?", issue.id);
        db.all("DELETE FROM issues WHERE id = ?", issue.id);
      }
      return { purged: due.length, hitBatch: due.length === HOUSEKEEP_TRASH_BATCH };
    });
    trashPurged = trashRes.purged;
    if (trashRes.hitBatch) more = true;
  } else {
    more = true;
  }

  // 4. Prune notifications older than `NOTIFICATION_RETENTION_DAYS` (90), read or unread.
  if (!overBudget()) {
    const notifyRes = storage.transactionSync(() => {
      const rows = sql
        .exec<{ user_id: string; created_at: number; id: string }>(
          "SELECT user_id, created_at, id FROM notifications WHERE created_at < ? LIMIT ?",
          notifyCutoff,
          HOUSEKEEP_NOTIFY_BATCH,
        )
        .toArray();
      if (rows.length === 0) return { deleted: 0, hitBatch: false };
      for (const r of rows) {
        sql.exec("DELETE FROM notifications WHERE user_id = ? AND created_at = ? AND id = ?", r.user_id, r.created_at, r.id);
      }
      return { deleted: rows.length, hitBatch: rows.length === HOUSEKEEP_NOTIFY_BATCH };
    });
    notificationsDeleted = notifyRes.deleted;
    if (notifyRes.hitBatch) more = true;
  } else {
    more = true;
  }

  // 5. Prune expired `removed_members` tombstones (schema v11).
  if (!overBudget()) {
    const cursor = sql.exec("DELETE FROM removed_members WHERE removed_at < ?", tombstoneCutoff);
    cursor.toArray();
    tombstonesDeleted = cursor.rowsWritten;
  } else {
    more = true;
  }

  if (more) {
    sql.exec(
      "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
      HOUSEKEEP_DUE_KEY,
      String(now + HOUSEKEEP_RETRY_MS),
    );
  } else {
    sql.exec("DELETE FROM meta WHERE key = ?", HOUSEKEEP_DUE_KEY);
  }

  return {
    more,
    syncLogDeleted,
    appliedTxDeleted,
    trashPurged,
    notificationsDeleted,
    tombstonesDeleted,
    prunedFloor,
    purgedChanges,
    r2Deletes,
  };
}

/** Best-effort deletion of purged issues' R2 attachment objects and byte subtraction in `QuotaObject`. */
export async function deletePurgedAttachments(env: HousekeepEnv, items: readonly { key: string; bytes: number }[]): Promise<void> {
  if (items.length === 0 || env.FILES === undefined) return;
  let freed = 0;
  for (const { key, bytes } of items) {
    try {
      await env.FILES.delete(key);
      freed += bytes;
    } catch (e) {
      console.error("filigree: deleting purged attachment from R2 failed", key, e);
    }
  }
  if (freed > 0 && env.QUOTA !== undefined) {
    try {
      await quotaStub({ QUOTA: env.QUOTA }).removed(freed);
    } catch (e) {
      console.error("filigree: subtracting purged attachment bytes failed", freed, e);
    }
  }
}

/** Returns which of `ids` currently have a live (non-removed) `attachments` row in this object (Task 4.2 orphan sweep). */
export function liveAttachmentIdsIn(sql: SqlStorage, ids: readonly string[]): string[] {
  if (ids.length === 0) return [];
  return sql
    .exec<{ id: string }>(
      "SELECT id FROM attachments WHERE removed_at IS NULL AND id IN (SELECT value FROM json_each(?))",
      JSON.stringify(ids),
    )
    .toArray()
    .map((r) => r.id);
}
