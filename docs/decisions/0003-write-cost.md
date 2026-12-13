# 0003: Rows written per edit under 100,000 a day

Status: decided 2026-12-11 (Spike 0.8); approved as recommended by the user 2026-12-12; plan edits applied 2026-12-12 after user review. Evidence: `spikes/write-cost/`. `pnpm measure` there prints every table below and writes them to `results/output.md`, with the raw data in `results/raw.json`.

## Question

The Free plan allows **100,000 SQLite rows written a day** per account for Durable Objects (D1 has its own 100,000), and index writes count. What does one transaction of each kind cost when Task 1.6 applies it to the Phase 1 + 2 schema with Task 3.4's FTS5 table? The answer sets `ROWS_WRITTEN_BUDGET` (Task 1.2), which Tasks 1.6 and 2.1 assert, and the edits per day that Task 4.10 simulates. If an issue edit costs more than 10 rows, which index should be dropped or merged?

## Options

- **The schema as the briefs write it** (`spec`):
  - Task 1.5: `sync_log` with `AUTOINCREMENT`, `applied_tx` as a rowid table with `tx_id TEXT PRIMARY KEY`, and `issues` with `UNIQUE(project_id, number)` plus three indexes;
  - Task 2.1: `activity` with `id TEXT PRIMARY KEY` plus an index on `(issue_id, created_at)`, `comments` with `id TEXT PRIMARY KEY` and no index, and `issue_labels` as a rowid table;
  - Task 3.4: FTS5 with `content='issues'`, and insert, delete and update triggers. The update trigger has no column list.
- **Merges that remove a B-tree but keep every access path:**
  - `sync_log` with a plain `INTEGER PRIMARY KEY`, so no `sqlite_sequence` write;
  - `applied_tx` `WITHOUT ROWID`;
  - `activity` `WITHOUT ROWID` with `PRIMARY KEY (issue_id, created_at, id)`. The clustered key replaces both the `id` autoindex and the `(issue_id, created_at)` index;
  - `comments` `WITHOUT ROWID`, plus an index on `(issue_id, created_at)`. That index is new: the issue page and Task 4.1's "latest 20 comments" need it;
  - `issue_labels` `WITHOUT ROWID`.
- **FTS5 variants:**
  - external content with the unrestricted update trigger (3.4 as written);
  - external content with `AFTER UPDATE OF title, description`;
  - contentless (`content=''`, `contentless_delete=1`);
  - a regular FTS5 table;
  - and, on the restricted external-content table, `detail=column`, `detail=none` and `columnsize=0`.
- **Issue index drops:**
  - drop `issues(updated_at)`;
  - drop `issues(assignee_id, state_id)`;
  - take `state_id` out of both composite indexes, leaving `issues(project_id, assignee_id)` and `issues(assignee_id)`.

## What was measured

- **Setup.** Everything ran locally. `pnpm measure` starts the spike Worker through wrangler 4.171.1's `unstable_startWorker`, on workerd 1.20261203.1, without persisted state, and stops it at the end. Nothing was deployed and no account was used. Each of the 14 configurations has its own SQLite-backed Durable Object.
- **Data.** Each object holds 2,000 issues from `tools/seed` (8 projects × 250 issues, 40 members, 5 states per project), plus 10 labels. The configuration's triggers are in place while it loads.
- **Transactions.** Each transaction is one RPC call that runs inside `ctx.storage.transactionSync`, in Task 1.6's order:
  1. read `applied_tx`, the member and the project;
  2. write the entity;
  3. write one `activity` row per changed issue field (2.1);
  4. append one `sync_log` row per changed entity;
  5. insert `applied_tx`.

  The figure is the sum of `cursor.rowsWritten` over every statement, as 1.6 will compute it. Each kind ran 20 times on different issues, and each kind's count was the same in all 20 rounds.
- **Modelling choices.** Where the briefs are silent, the spike assumed the following. They are part of this decision, because the budgets depend on them.
  - `issue.create` increments `projects.issue_counter`. It writes no `activity` row, because `created_at` and `creator_id` already record the creation, and one `sync_log` row. The counter is internal and is not synced.
  - `comment.create`, `issue.addLabel` and `issue.removeLabel` also set `issues.updated_at`. The seed generator does the same for comments, and it keeps Task 4.1's 180-day window and the `updated:` filter correct. So these ops write two `sync_log` rows each: the comment or label link, and the issue. A label change also writes one `activity` row, with field `labels`.
  - `issue.delete` (3.8) sets `deleted_at`, `deleted_by` and `updated_at`, and writes one `activity` row.
  - `activity` is not a `sync_log` entity of its own.
- **FTS5 shadow tables.** After every transaction the object compares FTS5's shadow tables (`_data`, `_idx`, `_docsize`, `_content`, `_config`) with their previous state and counts the rows inserted, changed or deleted. A row rewritten with identical content is not seen, so this is a lower bound.
- **Removed index entries.** `rowsWritten` does not count these, so the harness derives them for every `UPDATE` and `DELETE` from the statement and the live schema. It checks the derivation against `rowsWritten − 1` on every `UPDATE` without triggers.
- **Text length.** Description updates of 100, 1,000, 10,000 and 100,000 characters (the `issueDescription` limit), 5 of each.
- **Long mixed run.** 400 transactions in the working-day mix (below) for each FTS configuration. FTS5 merges segments rarely but in large writes, and this run spreads that cost over many edits.
- **Query cost of the index drops.** 8,000 issues (8 projects × 1,000) with 0–2 labels each. For each query: `EXPLAIN QUERY PLAN` and `cursor.rowsRead` for one page of 50.
- **Pruning.** `DELETE` of the 500 oldest `sync_log` and `applied_tx` rows, and whether `sync_id`s are reused afterwards.

## Numbers

### What `rowsWritten` counts

| Statement | rowsWritten |
|---|---|
| `INSERT`, rowid table with `TEXT PRIMARY KEY` and 2 indexes | 4 (row, autoindex, 2 index entries) |
| `INSERT`, `WITHOUT ROWID` table with no index / with 1 index | 1 / 2 |
| `INSERT`, `INTEGER PRIMARY KEY` / with `AUTOINCREMENT` | 1 / 2 |
| `UPDATE` of a column that is in no index / in 1 index / in 2 indexes | 1 / 2 / 3 |
| `UPDATE` that sets an indexed column to its current value | still 3 |
| `DELETE` of a row that has 3 index entries | 1 |
| `INSERT` that fires a trigger which writes 1 row | 2 |
| Any statement on an FTS5 table: insert of 10 or of 100,000 characters, delete, `'optimize'` | 1 |

So the counter counts one row per table row inserted, updated or deleted, plus one per index entry inserted. Index entries that are removed are not counted. Writes that triggers make are counted with the statement that fired them. **FTS5's shadow tables are not counted**: FTS5 writes them through its own internal statements, and it flushes the segment at commit, outside every cursor. An FTS5 statement costs 1 whatever the text length.

**Sanity check against decision 0002.** Loading a seeded issue with the Task 1.5 indexes wrote **6** rows (7 with the FTS insert trigger). A `sync_log` append wrote **2** with `AUTOINCREMENT`. Both reproduce 0002.

### Rows written per transaction type

"Spec" is Tasks 1.5, 2.1 and 3.4 as written. "Proposed" is the merges above plus external-content FTS5 with `AFTER UPDATE OF title, description`. Text lengths: `issue.create` writes 313 characters of title plus description, and a description update writes 2,000.

| Transaction | Spec | Proposed | Proposed, per statement |
|---|---|---|---|
| `issue.create` | 12 | **10** | counter 1 + issue 7 (row, `id` autoindex, `UNIQUE`, 3 indexes, FTS insert) + `sync_log` 1 + `applied_tx` 1 |
| `issue.update` title | 11 | **7** | issue 4 (row, `updated_at` index, FTS delete + insert) + `activity` 1 + `sync_log` 1 + `applied_tx` 1 |
| `issue.update` description (2,000 chars) | 11 | **7** | the same as title |
| `issue.update` state | 13 | **7** | issue 4 (row, both composite indexes, `updated_at` index) + `activity` 1 + `sync_log` 1 + `applied_tx` 1 |
| `issue.update` assignee | 13 | **7** | the same as state |
| `issue.update` priority | 11 | **5** | issue 2 (row, `updated_at` index) + `activity` 1 + `sync_log` 1 + `applied_tx` 1 |
| `issue.update`, all 5 fields at once | 25 | **13** | issue 6 + `activity` 5 + `sync_log` 1 + `applied_tx` 1 |
| `comment.create` (150 or 10,000 chars) | 12 | **7** | comment 2 (row, `(issue_id, created_at)` index) + issue `updated_at` 2 + `sync_log` 2 + `applied_tx` 1 |
| `comment.update` | 5 | **3** | comment 1 + `sync_log` 1 + `applied_tx` 1 |
| `issue.addLabel` | 15 | **7** | link 1 + issue `updated_at` 2 + `activity` 1 + `sync_log` 2 + `applied_tx` 1 |
| `issue.removeLabel` | 14 | **7** | link delete 1 + issue `updated_at` 2 + `activity` 1 + `sync_log` 2 + `applied_tx` 1 |
| `issue.delete` (soft) | 11 | **5** | issue 2 + `activity` 1 + `sync_log` 1 + `applied_tx` 1 |
| `label.create` | 6 | **4** | label 2 (row, `id` autoindex) + `sync_log` 1 + `applied_tx` 1 |
| `label.update` | 5 | **3** | label 1 + `sync_log` 1 + `applied_tx` 1 |

Where the spec's extra rows come from:

- **`AUTOINCREMENT`:** +1 for each `sync_log` row (`sqlite_sequence`).
- **`applied_tx` as a rowid table:** +1 per transaction (the `tx_id` autoindex).
- **`activity` with `id TEXT PRIMARY KEY` plus an index:** 3 rows per changed field instead of 1.
- **The unrestricted FTS update trigger:** +2 on every `UPDATE` of `issues` that does not touch title or description. That covers state, assignee, priority, soft delete, and the `updated_at` bumps of comments and labels.
- **`issue_labels` as a rowid table:** +1 per link (the autoindex).

**Phase 1** (Task 1.5's tables with the two Phase 1 merges, no `activity`, no FTS): `issue.create` 9, title 4, description 4, state 6, assignee 6, all four fields at once 6. As written, Task 1.5 costs 11, 6, 6, 8, 8 and 8.

### FTS5 variants

"Counted" is the whole transaction's `rowsWritten` (create, title edit, state edit). "Shadow" is FTS5 shadow rows changed per transaction (mean). Index size is `_data` bytes after about 2,050 documents.

| Variant | Counted: create / title / state | Shadow: create / title / description 10,000 / 100,000 chars | Shadow per transaction, mixed run of 400: mean / max | Transactions with > 20 shadow rows | Index size |
|---|---|---|---|---|---|
| External content, unrestricted trigger (3.4 as written) | 10 / 7 / **9** | 5 / 4.1 / 7 / 35.4 | **7.9** / 258 | 27 | 620 KB |
| **External content, `UPDATE OF title, description`** | 10 / 7 / 7 | 5 / 4.1 / 7 / 29.8 | **2.5** / 166 | 7 | 570 KB |
| Contentless, `contentless_delete=1` | 10 / 6 / 7 | 5 / 5.6 / 18.8 / 23.6 | 2.5 / 165 | 7 | 568 KB |
| Regular table | 10 / 6 / 7 | 6 / 5.1 / 8 / 30.8 | 2.8 / 167 | 7 | 570 KB, plus a full copy of the text in `_content` |
| External, restricted, `detail=column` | 10 / 7 / 7 | 5 / 4.1 / 5 / 11.4 | 2.0 / 92 | 7 | 293 KB |
| External, restricted, `detail=none` | 10 / 7 / 7 | 13 / 4.1 / 11.4 / 5 | 2.3 / 125 | 9 | 111 KB |
| External, restricted, `columnsize=0` | 10 / 7 / 7 | 4 / 3.6 / 6 / 28.8 | 2.3 / 165 | 7 | 570 KB, no `_docsize` |

- **Counted rows do not depend on text length.** With the recommended variant a description update costs 7 at 100, 1,000, 10,000 and 100,000 characters. A long comment costs the same as a short one (comments are not indexed for full text).
- **Shadow rows do depend on text length.** They are 5 up to 1,000 characters, 7 at 10,000, and a mean of 30 (at most 81) at 100,000.
- **Merges are rare and large.** With the recommended variant, 7 of the 400 mixed transactions changed more than 20 shadow rows, and the largest changed 166. With the unrestricted trigger, every issue edit writes the full document again, so 27 of 400 crossed 20 and the largest changed 258.
- **Contentless and regular tables save 1 counted row per text edit.** They update the FTS row in one statement, where external content needs a `'delete'` and an insert. In the mix that is 0.2 rows per edit, about 2 %.

### Index drops and their query cost

`rowsRead` for one page of 50 over 8,000 issues. "Temp sort" means the plan sorts in a temporary B-tree.

| Drop | Rows saved | Query that loses its index | rowsRead, kept → dropped |
|---|---|---|---|
| `issues(updated_at)` | 1 on every issue edit, comment and label change, because each one sets `updated_at` | `updated:` ranges, and every unfiltered "newest first" page, which is 3.4's default `ORDER BY updated_at DESC, id` | `updated: >now-7d`: 101 → 8,234, temp sort. Workspace newest: 101 → 16,000, temp sort. Both become full scans that grow with the workspace. |
| `issues(assignee_id, state_id)` | 1 on state and assignee changes | "My issues" (assignee = me, open states, every project) | 130 → 8,054: a full scan |
| `state_id` out of both composite indexes | 2 on state changes, 0 on assignee changes | The board (project + state), and "my issues" by state | Board: 794 → 1,396. My issues: 130 → 199. Assignee within a project gets better: 1,021 → 41. |

In the mix, these drops would give 10,830, 10,309 and 10,332 edits a day, against 9,667 with every index kept.

Two read costs turned up along the way. Neither changes this decision.

- **Filtered lists sorted by `updated_at` sort in a temporary B-tree even with the spec's indexes.** A 1,000-issue project list reads 2,001 rows per page, and the count grows with project size. An index that ends in `updated_at` would avoid the sort, but every edit would rewrite it (+1 row per edit).
- **A `label:` filter scans all of `issue_labels`** (9,815 rows read). An index on `issue_labels(label_id, issue_id)` would cost +1 row per label change, which is about 0.05 rows per edit in the mix.

### Pruning (Task 4.2)

- **Each deleted row costs 1.** `DELETE` of `sync_log` or `applied_tx` rows writes 1 row per row deleted, with or without `AUTOINCREMENT` and with or without `WITHOUT ROWID`. Index entries that are removed are not counted.
- **Without `AUTOINCREMENT`, ids stay increasing only while one row survives.** If the prune keeps the newest row, the next `sync_id` is max + 1 (1,001 after 1,000). If the prune empties the log, `sync_id`s restart at **1**. With `AUTOINCREMENT` they continue at 1,001.

### Edits per day

- **Mix.** One edit is one single-op transaction. The assumed mix of a working day: state 30 %, assignee 20 %, title 15 %, priority 5 %, description 5 %, comment 12 %, create 8 %, add label 4 %, remove label 1 %.
- **Reserve: 10,000 rows a day** for writes that are not edits, which leaves **90,000** for edits.
  - **Sessions:** 0 here. They live in D1, which has its own 100,000.
  - **Pruning:** charged per edit rather than from the reserve. 30 days after each edit, Task 4.2 deletes its `sync_log` rows and its `applied_tx` row at 1 row each. That adds 2.2 rows per edit in the mix (2–3 per transaction) once the workspace is 30 days old.
  - **Load test, on staging:** Task 1.9's 50 edits per push come to about 465 rows with their prune, or about 5,000 a day at 10 pushes. The one-time `loadtest` seed (about 20,000 rows) does not fit in the reserve, so it should run on a quiet day.
  - **Admin and later rows:** workspace init and migrations, member, project and label admin, trash purge, and rows from later tasks that are not modelled here (3.7 saved searches). Notifications (2.4) are not covered by the reserve; see Consequences.
  - **Attachments (Task 2.3, measured 2026-12-13; decision 0006).** One upload writes 6 rows: `attachment.add` 4 in the project's host (the `WITHOUT ROWID` row and its `issue_id` index entry, `sync_log`, `applied_tx`) and 2 in the deployment's quota object (`usage` and the uploader's `user_uploads` row, one `transactionSync`). A removal writes 4: `attachment.remove` 3 and the quota object's `removed` 1. A failed upload's release is 1; an avatar upload writes 3 in the quota object (its reservation 2, its unlock 1). Download counts are flushed from memory at most every 5 minutes, 1 row each (at most 288 a day), plus 1 a day for the reconcile and 1 per page of its `FILES.list` sweep. If `setAlarm` is billed as a row written (to check on staging), a flush cycle costs 2, at most 576 a day, and the worst day about 2,380 rows (24 %); decision 0006 has the breakdown. A typical day (tens of uploads) costs a few hundred rows; a day at `DEPLOYMENT_UPLOADS_PER_DAY` (300) costs 300 × 6 = **1,800 rows (18 % of the reserve)**, plus at most 288 flush rows: **2,088, about 21 %**. The daily cap is what keeps attachments inside the reserve (controller ruling 2026-12-13).

| Schema (`rowsWritten` only, before notifications) | Mix: rows per edit (tx + prune) | **Mix: edits a day** | Heaviest single op | Worst case: rows per edit | **Worst case: edits a day** |
|---|---|---|---|---|---|
| Spec (1.5 + 2.1 + 3.4 as written) | 14.6 | 6,181 | `issue.addLabel` | 18 | 5,000 |
| Proposed, before 3.4 (no FTS) | 8.8 | 10,192 | `issue.create` | 11 | 8,181 |
| **Proposed, with FTS** | **9.3** | **9,667** | `issue.create` | 12 | **7,500** |

These figures count only `rowsWritten`, and they are before notifications. The sensitivity below widens them into a range.

**Sensitivity.** Two kinds of write are not in `rowsWritten`, and production may or may not bill them (see "Not settled locally"):

- **Removed index entries.** An `UPDATE` removes the old entry from every index that holds a SET column. A `DELETE` removes one entry per index, apart from a `WITHOUT ROWID` table's own primary key.
  - The harness derives these per statement from the live schema (`pragma_index_list`). For all 26 `UPDATE`s where it can be checked, the derivation equals `rowsWritten − 1`.
  - In the proposed schema: 3 per state or assignee change; 1 per title, description or priority change, and per comment or label change; 0 per create and 0 in the prune.
  - **1.92 per edit** in the mix.
- **FTS5 shadow rows.** **2.53 per edit** in the mix: the long-run mean, merges included.

**Notifications (Task 2.4)** add counted rows on top. *Measured in Task 2.4 (2026-12-13):* 4 counted rows per notification: the row 1 (clustered `WITHOUT ROWID`, no other index), its `notification.markRead` 2 (`read_at` and `applied_tx`) and Task 4.2's prune of that `applied_tx` row 1; none of them removes an index entry or touches FTS5. How many notifications an edit makes is a usage assumption, not measured: low, one recipient per state, assignee and comment edit and none per create (0.62 per edit in the mix, **+2.48 rows per edit**); high, two per state change and comment and one per create (1.12 per edit, **+4.48 rows per edit**). Other kinds notify nobody. The earlier estimate was +2 to +3.

Proposed schema with FTS, in the mix:

| What production bills | Rows per edit | Edits a day | With notifications (+2.48 to +4.48 rows per edit) |
|---|---|---|---|
| `rowsWritten` only | 9.31 | **9,667** | 6,526–7,633 |
| + removed index entries | 11.23 | 8,014 | |
| + FTS5 shadow rows | 11.84 | 7,599 | |
| + both | 13.76 | 6,539 | **4,933**–5,541 |

The spec as written gives 6,181 on `rowsWritten` alone and 3,540 with both, or 3,010–3,226 once notifications are added.

**Range and planning value.** For the proposed schema, edits a day lie between **4,933** and **9,667** (before Task 2.4's measurement: 5,369 and 9,667):

- **4,933** is the low end: every unsettled item goes the wrong way, and notifications cost +4.48 rows per edit (the high recipient count).
- **9,667** is the high end: production bills only `rowsWritten`, and there are no notifications yet.

Every open item pushes the figure down. The shadow mean was also measured on an index of only about 2,000 documents, and FTS5's merges grow with the index. So the plan uses the low end, rounded down: a **planning value of 4,900 edits a day** (5,000 until Task 2.4 measured notifications), until Task 4.10 has measured what production bills. 9,667 is not a planning value.

- **An all-fields update is the single heaviest transaction**, at 13 rows plus 2 for the prune. It carries five edits' worth of activity, so it is not used as the worst case.
- **The limit is per account, not per workspace.** These figures are for a whole deployment.

## Decision

1. **Adopt the merges.** No query loses its index.
   - `sync_log(sync_id INTEGER PRIMARY KEY, …)` without `AUTOINCREMENT`. Task 4.2 must never delete the newest row, so that `sync_id` keeps increasing.
   - `applied_tx(…) WITHOUT ROWID`.
   - `activity(…, PRIMARY KEY (issue_id, created_at, id)) WITHOUT ROWID`, in place of `id TEXT PRIMARY KEY` and the separate `(issue_id, created_at)` index.
   - `comments(id TEXT PRIMARY KEY, …) WITHOUT ROWID`, plus `comments(issue_id, created_at)`.
   - `issue_labels(…) WITHOUT ROWID`.
   - **Keep all three issue indexes from the spec.** With the merges, no issue edit costs more than 7 rows, so none needs to be dropped. Each drop has a measured query cost, listed above. If Task 4.10 ever shows the budget is tight, the first lever to pull is taking `state_id` out of the composite indexes (−2 rows per state change, about +7 % edits a day).
2. **FTS5: external content, as Task 3.4 says, with the update trigger restricted to `AFTER UPDATE OF title, description`.** Keep `detail=full` and the default `columnsize`.
   - This variant costs +1 row on create, +2 on a title or description edit, and 0 on every other edit.
   - Contentless and regular tables would save 0.2 rows per edit, but give up too much:
     - a contentless table can't run `'rebuild'` (3.4's migration needs it) or `highlight()`/`snippet()`, and its deletes write more shadow rows;
     - a regular table stores a second copy of every title and description, against the 1 GB object limit.
   - `detail=column` and `detail=none` shrink the index but don't change counted rows. They also lose multi-token phrase queries, which 3.4 generates: a free-text term like `foo-bar` is a two-token phrase, and `MATCH '"foo-bar"'` fails with "phrase queries are not supported (detail!=full)" (`results/output.md`, section 12).
3. **`ROWS_WRITTEN_BUDGET`**, the maximum `rowsWritten` of a transaction with one op. For `issue.update`, the one-field value covers any patch with one field. Each task updates `budgets.ts` as its schema lands:

   | Op kind | Task 1.6 (Phase 1) | Task 2.1 | Task 3.4 (FTS5) onwards |
   |---|---|---|---|
   | `issue.create` | 9 | 9 | 10 |
   | `issue.update`, one field | 6 | 7 | 7 |
   | `issue.update`, all fields | 6 | 11 | 13 |
   | `comment.create` | – | 7 | 7 |
   | `comment.update` | – | 3 | 3 |
   | `issue.addLabel` | – | 7 | 7 |
   | `issue.removeLabel` | – | 7 | 7 |
   | `label.create` | – | 4 | 4 |
   | `label.update` | – | 3 | 3 |
   | `issue.delete` (Task 3.8) | – | – | 5 |

4. **Edits per day, with the proposed schema: a range of 4,933–9,667 in the mix, and a planning value of 4,900** (Task 2.4, 2026-12-13; before it 5,369–9,667 and 5,000).
   - **9,667** assumes production bills only `rowsWritten` and that notifications don't exist yet. It is the figure before Task 2.4. On the same basis, the worst case (every edit an `issue.create`) is 7,500.
   - **4,933** assumes production also bills removed index entries and FTS5 shadow rows, and that notifications cost +4.48 rows per edit (measured per notification, high recipient count).
   - **The plan uses 4,900** until Task 4.10 has measured billing. After that, 0003 is updated with the figure billing supports (see Task 4.10 below).
   - The schema as written would give 6,181 at the high end and 3,010 at the low end.

## Not settled locally

- **Whether production bills exactly `cursor.rowsWritten`.** The runtime that counts is the same workerd code locally and in production. The assumption is that Cloudflare's daily usage equals the sum of the cursors. Checking that needs a deploy, which this spike did not do. Task 4.10's staging day simulation reads the account's real daily usage, so it will catch a difference.
- **Whether removed index entries and FTS5 shadow writes are billed.** Locally no cursor sees either of them. If production counted them through some other path, the mix would drop as follows (the sensitivity table above):
  - removed index entries alone: **8,014** edits a day;
  - shadow rows alone: **7,599**;
  - both: **6,539**, or 4,933–5,541 with notifications.

  4.10 settles this too, by comparing its GraphQL `rowsWritten` with the sum of `ApplyResult.rowsWritten`.
- **Merges at scale.** The shadow mean (2.53 per edit) comes from an index of about 2,000 documents. FTS5 merges larger segments as the index grows, so the amortized shadow cost per edit rises slowly with workspace size. It was not measured at 40,000 documents. This only matters if shadow rows are billed.
- **`sqlite_version()` is not allowed in the Durable Object.** `contentless_delete=1` (SQLite 3.43 or later) worked, so the engine is at least that recent.

## Consequences for this plan

The user approved these as recommended on 2026-12-12 (the shape changes, the per-op budgets and the planning value of 5,000 edits a day), and they were applied to the plan text that day. One item is not in the plan: the note for the spec's "Indexes for the common filters" (last bullet) belongs in the spec, which that change did not touch.

- **Task 1.2.** `budgets.ts` exports `ROWS_WRITTEN_BUDGET` with the Task 1.6 column above: `{"issue.create": 9, "issue.update": 6}`. Add `ISSUE_UPDATE_ALL_FIELDS_BUDGET`, because a single number per op kind cannot be tight for both a one-field and a full patch. 2.1 and 3.4 raise both constants to their columns.
- **Task 1.5.** `sync_log(sync_id INTEGER PRIMARY KEY, …)` without `AUTOINCREMENT`, and `applied_tx(…) WITHOUT ROWID`.
- **Task 1.6.** Two changes to the test `rows written stay in budget`:
  - run it with one op and a one-field patch per kind (title, description, state, assignee), and add one all-fields patch checked against `ISSUE_UPDATE_ALL_FIELDS_BUDGET`;
  - keep `<=`. The budgets equal the measured cost of the proposed schema, so an extra index or trigger write fails the test.

  `issue.create` keeps the `issue_counter` row. `max(number) + 1` would save it, but it would reuse the key of a purged issue after 4.2 purges the trash.
- **Task 2.1.** Changes:
  - `activity` `WITHOUT ROWID` with `PRIMARY KEY (issue_id, created_at, id)`, which replaces the listed index;
  - `comments` `WITHOUT ROWID` plus `comments(issue_id, created_at)`;
  - `issue_labels` `WITHOUT ROWID`;
  - state the modelling choices above: comments and label changes bump `updated_at` and append an issue change, and label changes write an `activity` row with field `labels`;
  - raise the budgets to the 2.1 column.

  **"One activity row per changed field" is affordable:** with the clustered table it costs 1 row per field. As written it costs 3.
- **Task 2.4 (notifications) adds writes this spike did not measure.** They come on top of every notifying edit, outside `applyTransaction`. The counting rules above make it easy to estimate:
  - a notification table `WITHOUT ROWID` with `PRIMARY KEY (user_id, created_at, id)` costs 1 row per recipient;
  - a rowid table with `id TEXT PRIMARY KEY` plus a `(user_id, …)` index costs 3;
  - `markRead` costs 1 row per notification, plus its own transaction overhead.

  At one recipient per edit, the clustered table and one `markRead` per notification add about 2–3 rows per edit. That brings the mix to **7,311–7,957** edits a day if only `rowsWritten` is billed, or **5,369–5,709** if removed index entries and shadow rows are billed too.

  *Done in Task 2.4 (2026-12-13):* the clustered table costs 1 row per recipient and `notification.markRead` 2 (budget 2, `NOTIFICATION_ROW_BUDGET` 1), so a notification costs 4 with its prune. `NOTIFY_ROWS` in `spikes/write-cost/scripts/run.ts` is now 4 per notification times the recipients per edit (+2.48 to +4.48), and the rerun gives **6,526–7,633** edits a day if only `rowsWritten` is billed, **4,933–5,541** with removed entries and shadow rows. The range and the planning value above are updated (4,900).

  Proposal:
  - 2.4 uses the clustered table, measures its rows per notifying edit, and adds them to the budgets;
  - 2.4 sets `NOTIFY_ROWS` in `spikes/write-cost/scripts/run.ts` to the measured value and reruns `pnpm measure`;
  - 2.4 updates the range and the planning value in this record.
- **Task 3.4.** Two changes:
  - **Restrict the update trigger to `AFTER UPDATE OF title, description`.** Without the column list, every state, assignee, priority, comment and label change also rewrites the FTS document: +2 counted rows and 3 or more shadow rows per edit, and 3–4× as many merges.
  - Raise `issue.create` to 10 and the all-fields budget to 13.

  The FTS triggers are affordable once restricted. The one-time `'rebuild'` in the migration is a single FTS5 statement. *2026-12-13 (Phase 2 plan review): the plan no longer runs `'rebuild'` in the migration; Task 3.4 indexes existing issues in alarm batches of at most 10 ms.* `'optimize'` was measured at 1 counted row; `'rebuild'` was not measured.
- **Task 3.8.** `issue.delete` (soft) budget 5. The trash purge is a hard delete, which costs 1 row per issue plus 1 for the FTS delete trigger, plus 1 per comment and `activity` row deleted with it.
- **Task 4.2.** Changes:
  - **Never delete the newest `sync_log` row**, for example `… WHERE created_at < ? AND sync_id < (SELECT max(sync_id) FROM sync_log)`. Without `AUTOINCREMENT`, an idle workspace whose whole log is older than 30 days would otherwise restart `sync_id` at 1. Clients would then sit "ahead" of the server and miss changes without any error.
  - **Add a test:** `sync_id keeps increasing after a prune that would empty the log`.
  - **Prune `applied_tx` in `tx_id` order.** `tx_id` is a UUIDv7, so the oldest rows come first and each batch can stop early.
  - **Account for the prune load:** at steady state it deletes about as many rows as the edits of 30 days earlier wrote to `sync_log` and `applied_tx`, about 2.2 rows per edit.
- **Task 4.10.** Changes:
  - **Simulate the planning value that is current in this record after 2.4's rerun**, not a hard-coded figure. Today that is 4,900 edits (Task 2.4). Run them in the mix above, spread over the 10 users and 2 agents, with notifications on.
  - **Add the prune load.** A single day does not include it, because it comes from edits made 30 days earlier. Either run `housekeep` on the same day over an aged `sync_log` of the same size, or assert that daily usage ≤ 100,000 − 2.2 × edits.
  - **Measure what production bills.** Compare the account's GraphQL `rowsWritten` with the sum of `ApplyResult.rowsWritten` and of the notification writes. That comparison settles the questions under "Not settled locally".
  - **Then raise the planning value**, to the bound that the measured billing supports. If billing equals the cursor sum, that is the `rowsWritten`-plus-notifications figure (6,526 at the high recipient count measured in Task 2.4).
- **Task 1.9.** `load-staging.ts` makes 50 edits per push, which costs about 360 rows in the mix, or 465 once their prune is counted. That fits in the reserve.
- **Spec "Indexes for the common filters"**: no index changes. Note the `WITHOUT ROWID` shapes, and the restricted FTS update trigger, next to the index list.
