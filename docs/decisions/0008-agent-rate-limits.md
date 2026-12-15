# 0008: Agent rate limits, in memory with a warm start from the last minute of transactions

Status: **decided 2026-12-14** (controller ruling on pre-flight S16, `phase3-rulings.md`: in memory plus a warm start,
as proposed). Built in Task 3.10; charged per transaction and warm-started from `applied_tx` since its fix round 1
(controller rulings, 2026-12-15).

## Question

MCP agents write through the same transactions as people (Task 3.10). An agent in a loop can spend a deployment's Free
plan rows (100,000 written a day across every Durable Object) and fill its users' Inboxes in minutes. How are agent
writes limited, and where is the count kept, on a plan where every row written is a cost?

## Options

1. **A row per call** in the workspace object (a counter per agent and minute). Exact and durable, but every MCP write
   would write one more row: an MCP write is 5-13 rows (decision 0003), so 10-20 % more for every call.
2. **KV or a quota object.** KV allows 1,000 writes a day on Free (Task 3.9 already spends them on OAuth); a second
   object adds a request and a hop to every call.
3. **In memory in the workspace object, warm-started from what the transactions wrote anyway** (chosen). 0 rows
   written. The object is evicted after about 10 s idle; on an agent's first call after a wake, its window is rebuilt
   from the last minute of applied transactions.

## What was built

- **Per connected agent, not per user.** The key is `(userId, clientName)`, the actor's `userId` and `via`. A user who
  connects K agents under different client names gets K windows. An agent cannot widen its own limit: a new client name
  needs a new registration and the user's approval in a browser, and two clients with the same name share one window.
- **Limits** (`apps/worker/src/mcp/rate-limit.ts`): at most **60 write transactions and 10 delete transactions in any
  60 s** (`AGENT_WRITES_PER_MINUTE`, `AGENT_DELETES_PER_MINUTE`, a sliding window of transaction times). Read tools are not
  limited.
- **Charged per transaction, all or nothing** (fix round 1). A tool call works out how many transactions it will send
  and takes the charge for all of them with its first `submit` (`limit` and `count`; at most `CHARGE_MAX`, 10). When
  that does not fit the remaining window the whole call is refused with `rate_limited` before anything is applied ("at
  most 60 write transactions a minute per agent; this call needs 2: wait and try again"). Today every tool sends one
  transaction except `update_issue` that moves and edits (two): `create_issue` takes at most `TX_MAX_CREATES` (10)
  issues and, with their labels, at most `TX_MAX_OPS` (20) ops, so it is one transaction. The write tools (`create_issue`,
  `update_issue`, `add_comment`, `create_project`, `update_project`, `create_label`, `update_label`) are charged as writes,
  the delete tools (`delete_issue`, `restore_issue`, `archive_issue`, `archive_project`, `archive_label`) as deletes. The
  HTTP routes' own `submit` calls pass no `limit` and are not limited.
- **Where.** `AgentRateLimiter` in `WorkspaceObject`, checked in `submit` after the transaction is validated and before
  `hub.commit`. It tracks at most 1,000 agents, least recently used dropped first (they warm-start again).
- **Warm start** (fix round 1). Apply records two fields in an agent transaction's `applied_tx.result` (the same JSON
  value as the replay hash, so no extra row): `a`, the agent's key, and `d: 1` when the transaction holds a `destructive`
  op (`OP_TAGS`). The MCP tools make their transaction ids as UUIDv7, whose first 48 bits are the time, so the last
  minute is one range of `applied_tx`'s key: `recentAgentCalls` reads `tx_id` from the prefix of `now − 60 s` to a minute
  past now, keeps the agent's rows in SQL (`json_extract(result, '$.a')`) and reads only `d`. No `sync_log` payload is
  ever read. A read: 0 rows written. (The first version walked `sync_log` and brought each row's `data` into JavaScript;
  a busy minute of large edits made that unbounded. The `sync_log`-in-SQL variant measured 46-52 ms, since `created_at`
  sits after `data` in the row and every overflow page had to be walked.)
- **Known slack.** Eviction needs about 10 s idle, and reaching 10 deletes in a minute needs gaps under 6 s, so at most
  one window's burst gets through twice. A refused transaction is charged but writes nothing, so it is not seen by a
  later warm start.

## Numbers

- Rows written by the limiter: 0 (per call and per warm start).
- Warm start CPU (`apps/worker/test/rate-limit.timing.ts`, a busy minute: the agent's 60 transactions among 1,500 others
  in the same minute and 5,000 older ones): 8th of 9 runs 2 ms, median 1 ms (the 7 ms design line).
- Tests (`apps/worker/test/mcp.test.ts`): `11th delete in a minute is rate limited` (the 11th refused; another agent of
  the same user, and writes, still pass); `the limit survives an object restart` (10 archives, the object evicted, the
  next delete refused from the warm start; with the ids aged past 60 s it passes); `a call is charged per transaction and
  refused whole when its transactions do not fit` (59 writes, then a move-and-edit refused whole and nothing applied; a
  one-transaction call still fits).

## Residual risk (open)

The limits bound a minute, not a day. One agent may send 60 write transactions a minute, and the largest is about 170
rows (10 creates at 10 rows and 10 label links at 7, `ROWS_WRITTEN_BUDGET`): about 10,000 rows a minute, so a single
agent in a loop could spend the deployment's 100,000 rows a day in about **10 minutes**. A daily per-agent cap is not
built: it needs state that survives eviction for a whole day, which is a row per transaction (the cost option 1 avoids)
or a read over a day's range of `applied_tx` on every warm start (up to the deployment's whole day of transactions).
**Open question for Task 4.10's day simulation:** a daily row budget per agent (or per deployment for all agents), and
where its count lives.

## Pinned library and KV figures (from Task 3.9)

- `@cloudflare/workers-oauth-provider` **1.4.2**, pinned exactly (`apps/worker/package.json`).
- `agents` **0.36.0** and `@modelcontextprotocol/server` **2.4.0**, pinned exactly (Task 3.10; the newest that passed
  the 1,440-minute release-age gate on 2026-12-14).
- KV per agent, measured with a counting binding (Task 3.9): registration 1 write; authorization 1 list + 1 write;
  code exchange 2 writes; refresh 2 writes; each `/mcp` request 1 read; listing grants 1 list; revoke 1 list +
  (tokens + 1) deletes. On Free (1,000 writes a day), an agent that refreshes hourly spends 48 writes a day.
- CI's scripted agent (Task 3.10, `scripts/load-staging.ts`) spends at most 10 KV writes a UTC day: a registration
  (1, once per 90 days), a (re)authorization (1 list + 3 writes) when the cached grant is gone, then refreshes at
  2 writes each while the day's total stays ≤ 10. A re-authorization revokes the previous CI grant (1 list + about 3
  deletes), counted too; a lost or undecryptable cache counts the day as spent (fail closed).

## OAuth KV limits (Phase 3 final review, 2026-12-15)

KV on Free fails every further write (or list) of the UTC day once 1,000 are spent, and every agent's refresh, every
approval and every revoke need them. Task 3.9 capped anonymous `POST /register`; the authenticated calls are now held
too, by counters in the existing quota object (`oauth_calls`, `OAUTH_CALL_LIMITS` in `apps/worker/src/quota/object.ts`;
1 Durable Object request and 1 row written per counted call, no new binding), checked before the call spends anything,
so a refusal writes no KV:

| Call | Limit | Refusal |
|---|---|---|
| `POST /token` with a refresh token (2 KV writes) | 30 an hour per grant | 429, `temporarily_unavailable` (the refresh token stays good), `Retry-After` |
| An approval on the consent page (1 list, 1 write or more) | 20 a UTC day per user | 429 page |
| `GET /api/agents` (1 list) | 60 an hour per user | 429, `rate_limited` |

Only a refresh of an existing grant is counted (one KV read first): a made-up token writes no KV in the library and
must not spend the quota object's rows either. A counter that cannot be read refuses the call (503). Cancel, the consent
page itself, code exchange and revoke are not counted.

**Residual risk.** The limits slow one user down; they do not stop one from spending a day's KV. One grant refreshing at
its limit spends 60 writes an hour, about 1,000 in 17 hours; a user's listings spend 1,000 lists in about 17 hours; a
user approving 20 agents a day spends 20 lists and 20-40 writes. Several grants or several accounts (open sign-up, or
many members) multiply that, since nothing is counted per deployment. The deployer's allowlist and their members are the
remaining control. The `oauth_calls` rows are never pruned: one per grant that refreshed and per user that approved or
listed (Task 4.2's housekeeping may delete old periods).

## Decision

In memory per connected agent, charged per transaction, warm-started from the last minute of `applied_tx`, with the
limits above. A daily cap stays open (above).

## Consequences for this plan

- **Task 4.3 (project split).** After a split a project's MCP writes are committed by the project's host, whose
  `applied_tx` holds them. The workspace object forwards every MCP transaction (it is the `submit` the tools call), so
  its in-memory window still sees every one; only its warm start loses the forwarded transactions. 4.3 either records
  `a`/`d` for the forwarded transactions in the workspace object (in memory, or in the rows it already writes) or keeps
  the in-memory part only and accepts that a wake forgets a window.
- **Task 3.11** shows connected agents; rate-limit refusals are not shown there (they are not stored).
- **Task 4.10** decides the daily budget question above and may revisit the limits from production use.

## `/mcp` CPU: the first call on a fresh instance (user ruling 2026-12-15)

Measured on staging from Workers Logs (`$workers.cpuTimeMs`, CPU time, floored), 100 `/mcp` calls over four loads:

- A call on an instance that has already served `/mcp` costs **3–9 ms**. The Durable Object RPCs behind the tools cost 0–4 ms (`search` 3–4, `issueByKey`/`lookup`/`submit` 0–2).
- The **first `/mcp` call on each fresh instance** cost 13–34 ms before the startup warm-up (`apps/worker/src/mcp/server.ts`, `warmMessagePath`, commit cc146e7) and **16 ms** with it (up to 25 ms in CI's load after the deploy of 512fc23). What is left (about 7–10 ms) is the `agents` handler and the SDK's HTTP transport, which cannot run at startup (workerd forbids request and response streams at module scope).
- **`exceededCpu` outcomes: none.** Over the 7 days to 2026-12-15 (about 29,000 Worker and 18,000 object invocations on staging), every `/mcp` call, the 34 ms ones included, finished `ok`.

**Decision: keep `agents` and the MCP SDK, with the warm-up, and accept the first-call cost as a known exception to the 10 ms design rule for `/mcp` only.** Why: MCP is a bonus feature, not the product, and the user wants fewer things to maintain. An own MCP handler would remove the cost but means tracking the MCP spec and client quirks ourselves. This is unlike Better Auth (decision 0005), which went over on every sign-in.

**Tripwire.** The CI CPU gate (Task 2.10, on Workers Logs, `scripts/check-cpu-budget.ts`) fails on any `exceededCpu` outcome on any route, the Worker's or an object's, `/mcp` included, and on any other `exceeded…` outcome (`exceededMemory` and the like) the same way (controller ruling 2026-12-15). A call whose row has no outcome fails too: the tripwire could not see it (fix round 1). **Exactly `POST /mcp` is held only to that tripwire, and reported separately** (user ruling 2026-12-15, superseding "held to the 20 ms cap"): it is left out of the 10 ms share, the 20 ms warm cap, the per-route 7 ms rule and the 50 ms cold cap, and the gate prints its own line (calls, p50, p90, max, calls at 10 ms or more). Every other route keeps every rule, including a path under `/mcp/` (its route mark is `POST /mcp/*`, fix round 1). Why not the 20 ms cap: CI's run of 512fc23 (Workers Logs, 2026-12-15 05:40:03Z) had a first `/mcp` call at 25 ms on a fresh instance even with the warm-up, finished `ok`; the user's criterion for revisiting is `exceededCpu`, not a CPU figure. Cost if wrong: `/mcp` could drift slower unseen by CI until Cloudflare stops calls; the weekly watch below shows the drift.

**Weekly watch (the long-term watch).** `.github/workflows/cpu-weekly.yml` runs `scripts/cpu-weekly.ts` every Monday at 06:00 UTC (and by hand): per route over the last 7 days of Workers Logs, the calls, p50/p90/max CPU, the calls at 10 ms or more and the outcomes other than `ok`, `/mcp` on its own line, in the job summary. It goes red on any `exceededCpu` (or another `exceeded…` outcome), and, failing closed, on a row without an outcome or a readable CPU, on a sampled row and on a script with no invocations in the week (the query, the token or observability is broken); `canceled` and disconnected sockets are normal. Workers Logs keeps 7 days on the Free plan; measured on this account, the oldest staging row read on 2026-12-15 07:27Z was from 2026-12-09 14:27Z, so at least 6.7 days are kept, which matches. A weekly run reads the 7 days before it starts, so it sees about every invocation once: GitHub starts scheduled runs late by minutes to tens of minutes, which can leave a short gap between two runs, and rows at the retention edge can age out before they are read. GitHub pauses scheduled workflows after 60 days without a commit to the repository: after a quiet spell, re-enable it in the Actions tab. First run, by hand on 2026-12-15 over `filigree-staging`: 48,908 invocations, `/mcp` 125 calls, p50 6 ms, p90 13 ms, max 34 ms, 22 at 10 ms or more; `exceededCpu`: none.

The same query can be run by hand at any time:

```sql
SELECT attributes['$workers.outcome'] AS outcome, attributes['$workers.event.path'] AS path, count() AS n
FROM logs.workersLogs
WHERE timestamp >= '<7 days ago>' AND attributes['$workers.scriptName'] = '<script>' AND attributes['$workers.outcome'] != 'ok'
GROUP BY outcome, path
```

**Revisit** (write the own handler, or keep the SDK's message layer and replace only `agents`' HTTP adapter; both are written up in the plan ledger, 2026-12-15) when `/mcp` calls end in `exceededCpu`, or when agents report failed calls.
