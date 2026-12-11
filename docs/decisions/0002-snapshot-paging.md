# 0002: Snapshot paging and catch-up batches under 10 ms CPU

Status: decided 2026-12-11 (Spike 0.7); approved by the user 2026-12-12; plan edits applied 2026-12-12 after user review. Evidence: `spikes/snapshot/` (code, and raw results in `spikes/snapshot/results/`) and the task 0.7 report.

## Question

On the Workers Free plan each invocation gets 10 ms of CPU. How many rows can one snapshot page carry (`SNAPSHOT_PAGE_SIZE`, Task 1.8), how many changes can one catch-up message carry (`CATCHUP_BATCH`, Task 1.7), and above what gap is a resnapshot cheaper than a catch-up (`CATCHUP_MAX`, Task 1.7)? The plan's rule: take the largest page size whose **p99 CPU ≤ 7 ms**, which leaves 30 % headroom under 10 ms. Catch-up batches are measured the same way.

## Options

- Page sizes 250, 500, 1,000 and 2,000 rows, for snapshot pages and for catch-up batches.
- Two Worker shapes for the snapshot route:
  - **pass-through**: the object serialises the page and the Worker returns the object's `Response`;
  - **RPC**: the object returns the page over RPC and the Worker serialises it.
- Two query shapes for the issue page:
  - `WHERE id > ? AND +project_id IN (…) ORDER BY id LIMIT ?`, where the `+` keeps SQLite on the primary-key index;
  - the same query without the `+`.

## What was measured

- **Setup.** The spike ran as its own Worker, `filigree-spike-snapshot`, with one SQLite-backed Durable Object, on the Free plan staging account. It never touched `filigree-staging`. Both spike Workers were deleted afterwards. The schema was Task 1.5's `issues` table (three secondary indexes plus `UNIQUE(project_id, number)`) and its `sync_log` table.
- **Data.** The data came from project WEB of the `large` seed preset (seed 1).
  - **Issues:** WEB-1 to WEB-2500. Title plus description averaged 313 characters, which is about 650 bytes per row as JSON.
  - **`sync_log`:** 2,500 insert changes, whose `data` is the full issue row (652 bytes on average), and 2,500 update changes with one field each (43 bytes on average), built from WEB's activity rows.
- **Rows written: 25,011** in total, summed from `cursor.rowsWritten` per load batch (`results/rows-written.json`).
  - Each issue costs **6** rows: the row, the primary-key autoindex, the `UNIQUE` index and the three indexes.
  - Each `sync_log` change costs **2** rows: the row, plus `sqlite_sequence` for `AUTOINCREMENT`.
  - Creating the schema cost 11 rows.
  - The measurements only read, so they wrote nothing.
- **Why one project and not the whole `large` preset.** Loading all of `large` would write about 160,000 rows, over the Free plan's 100,000 a day. One project is enough, because a page is a range read on the primary key. `EXPLAIN QUERY PLAN` shows `SEARCH issues USING INDEX sqlite_autoindex_issues_1 (id>?)` and `SEARCH sync_log USING INTEGER PRIMARY KEY (rowid>?)` (`results/explain.json`). The cost is O(log n) to seek plus the rows returned, so per-page CPU depends on page size and row width, not on table size. Two cases break this, and both were measured: the unplussed query, and sparse visibility (see Numbers).
- **Requests.**
  - **Snapshot:** a `GET` through the Worker to the object. The cursor sits mid-table, at positions spread evenly over the rows that still give a full page. The request names all 8 `large` project ids as visible.
  - **Catch-up:** a `pull` message on one hibernatable WebSocket. The object reads the batch after the cursor, filters it by the projects in the socket attachment, runs `JSON.parse` on `actor` and `data`, sends one `{t:"changes",changes,more}` message, and runs nothing in the Worker. Insert-only and update-only regions of `sync_log` were measured separately.
  - All buckets ran round-robin, at least 500 ms apart.
- **CPU source.** The source is `TraceItem.cpuTime` from `wrangler tail --format json`, in whole milliseconds. Live tail never delivered **35 %** of Durable Object trace items: 593 of 1,680 requests had none. Two tail sessions run side by side missed exactly the same items, so the loss happens before the tail.
  - **Top-up.** The run therefore sent 80 to 120 requests per bucket, in phases `m`, `m2` and `m3`, and **kept the first 50 requests (in send order) whose object trace item arrived**.
  - **Bias check.** Requests whose object trace was lost had the same median Worker wall time or client round trip as those that were kept. The differences were within a few ms and went both ways (`results/analysis-m.md`).
  - **GraphQL cross-check.** Cloudflare's GraphQL Analytics API counts every invocation and reports CPU in µs. Six buckets were re-run, each alone in its own time window, for this check.
- **Tail Worker.** Attaching a Tail Worker worked on this Free plan account. An unfinished earlier run of this spike had noted API code 100150, "Paid plan required", which no longer reproduces. A 10-round run with a Tail Worker that wrote one Analytics Engine point per trace item showed two things:
  - the Tail Worker received **every** trace item: the sum of `_sample_interval` was 101 Worker and 181 object items, exactly what was sent;
  - Analytics Engine **stored a sample**: 130 points, with sample intervals of 1 to 4 (`results/tailworker-check.md`).
- **Percentiles.** Percentiles are nearest-rank. With n = 50, p99 is the 50th value, which is the maximum. No request was dropped as warm-up; round 0 of every bucket is in `results/analysis-m.md`. Cold samples were measured separately (see Numbers).

## Numbers

CPU is in ms. "Worst" is the larger of the request's two invocations; the 10 ms limit applies to each invocation. Bytes is the median response size. Round trip is the median time measured from the dev machine, which was served by the SIN colo. n = 50 for every row.

**Snapshot pages, pass-through Worker** (`+project_id` query)

| Page size | Object CPU p50 | Object CPU p99 | Worker CPU p99 | Worst p99 | Object wall p50 | Bytes | Round trip | p99 ≤ 7? |
|---|---|---|---|---|---|---|---|---|
| **250** | 1 | 5 | 2 | **5** | 2 | 163,520 | 108 | **yes** |
| 500 | 3 | 8 | 2 | 8 | 3 | 326,244 | 105 | no |
| 1,000 | 6 | 18 | 2 | 18 | 6 | 653,378 | 162 | no |
| 2,000 | 12 | 25 | 3 | 25 | 22 | 1,308,260 | 240 | no |

**Snapshot pages, RPC variant** (the Worker serialises)

| Page size | Object CPU p99 | Worker CPU p50 | Worker CPU p99 | Worst p99 |
|---|---|---|---|---|
| 250 | 5 | 1 | 3 | 5 |
| 500 | 10 | 2 | 9 | 10 |
| 1,000 | 18 | 5 | 14 | 18 |
| 2,000 | 30 | 5 | 24 | 30 |

**Catch-up batches** (one WebSocket `pull`; only the object runs)

| Batch | Insert changes: CPU p50 / p99 | Wall p50 | Bytes | Update changes: CPU p50 / p99 | Wall p50 | Bytes |
|---|---|---|---|---|---|---|
| **250** | 2 / **7** | 2 | 232,018 | 1 / **4** | 1 | 79,500 |
| 500 | 3 / 7 | 4 | 463,658 | 2 / 5 | 2 | 158,899 |
| 1,000 | 6 / 14 | 8 | 926,699 | 4 / 13 | 5 | 317,827 |
| 2,000 | 13 / 29 | 16 | 1,852,497 | 7 / 17 | 8 | 635,682 |

A 1.85 MB WebSocket message was delivered, so 2,000 inserts fit in one frame, but CPU rules that size out first.

**GraphQL cross-check** (every invocation in an isolated block of 50 requests, CPU in µs, `results/graphql-crosscheck.md`)

| Bucket | Object CPU p50 | Object CPU p99 |
|---|---|---|
| snapshot 250 | 2.26 | **6.08** |
| snapshot 500 | 3.50 | 7.98 |
| catch-up inserts 250 | 2.01 | **4.89** |
| catch-up inserts 500 | 3.65 | 8.56 |
| catch-up updates 250 | 1.40 | 3.23 |
| catch-up updates 500 | 2.66 | 5.54 |

**Cases where table size or shape matters** (`results/analysis-m.md`)

| Case | Object CPU p50 | Object CPU p99 |
|---|---|---|
| 500-row page **without** `+project_id`. SQLite picks `issues(project_id, state_id, assignee_id)` and sorts the project in a temp B-tree, so the cost grows with project size. | 7 | 27 |
| 250-row page when only 1 row in 8 is visible. The spike stands in for a member who sees few projects by keeping `number % 8 = 0`, so about 2,000 rows are stepped over per page. | 4 | 8 |

**Cold and first requests** (5 cycles, `results/analysis-cold.md`). Each cycle redeployed, sent one 250-row snapshot page, then held a WebSocket idle for 75 s and sent a 250-insert `pull`.

| Sample | Cycle 0 | 1 | 2 | 3 | 4 |
|---|---|---|---|---|---|
| Snapshot 250: object CPU | 3 | 5 | 5 | 5 | 5 |
| Snapshot 250: Worker CPU (first request of the new version) | **13** | 4 | 3 | 1 | 2 |
| Catch-up 250 after hibernation: object CPU | 6 | 2 | 4 | 3 | 6 |

All cold requests returned `ok`. The one Worker sample above 10 ms was the first request after a deploy.

**Seed loading.** Batches of 100 rows cost 2 ms CPU at p50 and 5 ms at most for issues (600 rows written each), and 1 ms at p50 and 3 ms at most for `sync_log`.

## Decision

- **`SNAPSHOT_PAGE_SIZE = 250`.** It is the largest size with p99 ≤ 7: p99 was 5 in the tail sample and 6.08 in GraphQL. At 500, p99 is 8 in the tail and 7.98 in GraphQL.
- **`CATCHUP_BATCH = 250`.** This is a deliberately **stricter** reading of the rule than the literal one. Read literally, the n = 50 tail sample passes **500**: insert-only batches of 500 reach p99 = 7, which is ≤ 7. The tail cannot settle a value that sits exactly on the boundary, because it reports whole milliseconds and its rounding is not documented. So the rule applied here is:
  1. when the tail p99 is exactly at the 7 ms boundary, GraphQL's µs p99 over every invocation decides;
  2. any captured invocation over 10 ms disqualifies the size.

  For insert changes at 500, both conditions fail: GraphQL gives p99 **8.56**, and the 30 extra captured requests in that bucket include one at **11 ms**, which is over the limit itself. At 250, insert changes also sit at the boundary in the tail (p99 7 in the n = 50 sample, and 7 is the maximum of all 55 captured), but GraphQL gives **4.89** and nothing exceeds 10 ms, so 250 passes. The batch must hold for insert-heavy runs (an import, or an agent creating issues in bulk). Update-only batches would pass at 500 (p99 5; 5.54 in GraphQL), but one constant has to cover the worst case.

  **Cost of the stricter choice:** a catch-up needs twice as many `pull` round trips, and each `pull` has a fixed cost (about 0.2–0.5 ms, from the least-squares fits below). A 5,500-change catch-up therefore takes 22 messages instead of 11, which is roughly 2–5 ms more object CPU in total.
- **`CATCHUP_MAX = 5,500`** changes. This is a judgement inside a measured range. It is not a precise break-even rounded down.

  The question is the gap above which resnapshotting one reference project costs less CPU than catching up. The reference project is one project of the `large` preset, 5,000 issues, the same size as Task 1.9's `loadtest` workspace. A resnapshot is ⌈5,000 / 250⌉ = 20 pages. Break-even N* = 20 × (CPU per snapshot request) / (CPU per `pull`) × 250. The inputs are 1–2 ms values, and the tail reports whole milliseconds and seems to truncate: the tail's object p50 for 250-row snapshot pages is 1 against GraphQL's 2.26, and its Worker p50 is 0 against GraphQL's 0.71. So N* is only known to within a range. The figures below come from `scripts/catchupmax.ts` (which counts only requests where both the Worker and the object trace arrived) and from the GraphQL blocks:

  | Input | Snapshot request | Insert `pull` | N* (inserts) | N* (updates) |
  |---|---|---|---|---|
  | Tail means, all captured (`invocations-all.csv`) | 2.33 ms | 2.15 ms | **5,424** | 8,620 |
  | Tail means, first 50 per bucket (`invocations-m.csv`) | 2.42 ms | 2.12 ms | 5,700 | 9,154 |
  | Least-squares fit over all four sizes (`invocations-m.csv`) | 0.92 ms + 6.11 µs/row | 0.17 ms + 7.07 µs/row | 6,304 | 8,790 |
  | GraphQL p50s (object 2.26 + Worker 0.71; insert pull 2.01; update pull 1.40) | 2.97 ms | 2.01 ms | **7,388** | 10,607 |

  - **Range.** For insert-heavy gaps, the CPU break-even is therefore about **5,400–7,400 changes**. For update-heavy gaps it is about 8,600–10,600.
  - **Choice: 5,500, near the bottom of the insert range.** At that gap, a catch-up is at most 22 messages, each well under 7 ms. An insert-heavy gap of that size is already past the **bytes** break-even (about 3,500 changes, below), so the low end of the range is preferred. For a mostly-update gap, 5,500 resnapshots early. The cost of that error is small: a resnapshot of about 47–59 ms of CPU against a catch-up of about 29–31 ms (22 pulls × 1.32–1.40 ms).
  - **Any value in the 5,400–7,400 range is defensible.** The choice inside it moves CPU by a few tens of milliseconds per reconnect, at most.
  - **Bytes agree on the order of magnitude.** A 250-row snapshot page is about 655 bytes per row, so a resnapshot is 3.3 MB. A change is 318 bytes (update) to 927 bytes (insert). That puts the bytes break-even between 3,536 changes (all inserts) and 10,310 (all updates).

## Consequences for this plan

The user approved these on 2026-12-12, and they were applied to the plan text that day. Where a proposal below offers two options, the plan took the first: 1.9 sends a warm-up request per route (rather than gating on p99.9). The 1.7 byte cap is the plan constant `CHANGES_MAX_BYTES = 200_000`.

- **Task 1.2:** `packages/sync/src/constants.ts` exports these three values.
  ```ts
  SNAPSHOT_PAGE_SIZE = 250
  CATCHUP_BATCH = 250
  CATCHUP_MAX = 5_500
  ```
- **Task 1.8 (snapshot)** consumes `SNAPSHOT_PAGE_SIZE`. Additions (applied 2026-12-12):
  - **Keep the page on the primary key.** Write the issue page as `… WHERE id > ? AND +project_id IN (…) ORDER BY id LIMIT ?`, or any form whose `EXPLAIN QUERY PLAN` is a `SEARCH … (id>?)` with no `USE TEMP B-TREE FOR ORDER BY`. Add a test that asserts this. Without it, the 500-row page cost p99 27 ms, and the cost grows with project size.
  - **Bound the rows scanned, not the rows returned.** When a member sees only some projects, a page of 250 visible rows can step over thousands of invisible rows. At 1 in 8 visible, p99 was 8 ms; at the end of a big workspace it is unbounded. Proposal: scan `id > cursor ORDER BY id LIMIT SNAPSHOT_PAGE_SIZE`, filter to visible projects, and set `nextCursor` to the last *scanned* id. Pages may then be short or empty, and the client keeps paging until `nextCursor` is `null`. The 1.8 test "returns every issue exactly once across pages" still holds.
  - **Pass the object's `Response` through.** Prefer `stub.fetch` over RPC plus `JSON.stringify` in the Worker. Both pass at 250, but RPC roughly doubles the work. At 500 the RPC Worker invocation reached p99 9 ms, against 2 ms for pass-through. With pass-through, most of the Worker invocation's 10 ms stays free for `requireSession` and routing.
  - **`/api/dev/seed`:** 100 issues per batch fits easily (at most 5 ms object CPU, 600 rows written).
  - **Note for 1.11 (first load).** A full `large` snapshot (40,000 issues) is 160 sequential pages, about 16 s at the ~100 ms round trip measured here. That is acceptable for a one-time load, but 1.11 should show progress.
- **Task 1.7 (catch-up)** consumes `CATCHUP_BATCH` and `CATCHUP_MAX`. Additions (applied 2026-12-12):
  - **Byte cap.** Also cap each `changes` message at about **200 KB** of serialised JSON. In this spike, CPU followed bytes more closely than row count: among the buckets with every row visible, each one at or under 233 KB had p99 ≤ 7, and each one at or over 318 KB failed, except the borderline 464 KB insert bucket. This refines the byte split that decision 0001 already proposed. It also protects the constants when Phase 2 widens issue rows.
  - **Bound the scan.** Bound the catch-up scan by `sync_id` range rather than by visible rows returned, for the same sparse-visibility reason as 1.8: `sync_id > after AND sync_id <= after + CATCHUP_BATCH`, filter, `more = upper bound < current`. **Applied with `upTo` on every catch-up batch** (ruling 2026-12-12): `upTo = min(after + CATCHUP_BATCH, current)` is sent with each batch, even one with no visible changes, and is the client's next `pull.after`, so the cursor always advances. Fan-out goes only to sockets that have caught up.
  - **Optional.** `CATCHUP_MAX` is calibrated on a 5,000-issue project. For members who see far more rows (all of `large`: 40,000 issues), the same inputs scaled ×8 put the break-even at about 43,000–59,000 changes (inserts) and 69,000–85,000 (updates). A later refinement could compare the gap with the caller's visible row count. The constant is a safe floor and is not changed now.
- **Task 1.9 (CPU budget check).** Its wording ("Snapshot page CPU depends on page size and row width, not on total workspace size (decision 0002)") holds only with the 1.8 query fixes above. Three corrections (applied 2026-12-12):
  - **A Tail Worker works on the Free plan.** No plan change is needed for that.
  - **Analytics Engine samples the points.** It kept 130 of 282 points (sample intervals 1 to 4) at only a few writes per second. So "exit 1 if any route's max `cpuTime` > 10" over AE rows sees about half of the invocations and can miss the worst one. Proposal: in the Tail Worker, write over-budget invocations as separate points under their own index so that they stay rare, and let `check-cpu-budget.ts` fail on any such point. **Applied with a different threshold (ruling 2026-12-12):** over-budget means `cpuTime > 10` (the limit), and the check also fails when a route's p99, from the sampled points weighted by `_sample_interval`, is above 7. A gate on every invocation at 7 would flake, because p99 ≤ 7 leaves up to 1 % above 7 by design.
  - **The first request after a deploy can exceed 10 ms.** The Worker's first request on a new version cost 13 ms once in 5 deploys. A strict max gate would flake right after `deploy-staging`. Proposal: send one warm-up request per route before the measured load and exclude it, or gate on p99.9 instead of max.
  - **Live `wrangler tail` is not a substitute.** It lost about 35 % of object trace items.
- **For decision 0003 (rows written per op).** Measured here: inserting an issue writes **6** rows with the Task 1.5 indexes. Appending a `sync_log` row writes **2**, because `AUTOINCREMENT` also updates `sqlite_sequence`. Dropping `AUTOINCREMENT` (a plain `INTEGER PRIMARY KEY` keeps increasing while the newest row is never deleted, but it can reuse ids if the whole log is pruned) would save 1 row per change. That trade-off belongs to decision 0003.
- **Not measured:** the 4.2 prune batches (they are writes), and Phase 2's wider issue rows. 1.9's CI check covers the latter. The byte cap above keeps the batch constants safe in the meantime.
