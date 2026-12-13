import type { Op } from "./protocol";

/**
 * Maximum `rowsWritten` of a one-op transaction (decision 0003, Task 2.1 column). For `issue.update`
 * this means a one-field patch. Tasks 3.4 and 3.8 raise or add values as their schema lands. Counted
 * per statement (index entries included):
 * - `issue.create` 9: counter 1, issue 6 (row, `id` autoindex, `UNIQUE (project_id, number)`, 3 indexes),
 *   `sync_log` 1, `applied_tx` 1; no `activity` row.
 * - `issue.update` 7 (a state or assignee change, the heaviest field): issue 4 (row, both composite
 *   indexes, `updated_at` index), `activity` 1, `sync_log` 1, `applied_tx` 1. Title, description and
 *   priority cost 5.
 * - `comment.create` 7: comment 2 (row, `(issue_id, created_at)` index), issue `updated_at` 2, `sync_log` 2,
 *   `applied_tx` 1.
 * - `comment.update` 3: comment 1, `sync_log` 1, `applied_tx` 1.
 * - `issue.addLabel` and `issue.removeLabel` 7: link 1, issue `updated_at` 2, `activity` 1, `sync_log` 2,
 *   `applied_tx` 1. As a no-op (the label already on, or not on, the issue): `applied_tx` 1.
 * - `label.create` 4: label 2 (row, `id` autoindex), `sync_log` 1, `applied_tx` 1.
 * - `label.update` 3: label 1, `sync_log` 1, `applied_tx` 1.
 */
export const ROWS_WRITTEN_BUDGET: Record<Op["kind"], number> = {
  "issue.create": 9,
  "issue.update": 7,
  "issue.addLabel": 7,
  "issue.removeLabel": 7,
  "comment.create": 7,
  "comment.update": 3,
  "label.create": 4,
  "label.update": 3,
};

/**
 * Maximum `rowsWritten` of an `issue.update` whose patch sets every field (all five changed): issue 4,
 * `activity` 5, `sync_log` 1, `applied_tx` 1.
 */
export const ISSUE_UPDATE_ALL_FIELDS_BUDGET = 11;
