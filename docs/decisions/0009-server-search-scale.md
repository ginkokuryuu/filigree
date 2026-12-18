# 0009: Server search scale and project-split thresholds

Status: **measured 2026-12-18** (pre-Task 4.3 local workerd benchmark over 5,000 / 10,000 / 20,000 issues).

## Question

Phase 3's final review (`progress.md` line 689) noted that server search is O(issues in object) and that CI's `loadtest` workspace holds only 5,000 issues, where worst-case structured and at-cap queries already sit at 7–10 ms. Before Task 4.3 sets `planLimits()` and project-split thresholds, we needed to measure:

1. How server search, `archived=only`, free-text prefixes (`repo*`), issue-key prefixes (`WEB-1*`), and facets scale at **5,000**, **10,000**, and **20,000** issues in a single Durable Object on workerd.
2. Whether compiling `WEB-1*` to indexed numeric ranges (`number = 1 OR number BETWEEN 10 AND 19 ...`) materially beats `CAST(i.number AS TEXT) LIKE '1%'`.
3. The measured **bytes per issue** and **rows written per MB** to validate decision 0004's ~10,000 rows/MB split-cost estimate.

## What was measured

Local `vitest --project worker-cpu` on real workerd SQLite (same engine as production Durable Objects; synchronous SQLite with no I/O so wall time ≈ CPU time), 1 warm-up + 9 timed runs per query (`p50` = median, `p89` = 8th of 9, `max` = slowest), using `@filigree/seed` `PRESETS.perf` (40 members, 5 states, 6 labels on ~60 % of issues, 10 % archived, full FTS5 index, 0 comments/activity).

## Numbers

### Storage & split-cost validation

| Issues in object | `sql.databaseSize` | Bytes / issue | Est. copy + delete rows/MB |
|---|---|---|---|
| 5,000 | 5.72 MiB | ~1,200 B | ~8,900 rows/MB |
| 10,000 | 11.31 MiB | ~1,186 B | ~9,000 rows/MB |
| 20,000 | 22.37 MiB | ~1,173 B | ~9,100 rows/MB |

This confirms decision 0004's estimate of ~10,000 rows written per MB for a split (higher with comments/activity, which are smaller per row).

### Server search & facets CPU (workerd, ms: `p50 / p89 / max`)

| Query | 5,000 issues | 10,000 issues | 20,000 issues |
|---|---|---|---|
| Structured `""` | 4 / 5 / 5 | 8 / 9 / 9 | **16 / 16 / 17** |
| Structured `"-label: empty"` | 6 / 7 / 8 | **13 / 13 / 13** | **26 / 26 / 27** |
| Structured `"(state: Todo or label: Bug) -state: Done"` | 5 / 6 / 6 | 10 / 10 / 11 | **19 / 20 / 20** |
| `archived=only ""` (10 % archived, with v12 `issues_archived`) | 4 / 4 / 4 | 8 / 8 / 9 | **15 / 15 / 16** |
| Free-text `"support"` | 4 / 4 / 4 | 7 / 7 / 7 | **13 / 13 / 13** |
| Prefix `"repo*"` (offset 0, ~20 % match) | 4 / 5 / 5 | 8 / 9 / 9 | **16 / 16 / 16** |
| Prefix `"repo*"` (offset 450) | 6 / 7 / 13 | **11 / 12 / 12** | **20 / 20 / 20** |
| Negated `"-repo*"` | 5 / 6 / 6 | **11 / 12 / 12** | **21 / 21 / 22** |
| Issue-key prefix `"WEB-1*"` (current `LIKE`) | 3 / 3 / 4 | 4 / 5 / 11 | **13 / 14 / 14** |
| Issue-key prefix `"WEB-1*"` (indexed numeric ranges) | 2 / 3 / 3 | 3 / 4 / 4 | **12 / 12 / 12** |
| Facet `label ""` | 7 / 8 / 9 | **16 / 16 / 17** | **33 / 34 / 34** |
| Facet `assignee ""` | 5 / 5 / 5 | **11 / 11 / 12** | **23 / 23 / 25** |
| Facet `assignee "repo*"` | 3 / 3 / 3 | 6 / 7 / 7 | **13 / 13 / 13** |

## Findings

1. **Search CPU hits the 10 ms Free-plan limit at ~6,000–8,000 issues per object (~7–10 MiB), long before 1 GB storage.** At 5,000 issues every query fits under 10 ms (and almost every query under the 7 ms design line). At 10,000 issues, `-label: empty`, deep free-text offsets, negated free text, and unfiltered facets exceed 10 ms. At 20,000 issues, *every* server search exceeds 10 ms.
2. **Numeric-range compilation for `WEB-1*` is not worth the complexity.** At 5,000–10,000 issues, current `LIKE` is already 3–5 ms p89. At 20,000 issues, `10000..19999` matches 11,111 rows (55 % of the table) so sorting by `updated_at DESC` still costs 12 ms even with indexed ranges.
3. **Keeping per-object issue count ≤ ~5,000–8,000 via Task 4.3's project split solves all of these at once** for multi-project workspaces, without changing the search API or adding partial-page continuation cursors.

## Decision

1. **Task 4.3 `planLimits()` splits by issue count *and* storage size** (whichever is reached first):
   - **Free (`PLAN` unset or `"free"`):** `objectStorageBytes = 1 GiB`, `newProjectObjectIssues = 5_000`, `newProjectObjectBytes = 50 MiB`. Once the workspace object exceeds 5,000 issues or 50 MiB, new projects are created in their own `ProjectObject` (0 copy cost).
   - **Paid (`PLAN = "paid"`):** `objectStorageBytes = 10 GiB`, `newProjectObjectIssues = 25_000`, `newProjectObjectBytes = 250 MiB`.
2. **Keep `WEB-1*` as-is** (counted as a costly clause, exempt from `SERVER_SEARCH_MIN_PREFIX = 4`); do not add numeric-range rewriting.
3. **Known single-project ceiling on Free:** A single project exceeding ~8,000–10,000 issues in one object can push complex server searches (e.g. `-label: empty`, unfiltered `label` facets, deep offsets) past 10 ms on Free; client-side search over the local store is unaffected. Adding a bounded-scan continuation cursor for single-project server search is deferred unless real workspaces hit this ceiling.

## Consequences for this plan

- **Task 4.3:** `planLimits()` exports `{ objectStorageBytes, newProjectObjectIssues, newProjectObjectBytes }` with the values above; `project.create` checks both `databaseSize >= newProjectObjectBytes` and `issueCount >= newProjectObjectIssues` before deciding whether to place a new project in its own `ProjectObject`.
- **Task 4.4:** Multi-host search fans out across project objects (each ≤ ~5,000 issues), keeping per-host search CPU under 7 ms even when total workspace issues exceed 20,000+.
