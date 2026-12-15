# 0008: Agent rate limits, in memory with a warm start from the sync log

Status: **decided 2026-12-14** (controller ruling on pre-flight S16, `phase3-rulings.md`: in memory plus a `sync_log` tail warm start, as proposed). Built in Task 3.10.

## Question

MCP agents write through the same transactions as people (Task 3.10). An agent in a loop can spend a deployment's Free
plan rows (100,000 written a day across every Durable Object) and fill its users' Inboxes in minutes. How are agent
calls limited, and where is the count kept, on a plan where every row written is a cost?

## Options

1. **A row per call** in the workspace object (a counter per `(userId, clientName)` and minute). Exact and durable, but
   every MCP write would write one more row: an MCP write is 5-13 rows (decision 0003), so 10-20 % more for every call.
2. **KV or a quota object.** KV allows 1,000 writes a day on Free (Task 3.9 already spends them on OAuth); a second
   object adds a request and a hop to every call.
3. **In memory in the workspace object, warm-started from the log** (chosen). 0 rows written. The object is evicted
   after about 10 s idle; on its first call after a wake, an actor's window is rebuilt from the tail of `sync_log`,
   which the transactions wrote anyway.

## What was built

- **Limits** (`apps/worker/src/mcp/rate-limit.ts`): per `(userId, clientName)` (the actor's `userId` and `via`), at most
  **60 write tool calls and 10 delete tool calls in any 60 s** (`AGENT_WRITES_PER_MINUTE`, `AGENT_DELETES_PER_MINUTE`,
  a sliding window of call times). Over the limit the call is refused with `rate_limited` before anything is applied
  ("at most 10 delete tool calls a minute per agent: wait and try again"). Read tools are not limited.
- **What counts.** Each write tool (`create_issue`, `update_issue`, `add_comment`, `create_project`, `update_project`,
  `create_label`, `update_label`) is one write call; each delete tool (`delete_issue`, `restore_issue`, `archive_issue`,
  `archive_project`, `archive_label`) one delete call. A tool call that sends several transactions (a 25-issue
  `create_issue`, an `update_issue` that moves and edits) is charged once, on its first transaction (`submit`'s
  `limit` option). The HTTP routes' own `submit` calls pass no `limit` and are not limited.
- **Where.** `AgentRateLimiter` in `WorkspaceObject`, checked in `submit` after the transaction is validated and before
  `hub.commit`. It tracks at most 1,000 actors, least recently used dropped first (they warm-start again).
- **Warm start.** On an actor's first call after the object wakes, `recentAgentCalls` reads `sync_log` newest first
  (`ORDER BY sync_id DESC`), stopping at the first row with `created_at ≤ now − 60 s` or after 2,000 rows, and keeps the
  actor's rows (same `userId` and `via`). One call per transaction: a `delete` when one of its changes is an update
  that sets or clears `deletedAt` or `archivedAt` (as `delete_issue`, `restore_issue` and `archive_*` do), else a
  `write`. A read: 0 rows written.
- **Known slack.** A transaction that logged no change (a no-op, such as archiving an archived issue) is not seen by
  the warm start, and a multi-transaction call is counted once per transaction there: the warm start errs both ways by
  a call or two. Eviction needs about 10 s idle, and reaching 10 deletes in a minute needs gaps under 6 s, so at most
  one window's burst gets through twice.

## Numbers

- Rows written by the limiter: 0 (per call and per warm start). The warm start reads at most 2,000 `sync_log` rows.
- Tests (`apps/worker/test/mcp.test.ts`): `11th delete in a minute is rate limited` (the 11th refused; another agent
  of the same user, and writes, still pass); `the limit survives an object restart` (10 archives, the object evicted,
  the next delete refused from the warm start; with the log aged past 60 s it passes).

## Pinned library and KV figures (from Task 3.9)

- `@cloudflare/workers-oauth-provider` **1.4.2**, pinned exactly (`apps/worker/package.json`).
- `agents` **0.36.0** and `@modelcontextprotocol/server` **2.4.0**, pinned exactly (Task 3.10; the newest that passed
  the 1,440-minute release-age gate on 2026-12-14).
- KV per agent, measured with a counting binding (Task 3.9): registration 1 write; authorization 1 list + 1 write;
  code exchange 2 writes; refresh 2 writes; each `/mcp` request 1 read; listing grants 1 list; revoke 1 list +
  (tokens + 1) deletes. On Free (1,000 writes a day), an agent that refreshes hourly spends 48 writes a day.
- CI's scripted agent (Task 3.10, `scripts/load-staging.ts`) spends at most 10 KV writes a UTC day: a registration
  (1, once per 90 days), a (re)authorization (1 list + 3 writes) when the cached grant is gone, then refreshes at
  2 writes each while the day's total stays ≤ 10.

## Decision

In memory, warm-started from the `sync_log` tail, with the limits above.

## Consequences for this plan

- **Task 4.3 (project split).** After a split a project's MCP writes are committed and logged by the project's host,
  not the workspace object. The workspace object forwards every MCP transaction (it is the `submit` the tools call), so
  its in-memory window still sees every call; only its warm start loses the forwarded transactions, since their
  changes are in the host's `sync_log`. 4.3 either warm-starts from the forwarded transactions the workspace object
  saw (it could keep their ids in memory) or keeps the in-memory part only and accepts that a wake forgets a window.
- **Task 3.11** shows connected agents; rate-limit refusals are not shown there (they are not stored).
- **Task 4.10** may revisit the limits from production use.
