# 0001: Sync engine — LiveStore or custom

Status: decided 2026-12-09 (Spike 0.6); confirmed by the user 2026-12-12; plan edits applied 2026-12-12 after user review. Evidence and full command output: `spikes/livestore/` (commit `97a0ccc`) and the task 0.6 report.

## Question

Should Filigree's sync layer use LiveStore (with its Cloudflare sync package), or the custom, Linear-style engine on Durable Objects that the plan assumes by default? The plan's rule: LiveStore is chosen only if all five are yes: (a) partial sync per project, (b) server rejection with client rollback, (c) control of the SQLite schema in the Durable Object, (d) server-assigned values inside a transaction, (e) 10 ms CPU per request on the Free plan.

## Options

- **LiveStore** (`@livestore/livestore` + `@livestore/sync-cf`). The client holds an event log and a SQLite state that materializers rebuild from events. The sync Durable Object stores and orders the event log, and broadcasts it. Server hooks: `validatePayload` (at connect), `onPush` and `onPull` (can throw).
- **Custom engine** (plan Tasks 1.2, 1.5–1.11). One Durable Object per workspace owns the relational state in its SQLite. Clients send transactions. The object checks permissions, applies them, and assigns keys. Then it acks or rejects the transaction, and fans the changes out only to clients who can see the project.
- TinyBase and cf-sync-kit are aimed at simpler apps (spec, "Sync layer"). Neither offers per-project permissions or server-authoritative writes, so neither was evaluated further.

## What was measured / built

The spike used LiveStore **0.5.1** (published 2026-11-23), with `effect` 4.1.4 from `@livestore/peer-deps`. It had a sync Durable Object built with `makeDurableObject` and `makeWorker`, a Vite client using `@livestore/adapter-web` (OPFS, SharedWorker), and one `issues` table with `IssueCreated` and `IssueTitleChanged` events. It ran under `wrangler dev`, and `spikes/livestore/demo.mjs` drove it with two Playwright browser contexts.

- **Slice works.** A create in context A appeared in B about 115 ms later, and an edit took about 110 ms. While A was offline (`setOffline`), B edited one issue and created another. A caught up 123 ms after it came back. In a second test, A's tab was closed, so its socket was really gone, after A had edited offline. When the tab reopened, A pushed its pending edit, rebased as `e6r1`, and pulled B's new event.
- **Side finding.** An event committed less than 6 ms before the tab closed was lost (2 of 2 runs). After 100 ms it survived.
- **(b) experiment.** `onPush` throws for `user=viewer`.
- **(d) experiment.** `onPush` rewrites `IssueCreated.args` to add `key: WEB-n`.
- **Source reading** used the installed 0.5.1 sources, cited below. The paths are under `spikes/livestore/node_modules/@livestore/`, with `common` resolved through `.pnpm/`.

## Numbers

| # | Criterion | Result | Evidence |
|---|---|---|---|
| a | Partial sync per project | **No** (within a store) | Each push batch goes to **every** connected socket with no filter (`sync-cf/src/cf-worker/do/push.ts:139–163`). A pull streams the whole log after the cursor (`do/pull.ts:47`). `onPull` can only throw, not filter (`pull.ts:33–41`). `validatePayload` "runs only at connection time" (`cf-worker/worker.ts:58`), so a member removed while connected keeps receiving changes. The only route without forking is one LiveStore store (and Durable Object) per project, as the docs suggest ("segmenting your database into multiple SQLite databases … `storeId`", docs.livestore.dev/evaluation/when-livestore). That breaks the spec's one-object-per-workspace model. Workspace-wide queries would span N client databases, and moving an issue between projects would not be atomic. |
| b | Server rejects, client rolls back | **No** | Demonstrated. The viewer's event stayed in its local state. The leader showed `pending: 1` at t+2 s, +10 s and +20 s, and still did after a page reload. The member never received the event. The Durable Object logged the rejected push 5 times as the client retried. A later edit queued behind it (`pending: 2`), so every write from that client is blocked. Cause: "Provider errors are retried indefinitely" (`common/src/leader-thread/LeaderSyncProcessor.ts:642`, backoff up to 30 s at `:1372`). The push-error types are about sequencing only (`RejectedPushError.ts`), and the docs' Auth section reads "TODO" (docs.livestore.dev/reference/syncing). A real reject-and-rollback path needs changes to the client sync processor and the backend protocol, which means forking LiveStore. |
| c | We control the SQLite schema in the Durable Object | **No** | The sync Durable Object's SQLite holds only LiveStore's `eventlog_7_<storeId>` and `context_7` tables (`do/sqlite.ts:13,32`). They are renamed whenever `PERSISTENCE_FORMAT_VERSION` changes (`shared.ts:142`), and nothing prunes them (the only removal is `resetStore`, which calls `ctx.storage.deleteAll()`, at `sync-storage.ts:204`). There is no `issues` table on the server to index or attach FTS5 triggers to. Adding our own tables from `onPush` is unsafe, because `onPush` runs **before** the head check (`push.ts:52` vs `:77`). The spike log shows `onPush` firing for a push that then failed with `ServerAheadError`. No post-commit hook receives the batch: `onPushRes` gets only the ack (`shared.ts:31`), and `onPullRes` fires only when sockets are connected (`push.ts:139–142`). The other route, `@livestore/adapter-cloudflare`, keeps state in WASM SQLite stored as page blobs in a `vfs_pages` table (`adapter-cloudflare/src/make-adapter.ts:72–79,197–200`). It loads the non-FTS5 wa-sqlite build (`sqlite-wasm/src/load-wasm/mod.workerd.ts`, and `wa-sqlite.wasm` contains no `fts5`). |
| d | Server assigns values inside a transaction | **No** | Demonstrated. Events are appended exactly as pushed (`push.ts:84`). When `onPush` mutated the args, the other client received `key: "WEB-1"`, but the author's copy no longer matched its pending event (`isEqualEncoded` deep-compares args, `LiveStoreEvent/client.ts:117`). The author therefore took the rebase path (`sync/syncstate.ts:358–382`) and re-applied its own `IssueCreated`. With a plain insert, that client's sync stopped permanently, even after reload: `pending: 1`, no later events received, and the clients diverged (`key: null` vs `"WEB-1"`). With `onConflict('id','ignore')`, the client re-pushed its original endlessly, and the server stamped **76 duplicate `IssueCreated` events** (`WEB-1`…`WEB-76`) in about 4 s, until the experiment was switched off. The supported alternative is a follow-up event from a server-side client. That event is not part of the transaction: the key arrives later, and creates race until it does. |
| e | 10 ms CPU on staging | **Not measured** | Moot because (b), (c) and (d) are no (and (a) is no as specified). No Worker was deployed. |

## Decision

**Custom engine.** The rule requires (a)–(e) all yes. (b), (c) and (d) are no on their own, and (a) is no without restructuring into one store per project. Phase 1 proceeds as planned. The local store follows: an in-memory MobX object graph persisted to IndexedDB (the plan default). The user confirmed this decision on 2026-12-12.

### Reference design: Replicache

User ruling, 2026-12-12. Replicache (replicache.dev; archived upstream 2026-06-10) is the **reference design** for Filigree's client side (Task 1.10) and for the push/pull shape (Task 1.7):

- a pending-mutation queue, persisted immediately;
- on each server update, rewind to the last server state and replay the pending mutations;
- the server's result always wins, which covers both rejects and server-assigned keys;
- a contentless "poke" that tells the client to pull.

**Ideas only. No Replicache code is copied**, because its licence was not verified. This is the same rule as for Gateweave Track.

Deliberate differences:

- **Pull reads our `sync_log` cursor**, not Replicache's row-version (CVR) diff, which may exceed 10 ms of CPU on large workspaces.
- **The first load is a paged snapshot** (decision 0002), not a single pull.
- **Visibility is per project.**

Task 1.7's fan-out sends the changes themselves rather than a poke (ruling 2026-12-12): a poke would cost every client one more round trip and one more billed request per transaction.

## Consequences for this plan

Applied to the plan 2026-12-12.

- **Tasks 1.2, 1.5, 1.6, 1.7, 1.8, 1.10 and 1.11 keep their design.** This decision changes none of their interfaces (decisions 0002–0004 amend some of them). Task 1.9 (CPU budget) is unaffected. Decisions 0002 and 0003 are still needed, because LiveStore would have fixed neither page sizes nor row budgets.
- **Worth borrowing from LiveStore** (refinements, not scope changes):
  - **1.7:** answer pings with `ctx.setWebSocketAutoResponse`, so keep-alives don't wake a hibernated object (`do/durable-object.ts:162`).
  - **1.7:** split outgoing `changes` by bytes as well as count. LiveStore caps frames at 900,000 bytes because "frames just below 1MB can fail on hibernated DO WebSockets" (`common/constants.ts:8–9`).
  - **1.7:** serialize applying and fanning out a transaction, so a later transaction cannot broadcast before an earlier one (`push.ts` `runSerializedPushAdmission`).
  - **1.10:** the rebase model, which keeps confirmed state plus ordered pending operations and replays pending over upstream. 1.10 already specifies this per touched entity. LiveStore's version validates that it works in practice.
  - **1.10:** write the **outbox** to IndexedDB immediately on `applyLocal`, not on the 200 ms debounce. The spike lost an event committed less than 6 ms before tab close, and a 200 ms debounce has the same window. Entity snapshots can stay debounced.
  - **1.11:** a multi-tab leader (SharedWorker or Web Locks) is a later optimization. It is not needed for Phase 1.
- **Not borrowed:** a client-side event log as the source of truth, and a full-log replay on first load. The spec's paged snapshot plus pruned `sync_log` with `resnapshot` stays, because LiveStore never prunes its log, and the log would eventually press on the 1 GB object limit.
