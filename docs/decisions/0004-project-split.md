# 0004: Project split boundary

Status: decided, 2026-12-11 (Spike 0.9). This is a design record: nothing was built, deployed or measured. Every cost below is computed from the Free plan limits, Cloudflare's published pricing rules and the row counts that decision 0003 measured. Estimates are labelled as estimates. The plan edits at the end are proposals, and none has been applied.

## Question

On the Free plan, one SQLite Durable Object holds at most 1 GB, gets 10 ms of CPU per request, and shares the account's 100,000 rows written a day. Task 4.3 can split a large workspace so that a project gets its own object. Before Phase 1 code exists, this record settles five things:

- which object owns each table;
- how a client subscribes after a split, and how sync IDs are ordered across objects;
- what happens to transactions and permission changes that span objects;
- the rules Phase 1 code must follow so the split is a migration, not a rewrite;
- which plan tasks those rules change.

## Options

**Split granularity**

- **G1. Every project gets its own object at split time**, and the workspace object keeps only membership and configuration.
- **G2. The workspace object stays a project host.** A split moves chosen projects, largest first, each into its own object. Small projects stay in the workspace object. Each moved project's object hosts exactly one project.
- **G3. One object per project from Phase 1 on.** No split ever happens.

**Subscription model**

- **S1. One socket per object.** The client opens a socket to the workspace object and one to each object that hosts a project it can see.
- **S2. The workspace object relays.** The client opens one socket to the workspace object, which forwards transactions to the project objects and fans out their changes.

**Labels**

- **L1. Workspace-wide**, so `issue_labels` in a project object refers to a label in the workspace object.
- **L2. Per project**, so labels move with their project.

**How a project object learns about permissions**

- **P1. It asks the workspace object** on every transaction and every fan-out.
- **P2. It keeps a read-only mirror** of the workspace tables it needs. The workspace object pushes revocations to the mirror and refreshes it on a lookup miss.

## Analysis

### Facts used

- **Durable Object requests** (developers.cloudflare.com/durable-objects/platform/pricing, read 2026-12-11). The Free plan allows 100,000 a day, counted separately from Worker requests. The following count as requests:
  - HTTP requests;
  - RPC sessions ("every RPC method call on a Durable Objects stub is its own RPC session and therefore a single billed request");
  - incoming WebSocket messages;
  - alarm invocations.

  Opening a WebSocket costs one request. Outgoing messages and protocol pings are free. `setWebSocketAutoResponse` replies cost no duration.

  For billing, 20 incoming messages count as one request. The page does not say whether the Free plan's daily limit counts them the same way, so this record gives both readings, 20:1 and 1:1. An incoming message to a hibernated object wakes it and is counted like any other message.
- **Rows written: 100,000 a day per account, across every object.** A split adds no row allowance. Decision 0003's planning value of 5,000 edits a day is sized to use about all of it.
- **Per-row write costs** (0003, with the proposed shapes):
  - an issue insert writes 7 rows with FTS5;
  - a comment, 2;
  - an `activity` row, 1;
  - an `issue_labels` row, 1;
  - an `applied_tx` row, 1;
  - a deleted row, 1 (plus 1 for the FTS delete trigger when the row is an issue).
- **Catch-up and fan-out are serialized per object** (0001), and the paging constants hold per object (0002). Neither depends on how many objects a workspace has.

### Table placement

Every table lives in exactly one owning object. "Mirror" means the project object keeps a read-only copy with **the same name and columns**, written only by the workspace object's access propagation, never by an op, and never added to the project object's `sync_log`. Because the names and columns match, Phase 1's apply code reads the same SQL in either object.

| Table | Owner | Reason |
|---|---|---|
| `members` | workspace (all rows mirrored in each project object) | Roles are workspace-wide. A project object needs a member's role for `can()` at apply time and at connect. |
| `projects` | workspace (each project object mirrors its own row) | This is the project directory: key, visibility, archive state and, after Task 4.3, `host`. The project object needs its key to format `created` keys in an `ack`. |
| `project_members` | workspace (each project object mirrors its own project's rows) | Membership is a permission. The project object needs it for `canSeeProject`. |
| `labels` | workspace (all rows mirrored in each project object) | **L1.** Task 2.1's schema has no `project_id`. The `label:` filter and Task 3.2's single `labelsByName` map are workspace-wide. A rename touches one row. |
| `workflow_states` | project | The rows already carry `project_id` (Task 1.5, `tools/seed`). An issue's `state_id` is checked in the same transaction as the issue. Task 3.2 already maps a state name to IDs in every project, so cross-project `state:` filters need no shared table. |
| `issues`, `issues_fts` | project | This is the bulk of the data. FTS5 triggers fire in the same transaction as the issue. |
| `issue_labels` | project (**add `project_id`**) | Written in the same transaction as the issue's `updated_at` bump and its `activity` row (0003). It holds label IDs from the workspace object. |
| `comments` | project | Written in the same transaction as the issue's `updated_at` bump. |
| `activity` | project | Written in the same transaction as the edit it records (0003 budgets). Label changes record label **IDs**, not names. |
| `attachments` | project | Per-issue metadata, checked against project visibility on download. The R2 key prefix is per **workspace** (`<workspaceId>/…`, Task 2.3), so neither a split nor a move copies R2 objects. If R2 is not enabled, the table stays empty. |
| `counters` | project (**new; replaces `projects.issue_counter`**) | `issue.create` increments the counter in the same transaction as the insert, and that transaction must stay inside one object. One row per project: `counters(project_id TEXT PRIMARY KEY, issue_counter INTEGER NOT NULL) WITHOUT ROWID`. An `UPDATE` costs 1 row, the same as the column it replaces, so 0003's `issue.create` budget (9, or 10 with FTS5) is unchanged. |
| `notifications` | workspace (**add `project_id`**) | The inbox is one list per user across projects. Rows arrive through the Queue consumer (Task 2.4), which is asynchronous already, so they never need to be atomic with a project transaction. `project_id` lets the inbox hide a project the user can no longer see. |
| `saved_searches` | workspace | Owned by a user, with a query string that can span projects. |
| `sync_log` | every object, its own | Sync IDs are per object. |
| `applied_tx` | every object, its own (**add `project_id`**, the transaction's scope) | A transaction is applied, and deduplicated, by the one object that owns its scope (rule 5). `project_id` lets a split copy a project's recent rows, so a client that resends an outbox transaction to the new object after the split gets a replay and not a second apply. |
| `meta` | every object, its own | `pruned_floor` is per object. Add `role` (`workspace` or `project`), and after a split `origin` and `last_cutover_sync_id` (see below). |

Tables that the Step 1 list leaves out:

- `import_jobs` (Task 4.5): workspace, because a job routes its transactions to several objects;
- the agent rate-limit state (Task 3.10): workspace, because MCP enters through it;
- `invites`: already D1 (Task 2.2);
- `access_outbox`: workspace, Phase 4 only (see below).

**L2 (per-project labels) is rejected.** It would make every `label:` query and Task 3.2's name map per project. It would also make a label shared by two projects into two labels, and it would change Task 2.1's schema and UI for a benefit that applies only after a split.

### Transactions that span objects

**Rule: one transaction has one scope**, either one project or the workspace. Every op kind has a fixed scope:

- **project scope:** `issue.*`, `comment.*`, `attachment.*`, `issue.addLabel` and `issue.removeLabel`;
- **workspace scope:** `member.*`, `project.create`, `project.update`, `project.setMembers`, `project.archive`, `label.*`, `savedSearch.*` and `notification.markRead`.

So one object applies each transaction atomically, and its `applied_tx` deduplicates it. The client builds one transaction per scope. Task 2.5's bulk bar over a selection that spans projects sends one transaction per project. Each is still atomic within its project; together they are not, which is acceptable for a bulk edit.

`project.create` is workspace-scoped but writes the new project's `workflow_states`. While the workspace object hosts the project, that is one transaction. When a new project gets its own object, the workspace object initializes that object first and then commits the `projects` row.

Three operations cross objects, and each is a server-side workflow with its own idempotency key:

- **Moving an issue between projects.** `IssuePatch` never contains `projectId`. A move is a separate op, `issue.move { issueId, toProjectId, stateId }`. It goes alone in a workspace-scope transaction and runs through `moveIssue` in `cross-project.ts`.
  - **Both projects in one object** (all of Phases 1–3): one transaction, fully atomic. It updates the issue's `project_id`, takes a new `number` from the target's `counters` row, maps the state, and moves children by updating their `project_id`. The `sync_log` gets an `insert` of the issue (and its children) under the target `projectId`, and a `delete` of the issue under the source `projectId`. The issue keeps its `id`.
  - **Two objects:** a Workflow whose steps are idempotent and keyed by the transaction's ID.
    1. Lock the issue in the source object. Writes to it get a temporary reject (below).
    2. Insert it into the target in batches, with its comments, activity, labels and attachments. The target object assigns the new number.
    3. Delete it in the source; both objects log these changes.

    **This is not atomic.** In the window between steps 2 and 3, a client that sees both projects may get the target `insert` first. Because the `id` is the same and of the client rule (rule 10), the issue shows once, in the target. It is never lost: the source deletes only after the target has committed. The `ack` arrives before the move finishes, so the client keeps the op pending until it sees the target's `insert` for that issue.
- **Renaming a label.** No fan-out: project rows refer to label IDs, never names. A rename writes one workspace row and one workspace change, and is atomic.
  - **Archiving a label** writes the workspace row and pushes the mirror row to each host, the same way as an access change. Until a host has the push, that host may still accept a new link to the label. That is harmless: Task 3.8's archive hides the label and keeps existing links.
  - A **new label** reaches a host when that host misses the label on lookup. The host then pulls the label from the workspace object: one RPC, only on a miss. So an `issue.addLabel` that arrives before the label's mirror row is not rejected.
- **Removing or downgrading a member**, and changing project membership or visibility. The workspace object commits the change atomically, in the same transaction as an `access_outbox` row for each affected host. It then calls each host's `syncAccess(rows)` RPC in parallel and waits for all of them **before it sends the `ack`**. Each host updates its mirror and runs `refreshVisibility` on its own sockets: a socket that can no longer see any project there is closed with 4403, and the others get new attachments. The mirror check at apply rejects that user's queued transactions with `forbidden`. An alarm retries outbox rows that were not delivered.

### Permissions after a split

**P2 (mirror) is chosen.** P1 would cost one workspace-object request for every transaction and every fan-out, and would wake two objects for each edit.

With P2, a host decides permissions from its own tables, using the same `can` and `canSeeProject` calls on the same tables as Phase 1. Connecting to a host checks D1 membership in the Worker, as Task 1.7 does, and the mirror in the object.

**What "immediately" means (Review Focus 3).** Once the admin's action is acknowledged, every host has applied it. Between the workspace commit and a host's `syncAccess` there is a window of one RPC round trip. In that window a host can still fan out a change that was already being applied. Closing that window would need P1's per-fan-out check, so this record accepts the window. If the brief's "immediately" must mean zero window, the propagation order can be reversed for revocations: push to the hosts first, then commit in the workspace. That fails closed, but a failed commit then needs a compensating grant. That is a question for the user, and it does not change the boundary.

### Subscription model and its cost on the Free plan

The model is **S1 with G2: one socket per host object.** The client has one socket to the workspace object and one to each project object that hosts a project it can see. With G2, a typical split workspace has a few project objects (written *k* below), not one per project.

One simulated day for each option, using Task 4.10's day: 10 users and 5,000 edits. This is an estimate. Assumed: 2 tabs per user, 10 connects per tab a day, and *k* = 3 project objects. Searches and MCP calls are left out; they add the same amount to every option except where noted.

| | Phase 1 (one object) | S1 (socket per host) | S2 (workspace relays) |
|---|---|---|---|
| Socket opens (each 1 Worker request + 1 object request) | 200 | 800 | 200 |
| Incoming `hello`/`pull` messages | about 200 | about 800 | about 200, plus about 600 relay RPCs |
| Incoming `tx` messages | 5,000 | 5,000 | 5,000, plus 5,000 relay RPCs |
| **Object requests a day, messages at 20:1** | **about 460** | **about 1,090** | **about 6,060** |
| **Object requests a day, messages at 1:1** | **about 5,400** | **about 6,600** | **about 11,000** |
| Objects woken per edit | 1 | 1 | 2 |
| Fan-out CPU per edit | workspace object, all sockets | the host, its own sockets only | workspace object, all sockets, plus serializing every change across an RPC |
| Sockets per tab | 1 | 1 + *k* | 1 |

- **S1 costs at most about 1,200 more object requests a day than Phase 1**, all of them socket opens and hellos. It adds no per-edit cost.
- **S2 adds one full-price RPC for each edit and each pull.** That is about +5,600 requests a day here, wherever the 20:1 ratio applies, and it grows with edits. S2 also wakes the workspace object on every edit in every project, so every change passes through one single-threaded object, which is part of what the split was meant to relieve. Catch-up under S2 needs either a merged log in the workspace object, which would double rows written against 0003's budget, or a relayed pull for every batch.
- **CPU per edit** was not measured for either option. S1's fan-out is the same code as Phase 1 over fewer sockets.
- **Keep-alives must cost nothing, and with S1 this is a hard rule.** An application-level ping every 30 s on 1 + *k* sockets would be 20 tabs × 4 sockets × 2,880 = **230,400 incoming messages a day**. That is about 11,500 requests at 20:1, or over the whole limit at 1:1. Use protocol pings, or `setWebSocketAutoResponse` (0001's refinement for Task 1.7).
- **Connections.** Browsers limit a profile to a few hundred open WebSockets (Chrome about 255, Firefox 200). G2 keeps 1 + *k* small. G1 with 30 projects and 3 tabs would be about 90 sockets. The client shares nothing between tabs until Task 1.11's later multi-tab leader.
- **Routing.**
  - The browser knows each project's `host` from its store. It sends a project's transactions on that host's socket, and asks that host for snapshot pages.
  - The Worker builds the object name from the authenticated `workspaceId` and a project ID. It can never reach another workspace's object. The object checks that it hosts the project and answers `moved` if it does not.
  - MCP, imports and bulk jobs have no store. They submit through the workspace object, which forwards to the host: one extra request for each MCP write after a split. Rate limits stay in the workspace object.
- **Search across hosts** (Tasks 3.6 and 4.4) costs 1 + *k* object requests per page. The Worker merges at most (1 + *k*) × 50 rows. 0002's RPC variant measured about 3 ms of Worker CPU at p99 for 250 rows, so this fits. Facet counts merge by adding. FTS5 `rank` (bm25) is relative to each object's index, so free-text results merged across hosts are ordered only approximately. Task 4.4 should say so, or merge free-text results by `updated_at`.

**G1 is rejected.** It moves every small project, at the full rows cost below, and it multiplies sockets. **G3 is rejected for Phase 1.** It puts the whole cross-object machinery in front of Gate 1, which is the plan's riskiest gate. With the rules below, Phase 4 can still create new projects in their own objects (see "What a split costs").

### Sync IDs across objects, and learning of a split mid-session

- **Order within an object only.** Each object's `sync_id` increases strictly. Changes from different objects have no defined order, and clients never compare sync IDs across objects.
  - Two cross-object effects follow: a change in a project object can arrive before a workspace change it refers to (a new label or member), and a moved issue can arrive at the target before it leaves the source.
  - So the client store must tolerate references to entities it does not have yet, showing a placeholder until they arrive, and must apply rule 10.
- **Client state is per object.** The client keeps `lastSyncIds: Record<ObjectName, SyncId>` and one outbox entry per transaction, tagged with its scope. It runs one sync loop per object. A `resnapshot` from an object clears and reloads only that object's entities.
- **Names.** The workspace object keeps the name Task 1.7 gives it, the `workspaceId`. Renaming it later would orphan its storage. A project object is `<workspaceId>:<projectId>`.
- **The split happens while the project stays writable.** The steps:
  1. The project object copies the project's rows.
  2. It replays the workspace object's `sync_log` for that project from the point where the copy started. A change's insert carries the full row and an update carries its fields (Task 1.2), so the log can rebuild rows. `activity` and `applied_tx` are append-only and are copied by `created_at` watermark.
  3. A short freeze replays the last tail of the log.
  4. **Cutover:** one workspace transaction sets `projects.host` to the new object. That change is logged at workspace sync ID *S*. The new object records `meta.origin = { object: <workspace>, syncId: S }`, and its own sync IDs start at 1.
  5. The workspace object later deletes the project's rows in batches. These deletes are not logged: the rows still exist, in the new object.
- **A client learns of the split from the `projects` change at *S***, which arrives on its workspace socket.
  - **When it applies that change,** it has every change for the project up to *S*. It sets `lastSyncIds[newObject] = 0`, opens the new object's socket, and sends `hello { object, lastSyncId: 0 }`. It gets exactly the post-cutover changes, with no snapshot. If the new object has since pruned (`pruned_floor` > 0), the normal floor rule sends `resnapshot`.
  - **A client that loads a fresh workspace snapshot** already sees `host` set, and snapshots the new object instead.
  - **Transactions in flight** to the old object get the temporary reject `moved`. The client keeps them pending and resends them to the new host once that host has sent `caught-up`. The copied `applied_tx` rows turn a resend of an already-applied transaction into a replay.
- **A snapshot that runs across a cutover would miss rows.** Its pages after the cutover skip the moved project, but the client's catch-up from page 1's `syncId` tells it to say `hello` from 0. So the snapshot cursor carries page 1's `syncId`. The object answers 409 (restart the snapshot) when that `syncId` is below `meta.last_cutover_sync_id`.

### What a split costs on the Free plan

This is an estimate, not measured. It uses 0003's per-row costs and assumed row sizes.

Example project: 10,000 issues, 30,000 comments, 100,000 `activity` rows and 15,000 label links.

| | Rows written |
|---|---|
| Copy into the new object | 70,000 + 60,000 + 100,000 + 15,000 = **245,000** |
| Delete from the workspace object | 20,000 + 30,000 + 100,000 + 15,000 = **165,000** |
| Total | **about 410,000**: four days of an otherwise idle account's whole allowance |

With assumed sizes (an issue about 1 KB with its indexes, a comment about 400 B, an `activity` row about 120 B, and FTS5 about 0.3 KB per document), that project is about **40 MB**. So moving data costs on the order of **10,000 rows written per MB**.

- **Relieving a full 1 GB workspace by 300 MB** would take about 3 million rows. That is about 30 days of the account's whole allowance.
- **At 0003's planning value of 5,000 edits a day**, almost no allowance is left for copying.

In short, moving data costs about as many rows as writing it did in the first place, plus the deletes.

**So, on the Free plan, Task 4.3's "split is offered at 80%" and "briefly read-only" do not hold** for a workspace of that size:

- the copy must run online, under a daily rows budget, over days or weeks;
- the freeze can cover only the cutover;
- Task 4.2 must not prune the workspace `sync_log` below an active copy's position.

The cheaper lever is **creating new projects in their own object** once the workspace passes a size threshold. That copies nothing.

On the Paid plan the same copy costs a few dollars and takes hours. None of this changes the boundary; it changes Task 4.3 (Consequences).

### Conflicts with the brief's fixed rule

The fixed rule is kept as written. Three conflicts were found:

1. **"No SQL query joins two projects except through a function in `cross-project.ts`."**
   - **`cross-project.ts` cannot run SQL.** It runs in the Worker, and after the split the SQL runs in different objects.
   - **Read literally, the rule forbids statements Phase 1 needs.** Task 1.8's snapshot (`+project_id IN (…)`), Task 1.7's catch-up over `sync_log`, Task 4.2's prune, and Task 3.6's search and facets each read rows of several projects in one statement.

   These statements are safe. Each one serves one object's own stream, or gives a result that merges across objects. **Proposed clarification** (rule 2 below):
   - a statement may read several projects' rows through an explicit `project_id` list, or through a table local to the object;
   - it must never *relate* rows of two projects;
   - every result a user sees as one list across projects is combined by a function in `cross-project.ts`, which calls one RPC per object and merges.
2. **"Every per-project row carries `project_id`"** holds as written, but three tasks break it:
   - Task 2.1's `issue_labels` has no `project_id`;
   - Task 2.4's `notifications` has none;
   - Task 1.5 keeps per-project state (`issue_counter`) on the `projects` row, which belongs to the workspace.

   The fix is to amend those tasks, not the rule.
3. **"Sync state is keyed by object name"** holds, but three tasks are written for one object:
   - Task 1.10 has a single `lastSyncId`;
   - Task 1.11 treats 4403 as "leave the workspace" (after a split, 4403 from a project object means only that project);
   - Task 1.11 treats `resnapshot` as clearing the whole store.

### Do the 0002 and 0003 proposals matter?

The boundary holds whether or not they are adopted.

- **0003's shape proposals:**
  - **`sync_log` without `AUTOINCREMENT`.** A new project object's first `sync_id` is 1 either way. "Never delete the newest row" (proposed for Task 4.2) applies to each object separately.
  - **`WITHOUT ROWID` tables.** The new `project_id` columns on `applied_tx`, `issue_labels` and `notifications` are not in any key or index, so they write 0 extra rows in either shape.
  - **`counters`.** Updating `counters` costs 1 row, as `projects.issue_counter` did, so every 0003 budget is unchanged.
- **0002's proposals.** Pages bounded by rows scanned, catch-up bounded by `sync_id` range, and the frame cap are all per object. In a project object, which holds one project, the visibility filter keeps every row or none.
- **0001's serialized fan-out** gives the only order this record relies on: order within one object.

## Decision

1. **Placement:** as in the table above.
   - **The workspace object** owns `members`, `projects`, `project_members`, `labels`, `notifications` and `saved_searches`.
   - **A project object** owns `workflow_states`, `issues` (with `issues_fts`), `issue_labels`, `comments`, `activity`, `attachments` and `counters`.
   - **Each object has its own** `sync_log`, `applied_tx` and `meta`.
   - **Project objects mirror** `members`, their own `projects` row, their own `project_members` rows, and `labels`, read-only.
2. **Granularity: G2.** The workspace object remains a host. A split moves one project at a time into an object that hosts only that project.
3. **Subscription: S1, one socket per host object.** Sync IDs are per object, and the client keeps `lastSyncIds` keyed by object name. A client learns of a split from the `projects.host` change. A project's new object is caught up from `lastSyncId: 0`, which means "since the cutover".
4. **Permissions: P2, mirrors.** Revocations are pushed to every host before the `ack`, through a durable `access_outbox`. A lookup miss on a new ID pulls from the workspace object.
5. **Phase 1 rules.** Rules 1, 2 and 4 are the brief's fixed rule (rule 2 with the clarification above). Each rule says how it is checked.
   1. **Every per-project row carries `project_id`.** `schema.ts` exports `TABLE_PLACEMENT: Record<string, "workspace" | "project" | "object">`.
      - Check: a test asserts that every table in `sqlite_master` (except `sqlite_*` tables and FTS5 shadow tables) is classified, and that every `"project"` table has `project_id TEXT NOT NULL`. Each schema task extends the map.
   2. **No SQL statement relates rows of two projects.** That means no join, subquery or aggregate whose result depends on two projects' rows together. A statement may read several projects only through an explicit `project_id` list, or through an object-local table (`sync_log`, `applied_tx`, `meta`). Anything a user sees as one list across projects comes from a function in `cross-project.ts`.
      - Check: every PR that adds SQL is reviewed for joins; joins between project tables go through `issue_id` or carry `a.project_id = b.project_id`.
      - Check: **split-equivalence tests.** For snapshot (1.8), catch-up (1.7), and search and facets (3.6), the result for projects {A, B} equals the merge of the results for {A} and for {B}.
   3. **Only `cross-project.ts` gets Durable Object stubs.**
      - Check: an ESLint `no-restricted-syntax` rule on `getByName` and `idFromName` outside `apps/worker/src/workspace/cross-project.ts` and `apps/worker/test/**`.
   4. **Sync state is keyed by object name.**
      - The client stores `lastSyncIds[object]`.
      - `hello` carries `object`, and the server answers `resnapshot` to a `hello` for another object.
      - The first snapshot page returns `object` with `syncId`, and the snapshot cursor carries that `syncId`.
      - Each object has its own `meta.pruned_floor`.
      - Check: tests in 1.7, 1.8 and 1.10.
   5. **One transaction has one scope.** `Transaction` gains `projectId: string | null`. `OP_SCOPE: Record<Op["kind"], "project" | "workspace">` lives in `packages/sync`. Apply rejects with `invalid` any op whose target is outside the scope.
      - Check: the `Record` type covers every op kind, and a 1.6 test does the rest.
   6. **Project-scope apply code reads workspace tables** only from the mirrored set (`members`, `projects`, `project_members`, `labels`), only by key, and never writes them. Workspace-scope ops are applied in their own function, which ends by calling `onAccessChanged(userIds, projectIds)`. In Phase 1 that function only runs `refreshVisibility`.
      - Check: review of the file layout in `apply.ts`.
   7. **Project rows refer to workspace rows by ID**, never by a copied name. This includes label IDs in `activity`.
      - Check: review in 2.1.
   8. **Per-project state that changes with project writes lives in project tables.** The issue counter is in `counters`, not in `projects`.
      - Check: rule 1's test classifies `projects` as `"workspace"`, and a 1.6 test asserts that `issue.create` writes no row of a `"workspace"` table.
   9. **`sync_log` is a complete data log for project tables.** Every write to a project table appears as a change from which the row can be rebuilt. The exceptions are the append-only `activity` and `applied_tx` tables and the `counters` row. The log has no synthetic changes; for example, Task 4.1's "remove from client" is decided at fan-out, not logged as a delete.
      - Check: a 1.6 test applies random transactions, rebuilds `issues` from `sync_log` alone, and compares the result with the table.
   10. **The client applies an `update` or `delete` of a project entity only when the change's `projectId` equals the stored row's.** An `insert` upserts. `resnapshot(object)` clears only the entities that object owns.
       - Check: tests in 1.10.
6. **`cross-project.ts` in Phase 1** is created by Task 1.7 (not 4.3). It runs no SQL. With one object it is a pass-through:
   ```ts
   // packages/sync/src/objects.ts
   type ObjectName = string;
   workspaceObjectName(workspaceId: string): ObjectName                     // = workspaceId
   projectObjectName(workspaceId: string, projectId: string): ObjectName    // Phase 4: `${workspaceId}:${projectId}`
   // apps/worker/src/workspace/cross-project.ts
   workspaceStub(env: Env, workspaceId: string): DurableObjectStub<WorkspaceObject>
   hostStub(env: Env, workspaceId: string, object: ObjectName): DurableObjectStub<WorkspaceObject>   // Phase 1: throws unless object is the workspace object
   forEachHost<T>(env: Env, workspaceId: string, fn: (stub, object: ObjectName) => Promise<T>): Promise<T[]>  // Phase 1: calls fn once
   ```
   - **Phase 3 adds** `searchAcrossProjects` and `facetsAcrossProjects` (Task 3.6, each one RPC per host, merged), and `moveIssue` (Task 3.10). With one host, `moveIssue` is a single atomic RPC.
   - **Task 4.4** turns the search function into `queryAcrossProjects`, with a cursor holding one position per host.
   - **Task 4.3** fills in `hostStub` and `forEachHost` from `projects.host`.

## Consequences for this plan

These are proposed plan edits; none has been applied. Tasks not listed need no change.

**Phase 1**

- **Task 1.2.**
  - Add `Transaction.projectId: string | null`, `OP_SCOPE` and `objects.ts` (`ObjectName`, plus the two name functions).
  - `hello` gains `object: ObjectName`.
  - Tests: parse rejects a transaction whose `issue.create.projectId` differs from `tx.projectId`, and one that puts a workspace-scope op in a project-scope transaction.
  - Task 4.3 later adds the `RejectCode` `moved`, which is temporary.
- **Task 1.5.**
  - Replace `projects.issue_counter` with `counters(project_id TEXT PRIMARY KEY, issue_counter INTEGER NOT NULL) WITHOUT ROWID`.
  - Add `applied_tx.project_id`, and `meta.role` (`workspace`).
  - Export `TABLE_PLACEMENT`, and add rule 1's test.
- **Task 1.6.**
  - Apply checks the transaction's scope (rule 5), and splits project-scope from workspace-scope apply (rule 6).
  - `issue.create` writes `counters`.
  - Add the tests `a transaction whose ops span two projects is invalid`, `issue.create writes no workspace table` and `replaying sync_log rebuilds issues` (rule 9).
  - The rows-written budgets are unchanged.
- **Task 1.7.**
  - Create `cross-project.ts`, and route through `workspaceStub`.
  - Add the ESLint rule (rule 3) and the `hello.object` check.
  - `refreshVisibility` is reached through `onAccessChanged`.
  - Add the test `hello for another object gets resnapshot`, and the split-equivalence test for catch-up.
- **Task 1.8.**
  - The snapshot cursor becomes `{ syncId, entityIndex, afterId }`, and the first page returns `object`.
  - The snapshot includes only projects that this object hosts (in Phase 1, all of them), and sends workspace entities only when `meta.role` is `workspace`.
  - Add the split-equivalence test for the snapshot.
- **Task 1.10.**
  - `lastSyncId` becomes `lastSyncIds: Record<ObjectName, SyncId>`. `applyChanges(object, changes)`. Outbox entries carry `projectId`. `resnapshot` clears by object (rule 10). The persisted `meta` key includes the object name.
  - Add the tests `update with another projectId is ignored`, `insert moves an entity to its new project` and `lastSyncId is stored per object`.
- **Task 1.11.**
  - `SyncClient` takes `object: ObjectName`, and sends only the outbox transactions whose host is that object.
  - A 4403 close leaves the workspace only when it comes from the workspace object; from a project object it drops that object's data.
  - Phase 4 adds a manager that runs one `SyncClient` per host.

**Phase 2**

- **Task 2.1.**
  - `issue_labels` gains `project_id`, and `labels` stays workspace-wide.
  - `activity` stores label IDs.
  - `issue.addLabel` validates the label against the `labels` table, which becomes a mirror after a split.
- **Task 2.2.**
  - `member.*` and `project.*` are workspace scope.
  - `member.remove`, `member.setRole`, `project.setMembers` and a visibility change call `onAccessChanged`. After a split, that call pushes to the hosts before the `ack`.
- **Task 2.3.**
  - Attachments live in the host.
  - The R2 key prefix stays per workspace.
- **Task 2.4.**
  - `notifications` gains `project_id`. A `WITHOUT ROWID` table with `project_id` as a non-key column costs the same rows as in 0003.
  - The host that commits the transaction sends the Queue message.
  - The consumer delivers it to the workspace object through `workspaceStub`.
  - Task 4.2 should also prune read notifications, because they grow forever in the workspace object.
- **Task 2.5.** A bulk change over a selection that spans projects sends one transaction per project, of at most 50 ops each.

**Phase 3**

- **Task 3.6.**
  - Search and facets go through `cross-project.ts`, and the object's `search` RPC takes the project IDs it should cover.
  - Add the split-equivalence test.
- **Task 3.7.** `saved_searches` is workspace scope.
- **Task 3.8.**
  - `issue.*` ops are project scope; `project.archive` and `label.archive` are workspace scope.
  - The trash purge logs its deletes (rule 9), which costs 1 more row per purged issue.
- **Task 3.10.**
  - Write tools submit through the workspace object, which forwards to the host after a split.
  - `update_issue({ project })` becomes `issue.move` through `moveIssue`, alone in its transaction.
  - Rate limits stay in the workspace object.

**Phase 4**

- **Task 4.1.** Fan-out decides what to remove from a client; it never logs synthetic deletes (rule 9).
- **Task 4.2.**
  - The cron calls `forEachHost` for each workspace, so each object prunes its own log.
  - Never prune the workspace `sync_log` below an active split's copy position.
  - Prune read notifications.
- **Task 4.3** is rewritten around this record.
  - **Objects.**
    - `ProjectObject` runs the same `WORKSPACE_MIGRATIONS` with `meta.role = "project"`, so mirror tables need no new code and Task 4.8's `user_version` check covers both roles.
    - `cross-project.ts` already exists (Modify, not Create).
    - A project object that has not been initialized runs no migration and answers 404 until the workspace object calls `init`. Otherwise any member could create empty objects, which cost rows written, by naming arbitrary project IDs.
  - **The copy.**
    - Copy online with log replay and a cutover freeze, not a project frozen for the whole copy.
    - During the freeze, use the temporary `moved` code rather than `conflict`. Task 1.11 rolls back on `conflict`, so users would lose edits.
    - Set a daily rows budget for the copy (`SPLIT_ROWS_PER_DAY`), with progress shown to the owner.
  - **The offer.**
    - Offer to create new projects in their own object once the workspace passes a size threshold.
    - Replace "offered at 80%" with a threshold computed from the copy's rows cost, about 10,000 rows per MB: 80% of 1 GB cannot be relieved in a reasonable time on Free.
    - Add `access_outbox` and `syncAccess`.
    - Add tests: `client says hello from 0 to the new object after cutover and misses nothing`, `snapshot across a cutover restarts`, `a resent outbox transaction after cutover is replayed, not applied twice` and `issue.move across objects shows the issue once`.
- **Task 4.4.** The cursor holds one position per host, not per project. Merged free-text results are ordered approximately (FTS5 rank is per object).
- **Tasks 4.5 and 4.6.** Imports and bulk edits build one transaction per scope and route through `cross-project.ts`.
- **Task 4.10.** When a split workspace is simulated, count 1 + *k* socket opens per connect, and the access pushes.

## Not settled

- **Whether the Free plan's 100,000 daily object requests count incoming WebSocket messages at 20:1**, as billing does, or at 1:1. S1 is chosen under both readings. Task 4.10's day simulation reads the real count.
- **The split's rows cost of about 10,000 rows per MB** is an estimate from assumed row sizes. Task 4.3 should measure it on a seeded project locally before fixing the offer threshold.
- **The revocation window** (one RPC round trip, after the workspace commit) is accepted here. If Review Focus 3 must mean zero window, reverse the order for revocations (see "Permissions after a split").
