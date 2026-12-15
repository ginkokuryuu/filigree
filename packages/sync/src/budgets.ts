import type { Op } from "./protocol";

/**
 * Maximum `rowsWritten` of a one-op transaction (decision 0003, Task 2.1 column). For `issue.update`
 * this means a one-field patch. Tasks 3.4 and 3.8 raise or add values as their schema lands. Counted
 * per statement (index entries included):
 * - `issue.create` 10: counter 1, issue 6 (row, `id` autoindex, `UNIQUE (project_id, number)`, 3 indexes),
 *   the FTS5 index 1 (Task 3.4's insert trigger), `sync_log` 1, `applied_tx` 1; no `activity` row.
 * - `issue.update` 7 (a state or assignee change, the heaviest field): issue 4 (row, both composite
 *   indexes, `updated_at` index), `activity` 1, `sync_log` 1, `applied_tx` 1. Priority costs 5; title and
 *   description 7 (5, plus Task 3.4's update trigger: the FTS5 'delete' of the old document and the insert of
 *   the new, 1 each; it fires only on those two columns).
 * - `comment.create` 7: comment 2 (row, `(issue_id, created_at)` index), issue `updated_at` 2, `sync_log` 2,
 *   `applied_tx` 1.
 * - `comment.update` 3: comment 1, `sync_log` 1, `applied_tx` 1.
 * - `issue.addLabel` and `issue.removeLabel` 7: link 1, issue `updated_at` 2, `activity` 1, `sync_log` 2,
 *   `applied_tx` 1. As a no-op (the label already on, or not on, the issue): `applied_tx` 1.
 * - `label.create` 4: label 2 (row, `id` autoindex), `sync_log` 1, `applied_tx` 1.
 * - `label.update` 3: label 1, `sync_log` 1, `applied_tx` 1.
 *
 * Task 2.2 (workspace ops, admin-rare; measured):
 * - `member.setRole` 3: member 1 (`role` is not indexed), `sync_log` 1, `applied_tx` 1.
 * - `member.remove` 3 with no `project_members` row: member 1 (a delete counts the row, not its
 *   autoindex entry), `sync_log` 1, `applied_tx` 1; plus `PROJECT_MEMBER_DELETE_BUDGET` per
 *   `project_members` row deleted.
 * - `project.create` 27: project 3 (the row, its `id` and `key` autoindexes), counter 1, 7 states × 2
 *   (the row and its `id` autoindex), `sync_log` 8 (the project and its 7 states), `applied_tx` 1.
 * - `project.update` 4 (a new key, the heaviest field): project 2 (the row and its `key` autoindex
 *   entry), `sync_log` 1, `applied_tx` 1. Name, visibility and colour cost 3.
 * - `project.setMembers` 1 for a set that changes nothing (`applied_tx` only); plus
 *   `PROJECT_MEMBER_INSERT_BUDGET` per user added and `PROJECT_MEMBER_DELETE_BUDGET` per user removed.
 *
 * Task 2.3 (measured):
 * - `attachment.add` 4: attachment 2 (the `WITHOUT ROWID` row and its `issue_id` index entry), `sync_log` 1,
 *   `applied_tx` 1. The issue's `updated_at` is not touched.
 * - `attachment.remove` 3: the row's `removed_at` 1 (not indexed), `sync_log` 1, `applied_tx` 1. A removed
 *   attachment again: `applied_tx` 1.
 * The quota object's rows (`QuotaObject`, apps/worker/src/quota) are counted there: 2 per upload.
 *
 * Task 2.4 (measured):
 * - `notification.markRead` 2: the notification's `read_at` 1 (no index holds it), `applied_tx` 1. No
 *   `sync_log` change. Already read: `applied_tx` 1.
 *
 * Task 3.8 (measured, `apps/worker/test/trash.test.ts`):
 * - `issue.delete` 6: issue 3 (the row, its `updated_at` index entry, its new `issues_deleted` partial-index
 *   entry), `activity` 1, `sync_log` 1, `applied_tx` 1. Decision 0003's 5 plus the partial-index entry.
 * - `issue.restore` 5: as a delete, less one: leaving the partial index is not counted (a delete counts the
 *   row, not its index entry, as with `member.remove`). A live issue: `applied_tx` 1.
 * - `issue.archive` 5 either way: issue 2 (the row and `updated_at`; `archived_at` is not indexed),
 *   `activity` 1, `sync_log` 1, `applied_tx` 1. Already so: `applied_tx` 1.
 * - `project.archive` and `label.archive` 3: the row's `archived_at` 1 (not indexed), `sync_log` 1,
 *   `applied_tx` 1. Already so: `applied_tx` 1.
 *
 * Task 3.7 (measured, `apps/worker/test/saved-searches.test.ts`): `saved_searches` is `WITHOUT ROWID` on `id` with
 * no other index, so its row costs 1.
 * - `savedSearch.create` 3: the row 1, `sync_log` 1, `applied_tx` 1.
 * - `savedSearch.update` 4 when it unshares (the members who lose the search get a `delete`: `sync_log` 2); 3
 *   otherwise, sharing included (logged as one `insert` of the row).
 * - `savedSearch.delete` 3: the row 1, `sync_log` 1, `applied_tx` 1.
 * An owner's or admin's unshare or delete of another member's shared view (fix round 1, M2) writes the same rows.
 */
export const ROWS_WRITTEN_BUDGET: Record<Op["kind"], number> = {
  "issue.create": 10,
  "issue.update": 7,
  "issue.addLabel": 7,
  "issue.removeLabel": 7,
  "comment.create": 7,
  "comment.update": 3,
  "label.create": 4,
  "label.update": 3,
  "member.setRole": 3,
  "member.remove": 3,
  "project.create": 27,
  "project.update": 4,
  "project.setMembers": 1,
  "notification.markRead": 2,
  "attachment.add": 4,
  "attachment.remove": 3,
  "issue.delete": 6,
  "issue.restore": 5,
  "issue.archive": 5,
  "project.archive": 3,
  "label.archive": 3,
  "savedSearch.create": 3,
  "savedSearch.update": 4,
  "savedSearch.delete": 3,
  // An issue with no children; each child adds up to `ISSUE_MOVE_PER_CHILD` (Task 3.10).
  "issue.move": 9,
};

/**
 * Task 3.10 (measured, `apps/worker/test/mcp.test.ts`): rows written by an `issue.move` of an issue with no comment,
 * label link, attachment or activity row: the counter 1, the issue 5 (its row and the index entries its new `project_id`,
 * `number`, `state_id` and `updated_at` change), `sync_log` 2 (the insert under the target
 * and the delete under the source), `applied_tx` 1.
 */
export const ISSUE_MOVE_BASE = 9;
/**
 * Most rows one child of a moved issue adds (measured): a comment, label link or attachment 3 (its row's `project_id`
 * 1, not in any index, and its insert and delete in `sync_log` 2); an `activity` row 1 (rewritten, never logged).
 */
export const ISSUE_MOVE_PER_CHILD = 3;
/**
 * The most children (comments, label links, attachments and activity rows together) an `issue.move` takes; a larger
 * one is refused with `invalid` until Task 4.3's Workflow path moves it in steps. Measured in the workers pool as the whole
 * commit event (parse, apply, the broadcast of 2 changes per logged child to three sockets;
 * `apps/worker/test/move-cpu.timing.ts`, every child a comment, label link or attachment, the costly kind), 8th of 9
 * runs: 100 children 5-6 ms, 150 children 6-7 ms, 200 children (the proposed cap) 7-8 ms, over the 7 ms design line.
 * As for `BULK_TX_MAX_ISSUES`, the cap keeps a margin for a slower Cloudflare CPU. Rows written: at most
 * `ISSUE_MOVE_BASE + ISSUE_MOVE_PER_CHILD × 100` = 309.
 */
export const ISSUE_MOVE_MAX_CHILDREN = 100;

/**
 * Rows written per notification row, on top of the notifying edit's own transaction (written after its
 * commit, outside `applyTransaction`; decision 0003): `notifications` is clustered `WITHOUT ROWID` on
 * `(user_id, created_at, id)` with no other index, so 1 per recipient. With its later
 * `notification.markRead` (2) a notification costs 3 rows, and 4 once Task 4.2 prunes that markRead's
 * `applied_tx` row.
 */
export const NOTIFICATION_ROW_BUDGET = 1;
/**
 * How long a notification counts (Task 2.4 review): the unread count and the list read only rows newer
 * than this, along the key, so their cost is bounded by one window whatever the table holds. Task 4.2
 * deletes the rows older than it, read or not.
 */
export const NOTIFICATION_RETENTION_DAYS = 90;
/** Notifications per page of `GET /api/w/:id/notifications` (Global Constraints: server lists are paged). */
export const NOTIFICATION_PAGE_SIZE = 50;

/** Rows written per `project_members` row a `project.setMembers` adds: the row and its autoindex 2, its change 1. */
export const PROJECT_MEMBER_INSERT_BUDGET = 3;
/** Rows written per `project_members` row a `member.remove` or `project.setMembers` deletes: the delete 1, its change 1. */
export const PROJECT_MEMBER_DELETE_BUDGET = 2;

/**
 * Maximum `rowsWritten` of an `issue.update` whose patch sets every field (all five changed): issue 4,
 * the FTS5 index 2 (Task 3.4: one trigger run per statement, however many text columns change), `activity` 5,
 * `sync_log` 1, `applied_tx` 1.
 */
export const ISSUE_UPDATE_ALL_FIELDS_BUDGET = 13;

/**
 * Maximum `rowsWritten` of an `issue.update` whose patch sets only `sortOrder` (Task 2.5, measured): the
 * issue row 1 (`sort_order` is not indexed, and `updated_at` is not touched), `sync_log` 1, `applied_tx` 1.
 * No `activity` row, alone or in a mixed patch, so a patch of every field plus `sortOrder` stays at
 * `ISSUE_UPDATE_ALL_FIELDS_BUDGET`.
 */
export const ISSUE_UPDATE_SORT_ORDER_BUDGET = 3;

/**
 * The most issues the bulk bar changes from the browser (layout spec §3, Task 2.5): a change to at most
 * this many selected issues is sent as one transaction per project (or several, see `BULK_TX_MAX_ISSUES`).
 * Above it the bar offers the bulk-edit job (Task 4.6). Equal to the 50-op cap of one transaction.
 */
export const BULK_SELECTION_MAX = 50;

/**
 * The most issues one bulk-bar transaction changes (Task 2.5). Measured in the workers pool as the whole
 * commit event (parse, apply, broadcast to three sockets, the notification write and push;
 * `apps/worker/test/bulk-cpu.timing.ts`, on a desktop machine): a 50-issue assign took 7–10 ms (median 8),
 * over the 7 ms design line; 40 issues 5–8 ms, 30 issues 4–7 ms, 25 issues 4–6 ms (up to 9 under load),
 * 20 issues 3–4 ms. Cloudflare's CPUs may be slower than the machine measured, so the cap keeps the margin:
 * a selection of up to `BULK_SELECTION_MAX` is sent in transactions of at most 20 issues each, per project
 * (three for 50); each is atomic, together they are not. The staging CPU gate runs one at this size
 * (scripts/load-staging.ts).
 */
export const BULK_TX_MAX_ISSUES = 20;

/**
 * The most ops one transaction may carry (final review 2026-12-14), not counting `issue.update`s that set only
 * `sortOrder`. The server refuses a larger one with `invalid` (apply.ts), whoever sends it: the web client, or
 * later an MCP agent (Task 3.10), since the protocol's own limit (`transaction`) is still 50 ops. It is the bulk
 * cap above, one op per issue, and the web client chunks every multi-issue change by it (`applyToIssues`).
 * A `sortOrder`-only update is exempt: the board's rebalance places up to `REBALANCE_MAX` (50) cards in one
 * transaction, which `apps/worker/test/bulk-cpu.timing.ts` measures and which fits the budget (3 rows each,
 * no activity, no notification).
 */
export const TX_MAX_OPS = BULK_TX_MAX_ISSUES;

/**
 * The most `issue.create` ops one transaction may carry (controller ruling, Task 3.10 fix round 1), within
 * `TX_MAX_OPS`. Each create also runs the FTS5 insert trigger (Task 3.4): measured in the workers pool as the whole commit
 * event (`apps/worker/test/bulk-cpu.timing.ts`, a title, a 500-character description and an assignee each), 20 creates
 * took 8-9 ms (8th of 9), over the 7 ms design line; 10 took 5-6 ms. The server refuses more with `invalid`, on the
 * socket and `submit` paths alike (apply.ts); MCP `create_issue` takes at most this many issues a call.
 */
export const TX_MAX_CREATES = 10;

/** Whether `op` counts toward `TX_MAX_OPS`: every op but an `issue.update` that sets only `sortOrder`. */
export function countsTowardTxMax(op: Op): boolean {
  if (op.kind !== "issue.update") return true;
  const fields = Object.keys(op.patch);
  return !(fields.length === 1 && fields[0] === "sortOrder");
}
