<!-- Source: Claude Docs "Issue Tracker Architecture Recommendation (Cloudflare)", tab 1, https://claude.ai/artifact/VDvEcqubJJvtwZBjQ3ghVa — exported 2026-12-08. The doc's "Build plan" tab is folded into docs/superpowers/plans/2026-12-08-filigree-implementation.md. -->

# Issue Tracker Architecture Recommendation (Cloudflare)

2026-12-08 · Habib

## Summary

Build an open-source, local-first issue tracker that anyone deploys to their own Cloudflare account and runs on the Workers Free plan: React in the browser, Hono on Workers, one Durable Object per workspace as the live sync hub, and SQLite (Durable Object storage or D1) as the store. Search is a JQL-style query language compiled to SQL plus FTS5. The UI reads and writes a local copy of the data, so every click feels instant, the same way Linear does it.

| Layer | Recommendation | Why |
|---|---|---|
| Client UI | React + TypeScript + Vite, TanStack Router and TanStack Virtual | Mature ecosystem, virtualized lists for thousands of issues |
| Local store | LiveStore (SQLite in the browser) or a MobX object graph persisted to IndexedDB | Every read is local, so views render in one frame |
| API | Hono on Cloudflare Workers, Drizzle ORM, Zod validation | Small, typed, runs natively on Workers |
| Sync and real-time | One Durable Object per workspace, WebSockets with hibernation | Strongly consistent per-workspace state and fan-out of changes |
| Primary data | SQLite inside each workspace Durable Object | Shards by workspace; unlimited objects on the Free plan, where D1 allows only 10 databases |
| Cross-workspace data | One small D1 database for user accounts, sessions and the workspace directory | Small and rarely written; fits easily in D1's 500 MB Free limit |
| Search | JQL-style grammar → syntax tree → SQL + FTS5 on the server, local filter on the client | Structured filters plus full text in one query |
| Files | R2 (optional), reached only through the Worker's binding | Attachments and avatars; switched off when the deployer has not enabled R2 |
| Jobs | Queues and Workflows | Imports, webhooks, reindexing (in-app notifications: see the 2026-12-13 note under Supporting services) |
| Cache and config | Workers KV | Deployment settings that rarely change (Free allows 1,000 KV writes a day) |
| AI agents | MCP server at /mcp on the same Worker, with OAuth sign-in through Google or GitHub | Coding agents read, change and delete issues with the user's permissions |

*2026-12-13 (user ruling, plan Task 2.3): files go to R2 only through the Worker's `FILES` binding, never through presigned URLs or R2 API tokens, so every upload and download passes Filigree's own limits; R2 stays optional.*

The main trade-off: Durable Objects scale out, not up, so the design shards everything by workspace from day one.

## Goals and assumptions

The product is an open-source, self-hosted alternative to Linear, Jira and YouTrack. Six requirements drive the design:

- **Fast and responsive.** Opening an issue, switching views and filtering should feel instant, with no loading spinners on common actions.
- **Enough data for real projects.** Tens of thousands of issues per workspace with full comment and activity history, within the Free plan's 1 GB per workspace.
- **Structured search.** A query language that filters by project, assignee, state and other fields together, combined with full-text search.
- **Cloudflare only (hard rule).** Everything is hosted on Cloudflare: Workers, Durable Objects, D1, R2, Queues, Workflows, KV, Workers Analytics Engine and Email Service. No outside databases, search servers or SaaS APIs. The only exceptions are Google and GitHub sign-in (OAuth). Open-source libraries that run inside the app are fine. A need Cloudflare can't meet is built on Workers or cut.
- **Open source, self-hosted on the Free plan.** Each person deploys their own copy to their own Cloudflare account. The core runs on the Workers Free plan, and nothing in the design needs the Paid plan.
- **Friendly to AI agents.** Coding agents such as Claude Code, Cursor and Codex connect over MCP and work on issues the way a person does.

Assumptions behind this recommendation:

- Data belongs to a workspace, and most queries stay inside one workspace. A deployment can hold several workspaces, and they all share one account's Free plan limits (5 GB of Durable Object storage in total).
- A single workspace fits comfortably inside 1 GB of SQLite, the Free plan's limit per Durable Object. A workspace that outgrows it is split by project.
- The team writes TypeScript end to end.
- Offline editing is nice to have, not a launch requirement. Instant UI is the requirement.

## Architecture overview

> _Diagram in the source doc: System architecture · browser, Workers, storage_

The browser reads and writes its local store. The workspace Durable Object orders every change, saves it in SQLite, and pushes it to the other clients.

## Frontend

The client is a single-page app served as Workers static assets. Speed comes from reading local data, not from the framework.

- **Framework:** React + TypeScript + Vite. Svelte or Solid also work, but React has the deepest library support for this kind of app.
- **Routing and data views:** TanStack Router for typed routes. TanStack Virtual for issue lists and boards, so 10,000 rows render as fast as 50.
- **Local store:** an in-memory model of the workspace, persisted to IndexedDB or browser SQLite. Linear uses a MobX object graph saved to IndexedDB. LiveStore is a ready-made option with a Cloudflare sync backend.
- **Mutations:** optimistic. A change updates the local store first, then queues a transaction to the server. The server's reply confirms it or rolls it back.
- **UI kit:** Tailwind plus headless components (Radix or React Aria) for menus, command palette and keyboard shortcuts.
- **Search bar:** CodeMirror 6 with a Lezer grammar, for syntax highlighting and field-aware autocomplete (see Search).

## Speed rules

A page change appears within one frame, because nothing between a click and the new page waits on the network. Gateweave Track, also on Cloudflare Workers, breaks this rule: each page change waits for session and workspace lookups in D1, and takes 0.45 to 1.25 s.

- No network request between a click and the new page. Every page draws from the local store; the server is contacted only in the background, to sync and save changes.
- Check sign-in once, when the app opens and when the WebSocket connects. If the session has expired, the server closes the connection and the app goes to the sign-in page.
- Keep workspace details (name, role, settings) in the local store, like issues. Never fetch them per page.
- Ship page code with the app or preload it, so a click never waits on a JavaScript download.
- An automated browser test measures click-to-new-page time on a large test workspace. Issue pages and the Inbox must paint in the first frame after the input with no refresh missed (≥ 95 % per run); list pages and palette → issue have a 33 ms p95 on the 10,000-issue seed. No network request between an input and the new page; a page may fetch after it is shown. Measured from the input event to after the destination frame's paint.

*2026-12-14 (user ruling, plan Task 2.8): the single 16 ms click-to-page budget became the two-part budget above. Issue pages take 11–15 ms of work, so a real input that lands late in a refresh can still paint one refresh later.*

## Sync layer

Each workspace gets one Durable Object. It owns that workspace's data, accepts writes, and pushes changes to every connected client over WebSockets.

Zero and ElectricSQL are strong sync engines, but each needs its own long-running server outside Cloudflare, which the Cloudflare-only rule excludes. Durable Objects fill that role.

- **Initial load.** On first open, the client downloads a snapshot of the workspace (or of the projects the user can see) and stores it locally. The snapshot comes in pages, so no single request goes over the Free plan's 10 ms of CPU time.
- **Writes.** The client sends a transaction (for example, change issue state). The Durable Object validates permissions, applies it in SQLite, and appends it to an ordered change log with a sync ID.
- **Fan-out.** The Durable Object sends the change to each connected client allowed to see its project, and those clients apply it to their local store.
- **Reconnect.** A client that was away sends its last sync ID and receives only the changes since then that it is allowed to see. If it is too far behind, it reloads a fresh snapshot. That lets the Durable Object prune old sync log entries on a schedule and stay under 1 GB.
- **Conflicts.** The server is the authority and applies transactions in order, with last-write-wins per field. Rich-text descriptions can use a CRDT (Yjs) later if real-time co-editing is needed.

**Partial sync.** Large workspaces should not ship everything to every browser. Sync active issues for the projects a user belongs to eagerly. Load archived issues, old comments and activity history on demand.

**Options for the sync code:**

- **LiveStore** with its Cloudflare sync package (Durable Objects + D1 or Durable Object SQLite). Fastest start.
- **Custom, Linear-style engine** on Durable Objects. More work, full control over the data model and partial sync.
- **TinyBase** or **cf-sync-kit** for simpler apps or prototypes.

Use WebSocket hibernation so idle connections don't keep a Durable Object active. On the Free plan this keeps a deployment inside 13,000 GB-seconds of active time a day.

## Data layer

Store each workspace's data in the SQLite database built into its Durable Object. Data that spans workspaces (user accounts, sessions, the workspace directory) goes to one small D1 database.

| Option | Size limit | Concurrency | Best for |
|---|---|---|---|
| SQLite in the workspace Durable Object | 1 GB per object and 5 GB per account on Free (10 GB per object on Paid); split large workspaces by project | One object per workspace | Primary store; the data sits next to the sync code |
| D1, one database per workspace | 500 MB per database and 10 databases on Free (10 GB per database on Paid) | Single-threaded per database | Not a good fit per workspace on Free: only 10 databases. Time Travel keeps 7 days of backups; export doesn't support FTS5 virtual tables |
| Central D1 database | 500 MB on Free | Single-threaded | User accounts, sessions and the workspace directory |

**Core tables** (per workspace): `projects`, `issues`, `issue_labels`, `labels`, `members`, `workflow_states`, `comments`, `activity`, `sync_log`.

**Indexes for the common filters:**

- `issues(project_id, state_id, assignee_id)` for board and list views.
- `issues(assignee_id, state_id)` for "my issues".
- `issues(updated_at)` for recent activity and incremental sync.
- `sync_log(sync_id)` for reconnect catch-up.
- An FTS5 virtual table `issues_fts(title, description)` kept in step with triggers.

Use Drizzle for schema and migrations. Keep issue keys (like WEB-123) as a per-project counter, assigned by the Durable Object so they never collide.

## Search and query language

Search is a small query language, like JQL or YouTrack queries. One grammar produces one syntax tree, and two compilers run it: SQL on the server and an in-memory filter on the client.

**Example query:**

```
project: WEB assignee: me state: Open, "In Progress" label: -wontfix updated: >now-7d login bug
```

**Pipeline:**

- **Grammar.** Fields (`project`, `assignee`, `state`, `label`, `priority`, `created`, `updated`, `reporter`), operators (`:`, `>` and `<` for dates, `-` for negation only, ranges, `and`, `or`, parentheses), and special values (`me`, `now-7d` for relative dates, `empty`). A leading `-` always means negation, so a date value never starts with one. Anything left over is free text.
- **Parser.** A hand-written recursive-descent parser turns the string into a typed syntax tree (decision 0007). Both run in the browser and in Workers, so the client and server share one parser.
- **Editor.** CodeMirror 6 with a Lezer version of the grammar. It highlights fields and suggests values as you type (`assignee:` lists members, `state:` lists workflow states).
- **Server compiler.** The syntax tree becomes parameterized SQL. Structured fields become indexed `WHERE` clauses; free text becomes an FTS5 `MATCH` joined on the issue's rowid. User text never goes into the SQL string directly. Results are paged (LIMIT 50) to keep each query well inside the Free plan's 10 ms of CPU time.
- **Client compiler.** The same syntax tree becomes a filter function over the local store, so results show in the same frame you type. The server query is used for archived data and anything not synced yet.

**Compiled SQL for the example:**

```sql
SELECT i.* FROM issues i
JOIN issues_fts f ON f.rowid = i.rowid
WHERE i.project_id = ?
  AND i.assignee_id = ?
  AND i.state_id IN (?, ?)
  AND i.id NOT IN (SELECT issue_id FROM issue_labels WHERE label_id = ?)
  AND i.updated_at >= ?
  AND f MATCH ?
ORDER BY f.rank
LIMIT 50;
```

**Extras:**

- **Saved searches** store the raw query string, the way Jira stores JQL filters.
- **Facet counts** (how many Open, In Progress, Done) come from a `GROUP BY` over the same `WHERE`. On the client, Orama can do typo-tolerant search with filters and facets.
- **Cross-workspace or semantic search** later: Workers AI embeddings stored in Vectorize, with a third compiler that turns the structured filters into Vectorize metadata filters.

## AI agents (MCP)

AI agents connect to an MCP server at `/mcp` on the same Worker, sign in through OAuth with the user's Google or GitHub account, and read, change and delete issues with that user's permissions. Their changes go through the workspace Durable Object like any other edit, so everyone sees them live, marked "Habib (via Claude Code)".

**Tools:**

- **Read:** search issues with the query language, get an issue with its comments and activity, list projects, labels, members and workflow states.
- **Write:** create issues, update fields (title, description, status, assignee, labels, priority, project), comment, create and edit projects and labels.
- **Delete:** delete or archive one issue at a time, restore deleted issues, archive projects and labels.

**How it works:**

- The server is built with `createMcpHandler` from Cloudflare's Agents SDK. It serves Streamable HTTP and is stateless, so it needs no Durable Object of its own.
- Each tool call becomes a transaction sent to the workspace Durable Object, which checks permissions, writes the change log and pushes the change to clients.
- `@cloudflare/workers-oauth-provider` makes the Worker an OAuth server. The agent opens the browser, the user signs in with Google or GitHub and approves the agent on a consent page that names the agent, the scopes (read, write, delete) and the workspace. PKCE is required.
- Access tokens last 1 hour and refresh tokens 30 days (the library's defaults). Tokens are stored only as hashes, in a KV namespace. Settings lists connected agents, each with a Revoke button.
- Search results are paged like in the app, so a tool call stays inside the Free plan's 10 ms of CPU.

**Safety:**

- **The handler checks scopes on every tool.** The OAuth library advertises scopes but doesn't enforce them.
- **Deletes are soft.** A deleted issue goes to a trash where anyone can restore it, so an agent's mistake can be undone. There is no bulk-delete tool.
- **Prompt injection.** Issue text written by others can contain instructions aimed at the agent. Soft delete, per-tool scopes, rate limits on write and delete tools, and the "via agent" mark limit the damage.
- **Consent per agent.** Each agent is approved on its own, so one agent can't reuse another's approval. The consent page can't be framed, and the server checks the browser Origin on every request.

**Later:** personal API keys for headless agents and scripts. Each key is random with a `trk_` prefix, shown once, stored as a hash, scoped (read, write, delete), with an expiry date and a Revoke button.

## Supporting services

Everything around the core also runs on Cloudflare, with no outside services.

| Need | Service | Notes |
|---|---|---|
| Authentication | Sign in with Google, GitHub or both (OAuth) using our own small OAuth code (WebCrypto and `fetch`, no library), with our own sessions stored in D1 (decision 0005). No passwords or password hashes are stored | Collaborators join by invite link with a Google or GitHub account. Two sign-ins are linked to one account only when both providers report the same verified email. Sign-in is a short exchange with the provider, so it fits the Free plan's 10 ms of CPU |
| Attachments and avatars | R2 (optional) | Uploads and downloads go through the Worker's R2 binding, which checks access and enforces size, file type, storage and monthly caps; the bucket stays private |
| Background jobs | Queues | Outgoing webhooks, search reindexing; Free keeps messages for 24 hours. Not in-app notifications (note below) |
| Long multi-step jobs | Workflows | Jira and YouTrack imports, bulk edits, exports, in small steps (10 ms of CPU per step on Free) |
| Config and routing | Workers KV | Deployment settings; each workspace's Durable Object is found by name, so routing needs no KV writes |
| Scheduled work | Cron Triggers | Sync log pruning, cleanup, SLA checks (5 cron triggers per account on Free) |
| Product analytics | Workers Analytics Engine (100,000 data points a day on Free) | Keep analytics off the workspace databases |
| Observability | Workers Logs (Tail Workers are Workers Paid only: Cloudflare refused them with code 100150 on 2026-12-13, so the CPU gate moves to Workers Logs, plan Task 2.10); browser errors posted to a Worker endpoint and counted in Workers Analytics Engine | Trace each sync transaction by its ID |
| Email | Cloudflare Email Service (beta), to addresses verified in the deployer's account only | Sending to anyone else needs the Paid plan, so the design doesn't rely on email |

*2026-12-13 (user ruling, plan Task 2.4): in-app notifications do not use Queues. The Durable Object that commits a change writes the notification rows itself, after the commit (after a project split, the workspace object writes them from the host's outbox), because at one Queue message per change the 10,000 Queue operations a day run out at about 3,333 changes, below the planned edits a day (5,000 then; 4,900 since Task 2.4's measurement). The Wrangler config therefore declares no Queue.*

*2026-12-13 (user ruling, plan Task 2.3): attachments no longer use presigned URLs straight from the browser. R2 has no blocking spend limit and budget alerts only send email, so the Worker streams every file through its binding and stops at its own caps (decision 0006).*

## Limits, scaling and risks

The design holds up as long as each workspace stays a self-contained shard. Most risks come from data that doesn't fit that shape.

| Risk | Impact | Mitigation |
|---|---|---|
| One very large or very busy workspace | A single Durable Object or D1 database is single-threaded and has a size cap; writes queue up | Shard by project inside the workspace, with a thin workspace object for membership and permissions. Views across projects ("my issues") then query several objects, so design for it before launch. Move history and activity to separate storage |
| Free plan storage: 1 GB per Durable Object, 5 GB per account | A workspace or a whole deployment fills up | Prune the sync log, keep attachments in R2, split large workspaces by project, or move that account to the Paid plan |
| Free plan CPU and daily limits | Requests fail once a limit is hit | Page every response, batch imports, hibernate idle WebSockets (see Self-hosting on the Free plan) |
| Queries across workspaces | No single database to query | Rare in a personal deployment: the client asks each workspace's object and merges the results |
| Browser memory on big workspaces | Slow startup, tab crashes | Partial sync, archived data on demand, virtualized lists |
| Sync bugs (lost or duplicated changes) | Users lose trust quickly | Idempotent transaction IDs, ordered sync IDs, a full-resync fallback, sync tests from day one |
| Search relevance beyond FTS5 | Weak typo tolerance and ranking | Orama on the client; Vectorize with Workers AI embeddings later |
| Cloudflare lock-in | Hard to move hosting | Keep business logic in plain TypeScript modules; Durable Object code is a thin shell |

**Costs to watch:** none on the Free plan. Going over a limit makes requests fail instead of adding charges, so the limits below decide how far one deployment goes. R2 is the exception: once enabled it bills past its free tier, so Filigree enforces its own caps below that tier. *(2026-12-13, plan Task 2.3.)*

## Self-hosting on the Free plan

Each person deploys their own copy to their own Cloudflare account, and the core runs on the Workers Free plan. Every workspace in a deployment shares that account's limits, so the design keeps each request small and each workspace under 1 GB.

| Free plan limit | Value | Design rule |
|---|---|---|
| CPU time per request | 10 ms | Page snapshots and search results; run imports and reindexing in small batches |
| Requests (Workers, and Durable Objects separately) | 100,000 a day each | Read from the local store, so most clicks make no request |
| Durable Object active time | 13,000 GB-s a day | Hibernate idle WebSockets |
| Durable Object storage | 1 GB per object, 5 GB per account | Prune the sync log; attachments go to R2 |
| SQLite rows written (Durable Objects and D1, each) | 100,000 a day | Keep indexes few; batch bulk edits |
| D1 | 500 MB per database, 10 databases | One small D1 database for accounts and sessions only |
| KV writes | 1,000 a day | KV only for settings and MCP OAuth tokens; an agent refreshing its token hourly writes a few dozen times a day |
| R2 (optional; needs a card on file) | 10 GB-month stored, 1M Class A and 10M Class B operations a month | Attachments and avatars only; the Worker caps itself at 8 GB stored and half the monthly operations, with per-user and daily upload limits |
| Queues | 10,000 operations a day, messages kept 24 hours | Webhooks only (not notifications, 2026-12-13 note above) |
| Cron Triggers | 5 per account | One scheduled Worker runs all housekeeping |
| Email Service | Verified addresses only | Owner alerts only; collaborators join by invite link |

*2026-12-13 (user ruling, plan Task 2.3): the R2 row now states the operation limits as well as storage, and the caps Filigree enforces below them, because R2 can bill once enabled.*

**Deploying and upgrading:**

- One Wrangler config declares the Worker, the Durable Object classes (since 2026-12-13 also the `QuotaObject` that counts R2 use, plan Task 2.3), the D1 database, the R2 bucket (since 2026-12-13 only when the deployer enables R2: the default config has none, plan Task 2.3) and, until 2026-12-13, the Queue (since then no Queue: see the note under Supporting services). A Deploy to Cloudflare button creates them in the deployer's account.
- The deployer sets up Google sign-in, GitHub sign-in or both, and the sign-in page shows whichever are set up. Google needs an OAuth client with basic scopes only, set to In production, so any Google account can sign in without Google verification. GitHub needs an OAuth App with the deployment's callback URL (up to 10 per app), asking for the user:email scope so a private email can still be read. Each client ID and secret goes in as a Wrangler secret. Without brand verification, Google's sign-in screen shows the deployment's domain instead of the app's name.
- Each Durable Object stores its schema version and migrates itself on first start after an upgrade. The D1 database uses Drizzle migrations, run at deploy.
- Upgrading means deploying a newer release over the old one.

Open question: which open-source licence (for example MIT or AGPL).

## Phased roadmap

> _Diagram in the source doc: Roadmap · 4 phases, each with a gate_

Each phase ends at a gate you can test. Search comes after the core tracker because it compiles against the final schema and the local store.

## References

- [Scaling the Linear Sync Engine](https://linear.app/blog/scaling-the-linear-sync-engine) — Linear
- [Rebuilding the delta sync read path](https://linear.app/blog/rebuilding-delta-sync-read-path) — Linear
- [Reverse-engineering Linear's sync engine](https://github.com/wzhudev/reverse-linear-sync-engine) — GitHub
- [An Object Sync Engine for Local-first Apps](https://stack.convex.dev/object-sync-engine) — Convex
- [Zero reaches 1.0](https://infoq.com/news/2026/06/zero-version-1) — InfoQ
- [SQLite in Durable Objects](https://blog.cloudflare.com/sqlite-in-durable-objects) — Cloudflare
- [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) — Cloudflare
- [Durable Objects limits](https://developers.cloudflare.com/durable-objects/platform/limits/) — Cloudflare
- [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/) — Cloudflare
- [D1 limits](https://developers.cloudflare.com/d1/platform/limits) — Cloudflare
- [D1 SQL statements and FTS5 support](https://developers.cloudflare.com/d1/reference/sql-statements) — Cloudflare
- [D1 import and export](https://developers.cloudflare.com/d1/best-practices/import-export-data/) — Cloudflare
- [Email Service](https://developers.cloudflare.com/email-service/) — Cloudflare
- [Vectorize](https://developers.cloudflare.com/vectorize/) — Cloudflare
- [LiveStore Cloudflare sync provider](https://docs.livestore.dev/sync-providers/cloudflare) — LiveStore
- [TinyBase with Durable Objects](https://tinybase.org/guides/integrations/cloudflare-durable-objects) — TinyBase
- [SQLite FTS5](https://sqlite.org/fts5.html) — SQLite
- [Orama filters](https://docs.orama.com/open-source/usage/search/filters) — Orama
- [OpenID Connect](https://developers.google.com/identity/protocols/oauth2/openid-connect) — Google
- [Manage app audience](https://support.google.com/cloud/answer/15549945) — Google
- [Unverified apps](https://support.google.com/cloud/answer/13463073) — Google
- [MCP server handler](https://developers.cloudflare.com/agents/model-context-protocol/apis/handler-api/) — Cloudflare
- [Securing MCP servers](https://developers.cloudflare.com/agents/model-context-protocol/guides/securing-mcp-server/) — Cloudflare
- [workers-oauth-provider](https://github.com/cloudflare/workers-oauth-provider) — GitHub
- [Creating an OAuth app](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/creating-an-oauth-app) — GitHub
- [Authorizing OAuth apps](https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps) — GitHub
