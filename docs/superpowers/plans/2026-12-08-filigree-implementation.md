# Filigree Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build an open-source, local-first issue tracker that anyone deploys to their own Cloudflare account and runs on the Workers Free plan by default (a Paid plan account runs the same code with more headroom), where every page change appears within one frame.

**Architecture:** React SPA reading and writing a local store (MobX, persisted to IndexedDB); Hono on Workers; one Durable Object per workspace that orders every transaction, stores it in its own SQLite, appends it to a sync log and fans it out over hibernating WebSockets. One small central D1 database holds users, sessions and the workspace directory. Search is one query grammar with two compilers (SQL + FTS5 on the server, a predicate over the local store on the client). Coding agents connect over MCP at `/mcp` with OAuth.

**Tech Stack:** TypeScript, pnpm workspaces, React + Vite, TanStack Router + TanStack Virtual, MobX + `idb`, Tailwind v4 + shadcn/ui (Radix) + `cmdk` + `sonner` + `lucide-react` + `@dnd-kit/core`, Hono, Zod, Drizzle, Better Auth, Cloudflare Workers / Durable Objects (SQLite) / D1 / R2 / Queues / Workflows / KV / Analytics Engine, Peggy, CodeMirror 6 + Lezer, `agents` (`createMcpHandler`), `@cloudflare/workers-oauth-provider`, Vitest 4 + `@cloudflare/vitest-plugin` (formerly `@cloudflare/vitest-pool-workers`), Playwright.

**Spec:** [`docs/superpowers/specs/2026-12-08-filigree-architecture.md`](../specs/2026-12-08-filigree-architecture.md) (local copy of tab 1 of the Claude Docs doc *Issue Tracker Architecture Recommendation (Cloudflare)*, https://claude.ai/artifact/VDvEcqubJJvtwZBjQ3ghVa). The doc's **Build plan** tab is the backbone of this plan: its five phases, gates, budgets and open decisions are carried over verbatim where they set a value.

**UI layout spec:** [`docs/superpowers/specs/2026-12-08-filigree-ui-layout.md`](../specs/2026-12-08-filigree-ui-layout.md) — the starter layout (app shell, list, board, issue page, overlays), modelled on Gateweave Track's layout. Track is AGPL-3.0 and Filigree is MIT: we reproduce the layout, never its code, CSS, copy or images (see that spec's header). Every UI task below cites the section it builds; "§n" means a section of that spec.

---

## How this plan is staged

The build has five phases. **A phase starts only when the previous gate passes.** Phase 0 settles choices that reshape later phases, so:

- **Phases 0 and 1 are fully specified** below and are ready to execute.
- **Phases 2–4 are specified at task level** (files, interfaces, tests). Before each of those phases starts, re-read its tasks against the Phase 0 decision records (`docs/decisions/`) and amend the tasks they invalidate. Each amendment is a commit to this file.
- **Planned path for the sync engine: custom, Linear-style.** The spec's repo layout already has `packages/sync` ("the transaction and sync-log protocol, shared by client and server"), and Phase 4 needs partial sync and a project split, which the spec says the custom engine controls fully. Spike 0.6 still compares LiveStore; **if LiveStore wins, Tasks 1.2, 1.6–1.8, 1.10 and 1.11 are rewritten before Phase 1 starts.**

## Global Constraints

Every task's requirements implicitly include these. Values are copied from the spec.

- **Cloudflare only (hard rule).** Workers, Durable Objects, D1, R2, Queues, Workflows, KV, Workers Analytics Engine, Email Service. No outside databases, search servers or SaaS APIs. Only exceptions: Google and GitHub sign-in (OAuth). Open-source libraries running inside the app are fine.
- **Free plan by default, Paid plan optional.** Everything must work on the Workers Free plan; nothing may require the Paid plan. A deployment on a Paid account runs the same code and gets more headroom. The few values that depend on the plan (so far: the per-object storage limit that triggers a project split) come from one `PLAN` variable (`"free"`, the default, or `"paid"`) through `planLimits()` in `apps/worker/src/config/plan.ts` (Task 4.3). The design rules below (10 ms CPU per request, paging, hibernation) apply on both plans. **Testing uses Free plan accounts only** (local, CI, staging, gates, the fresh-account deploy); Paid plan values are covered by unit tests, not by a Paid account.
- **R2 is optional (decided in Phase 0).** Enabling R2 needs a payment method on file even inside its free tier, and R2 has no hard spending cap, so a Free plan deployment must not depend on it. Every feature works without the `FILES` binding; attachments and uploaded avatars switch off when it is missing, and imports/exports use a path that needs no R2. The default `wrangler.jsonc` therefore declares no `r2_buckets`; enabling R2 is an opt-in step in the setup guide (Task 4.7). **Analytics Engine** is required but must be switched on once in the dashboard (free, no card); the setup guide covers it.
- **CPU time per request: 10 ms.** Applies to every Worker request, every Durable Object event, every Workflow step.
- **Click to new page: 16 ms (one frame).** No network request between a click and the new page.
- **Durable Object storage:** 1 GB per object, 5 GB per account. **D1:** 500 MB per database, 10 databases. **SQLite rows written:** 100,000 a day (Durable Objects and D1, each). **KV writes:** 1,000 a day. **Requests:** 100,000 a day (Workers, and Durable Objects separately). **DO active time:** 13,000 GB-s a day. **R2:** 10 GB. **Queues:** 10,000 operations a day, messages kept 24 hours. **Cron Triggers:** 5 per account (use one). **Analytics Engine:** 100,000 data points a day.
- **TypeScript end to end.** One pnpm monorepo: `apps/web`, `apps/worker`, `packages/domain`, `packages/sync`, `packages/query`.
- **`packages/domain` has no Cloudflare imports.** The Durable Object stays a thin shell over it.
- **No passwords or password hashes stored.** Sign-in is Google and/or GitHub only. Two sign-ins link to one account only when both providers report the same verified email.
- **User text never goes into an SQL string.** Parameters only.
- **Server-side lists are paged; search pages are `LIMIT 50`.**
- **Issue keys** are `<PROJECTKEY>-<n>` (e.g. `WEB-123`), a per-project counter assigned by the Durable Object.
- **Query language:** a leading `-` always means negation, so a date value never starts with one.
- **MCP OAuth tokens:** access 1 hour, refresh 30 days, stored only as hashes in KV; PKCE required; scopes `read`, `write`, `delete`, checked by our handler on every tool.
- **Deletes are soft.** No bulk-delete tool.
- **Git:** default branch is `main`.
- **Out of scope for the first release (spec assumption):** offline editing. Instant UI is the requirement.

## Review Focus

Five inputs or conditions the spec implies but its tests don't exercise, most likely to bite first. Each has a test in the task that owns the code.

1. **A client reconnecting with a `lastSyncId` below the pruned floor** must get `resnapshot`, never a silent partial catch-up. → Task 1.7 test `resnapshot when lastSyncId is below the pruned floor`; Task 4.2 moves the floor.
2. **Two clients editing different fields of the same issue at once** must both survive (last write wins *per field*, not per row). → Task 1.6 test `concurrent updates to different fields both survive`; Task 1.10 test `server change to another field keeps the pending local edit`.
3. **A member removed (or downgraded) while their WebSocket is open** must stop receiving that project's changes immediately, and their queued transactions must be rejected. → Task 1.7 test `removing a member stops fan-out to their open socket`.
4. **Search input with quotes, unbalanced parentheses or FTS5 syntax characters** (`"`, `*`, `NEAR`, `^`, `:`) must give a parse error with an offset or be matched literally, never an SQL/FTS5 error. → Task 3.1 test `reports unbalanced parenthesis with offset`; Task 3.4 test `FTS5 operators in free text are matched literally`.
5. **An optimistically created issue** must show a provisional key until the server assigns one, and two clients creating issues in the same project at the same moment never get the same key. → Task 1.6 test `parallel creates get distinct keys`; Task 1.10 test `optimistic create shows provisional key until ack`.

---

## File Structure

```
filigree/
  package.json                 root scripts: typecheck, lint, test, e2e, seed
  pnpm-workspace.yaml
  tsconfig.base.json
  eslint.config.js
  vitest.config.ts             `test.projects`: domain, sync, query, seed, worker (workers pool), web (jsdom)
  .github/workflows/ci.yml
  docs/decisions/              one decision record per spike / open decision (NNNN-title.md)
  tools/seed/                  deterministic large-workspace generator + loader
  spikes/                      throwaway spike code (never imported by apps/ or packages/)
  apps/
    worker/
      wrangler.jsonc           Worker, WorkspaceObject class, D1, R2, Queue, KV, AE, static assets
      src/index.ts             entry: fetch / queue / scheduled; OAuthProvider wrapper from Phase 3
      src/app.ts               Hono app (routes mounted here)
      src/auth/                Better Auth config, session middleware
      src/db/                  Drizzle schema + migrations for central D1
      src/routes/              HTTP routes (workspaces, snapshot, sync upgrade, attachments, search, client-errors)
      src/workspace/           WorkspaceObject (thin shell), SQLite schema + migrations, apply, hub, snapshot
      src/mcp/                 MCP server + tools (Phase 3)
      src/oauth/               consent page + grant listing (Phase 3)
      src/jobs/                queue consumer, cron housekeeping, Workflows (Phases 2, 4)
      src/tail/                Tail Worker (separate wrangler env)
      test/                    Vitest workers-pool tests
    web/
      src/main.tsx, src/router.tsx
      src/store/               WorkspaceStore (MobX), persistence (idb)
      src/sync/                SyncClient (WebSocket, outbox, snapshot loader)
      src/routes/              sign-in, issue list, board, detail, settings, trash
      src/components/ui/       shadcn/ui primitives (button, dialog, dropdown-menu, popover, command, …)
      src/components/shell/    app shell, sidebar, page header, sync status
      src/components/issues/   issue row, board card, pickers, display menu, bulk bar, issue page parts
      src/components/          command palette, search bar
      e2e/                     Playwright specs
  packages/
    domain/src/                entities, roles/permissions, issue keys, validation (no Cloudflare imports)
    sync/src/                  Transaction, Op, Change, ClientMessage, ServerMessage (Zod), constants
    query/src/                 grammar.peggy, ast.ts, resolve.ts, compile-client.ts, compile-sql.ts, tokenize.ts, lezer/
```

Package names: `@filigree/web`, `@filigree/worker`, `@filigree/domain`, `@filigree/sync`, `@filigree/query`, `@filigree/seed`.

## Conventions used by every task

- **Commands.** `pnpm test --project <name>` runs one Vitest project (`domain`, `sync`, `query`, `worker`, `web`); add `-t "<test name>"` for one test. `pnpm e2e` runs Playwright against `wrangler dev`. `pnpm typecheck` and `pnpm lint` run across the workspace.
- **Worker tests** run in `@cloudflare/vitest-plugin` (the renamed `@cloudflare/vitest-pool-workers`) with real bindings from `wrangler.jsonc`; D1 migrations are applied in `test/setup.ts` with `applyD1Migrations`. Durable Object internals are reached with `runInDurableObject`.
- **Test helpers** (created in the task that first needs them, then reused): `apps/worker/test/helpers.ts` exports `signIn(userId): Promise<{cookie: string}>` (inserts a user + session row directly), `createWorkspace(owner): Promise<{workspaceId, projectId, projectKey}>`, `openSocket(workspaceId, cookie): Promise<TestSocket>` with `send(msg: ClientMessage)` and `next(predicate?): Promise<ServerMessage>`.
- **Commits** follow Conventional Commits and end with the attribution line required by the repo's agent settings.
- **Decision records** (`docs/decisions/NNNN-<slug>.md`) have: *Question*, *Options*, *What was measured / built*, *Numbers*, *Decision*, *Consequences for this plan* (which tasks change).

---

# Phase 0 · Setup and spikes

Set up the repo and settle the choices that are expensive to change later. Each spike is timeboxed (2 days unless stated) and ends in a written decision.

**Gate 0:** every spike has a decision record in `docs/decisions/`, and CI deploys an empty Worker to the staging account.

### Task 0.1: Monorepo skeleton

**Files:**
- Create: `package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json`, `eslint.config.js`, `vitest.config.ts` (root, `test.projects`; Vitest 4 removed `vitest.workspace.ts`), `.gitignore`, `.gitattributes` (`* text=auto eol=lf`), `.nvmrc` (`26`, the active LTS line). Node 26 no longer bundles corepack: `npm i -g corepack && corepack enable pnpm`.
- Create: `packages/{domain,sync,query}/{package.json,tsconfig.json,src/index.ts}`
- Test: `packages/domain/src/index.test.ts`

**Interfaces:**
- Produces: workspace packages `@filigree/domain`, `@filigree/sync`, `@filigree/query` importable by apps; root scripts `typecheck`, `lint`, `test`.

- [ ] **Step 1:** `git init -b main` in the repo root.
- [ ] **Step 2: Write the failing test** `packages/domain/src/index.test.ts`: `expect(DOMAIN_VERSION).toBe(1)`.
- [ ] **Step 3:** Run `pnpm test --project domain` → FAIL (`DOMAIN_VERSION` not exported).
- [ ] **Step 4:** Create the workspace files; export `const DOMAIN_VERSION = 1` from `packages/domain/src/index.ts`. `tsconfig.base.json`: `strict`, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `moduleResolution: "bundler"`, `target: "ES2022"`. ESLint rule `no-restricted-imports` in `packages/domain` bans `cloudflare:*` and `@cloudflare/*`.
- [ ] **Step 5:** Run `pnpm test --project domain && pnpm typecheck && pnpm lint` → all pass.
- [ ] **Step 6:** Commit `chore: monorepo skeleton with domain, sync, query packages`.

### Task 0.2: Worker with all bindings

**Files:**
- Create: `apps/worker/{package.json,tsconfig.json,wrangler.jsonc,src/index.ts,src/app.ts,src/workspace/object.ts}`, `apps/worker/test/{setup.ts,health.test.ts}`, `apps/worker/vitest.config.ts`

**Interfaces:**
- Produces: `Env` type in `apps/worker/src/env.ts` with bindings `WORKSPACE: DurableObjectNamespace<WorkspaceObject>`, `DB: D1Database`, `FILES: R2Bucket`, `NOTIFY: Queue`, `CONFIG: KVNamespace`, `OAUTH_KV: KVNamespace`, `METRICS: AnalyticsEngineDataset`, `ASSETS: Fetcher`. `app: Hono<{ Bindings: Env }>` in `src/app.ts`. Class `WorkspaceObject extends DurableObject<Env>` (empty for now).

- [ ] **Step 1: Write the failing test** `health.test.ts`: `const res = await SELF.fetch("https://x/api/health"); expect(res.status).toBe(200); expect(await res.json()).toEqual({ ok: true })`.
- [ ] **Step 2:** Run `pnpm test --project worker` → FAIL (no route).
- [ ] **Step 3:** Write `wrangler.jsonc`: `compatibility_date` = the scaffold date, `compatibility_flags: ["nodejs_compat"]`, `durable_objects.bindings: [{ name: "WORKSPACE", class_name: "WorkspaceObject" }]`, `migrations: [{ tag: "v1", new_sqlite_classes: ["WorkspaceObject"] }]`, D1 `DB`, R2 `FILES`, Queue producer+consumer `NOTIFY`, KV `CONFIG` and `OAUTH_KV`, `analytics_engine_datasets: [{ binding: "METRICS" }]`, `assets: { directory: "../web/dist", binding: "ASSETS", not_found_handling: "single-page-application" }`, `observability: { enabled: true }`. Add `GET /api/health` to the Hono app.
- [ ] **Step 4:** Run `pnpm test --project worker` → PASS.
- [ ] **Step 5:** Commit `feat(worker): worker skeleton declaring DO, D1, R2, Queue, KV, AE bindings`.

### Task 0.3: Web app served as Workers static assets

**Files:**
- Create: `apps/web/{package.json,vite.config.ts,index.html,src/main.tsx,src/router.tsx}`, `apps/web/playwright.config.ts`, `apps/web/e2e/smoke.spec.ts`

**Interfaces:**
- Produces: `pnpm --filter @filigree/web build` → `apps/web/dist`; `pnpm e2e` starts `wrangler dev` (port 8787) with the built assets.

- [ ] **Step 1: Write the failing test** `smoke.spec.ts`: `await page.goto("/"); await expect(page).toHaveTitle("Filigree"); const r = await page.request.get("/api/health"); expect(r.ok()).toBe(true)`.
- [ ] **Step 2:** Run `pnpm e2e` → FAIL.
- [ ] **Step 3:** Vite + React + TanStack Router app with one route rendering "Filigree"; Tailwind configured. Playwright `webServer`: `pnpm --filter @filigree/web build && pnpm --filter @filigree/worker exec wrangler dev --port 8787`.
- [ ] **Step 4:** Run `pnpm e2e` → PASS.
- [ ] **Step 5:** Commit `feat(web): React app served from Workers static assets`.

### Task 0.4: CI with staging deploy

**Files:**
- Create: `.github/workflows/ci.yml`, `apps/worker/wrangler.jsonc` (`env.staging` block)

- [ ] **Step 1:** Job `check` on every push: `pnpm install --frozen-lockfile`, `pnpm typecheck`, `pnpm lint`, `pnpm test`, `pnpm e2e` (Playwright browsers cached).
- [ ] **Step 2:** Job `deploy-staging` (needs `check`, on `main` only): `wrangler d1 migrations apply DB --env staging --remote`, then `wrangler deploy --env staging`, using repo secrets `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID` of the **Free plan** staging account.
- [ ] **Step 3:** Post-deploy step: `curl -fsS https://<staging host>/api/health` must return `{"ok":true}`.
- [ ] **Step 4:** Push to `main`; verify both jobs green in the Actions tab. (This is half of Gate 0.)
- [ ] **Step 5:** Commit `ci: typecheck, lint, tests, e2e, staging deploy`.

### Task 0.5: Seed workspace generator

**Files:**
- Create: `tools/seed/{package.json,src/generate.ts,src/generate.test.ts,src/cli.ts}`

**Interfaces:**
- Produces: `generateWorkspace(opts: SeedOptions): SeedData` where `SeedOptions = { seed: number; projects: number; issuesPerProject: number; commentsPerIssue: [min: number, max: number]; activityPerIssue: [min: number, max: number]; members: number }` and `SeedData = { members, projects, workflowStates, issues, comments, activity }` (plain row objects using the column names of Task 1.5/2.1). Default preset `large`: 8 projects × 5,000 issues, comments 0–12, activity 2–20, 40 members. CLI: `pnpm seed --preset large --out seed.json`.

- [ ] **Step 1: Write the failing tests:** `same seed gives identical output` (`expect(generateWorkspace(o)).toEqual(generateWorkspace(o))`); `counts match options` (`issues.length === projects * issuesPerProject`); `issue keys are sequential per project` (`WEB-1..WEB-5000`).
- [ ] **Step 2:** Run `pnpm test -t "seed"` → FAIL.
- [ ] **Step 3:** Implement with a seeded PRNG (mulberry32) — no `Math.random`. Titles/descriptions from a fixed word list so FTS5 has realistic text.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(seed): deterministic large-workspace generator`.

The loader that writes seed data into a Durable Object arrives with Task 1.8 (`POST /api/dev/seed`, staging/dev only). Spikes 0.7 and 0.8 use a throwaway loader in `spikes/`.

### Task 0.6: Spike — sync engine: LiveStore or custom

**Files:** `spikes/livestore/` (throwaway), `docs/decisions/0001-sync-engine.md`

- [ ] **Step 1:** Build the thin slice on LiveStore's Cloudflare sync package: create and edit an issue; see it in a second browser; reconnect after going offline.
- [ ] **Step 2:** Judge against these criteria and record a yes/no with evidence for each: (a) can sync be **partial per project** (a user only receives projects they can see)? (b) can the server **reject** a transaction on a permission check and the client roll back? (c) do we control the **SQLite schema** in the Durable Object (indexes, FTS5 triggers)? (d) can the server **assign** values (issue keys) inside a transaction? (e) does it fit **10 ms CPU** per request on the staging account?
- [ ] **Step 3:** Write `0001-sync-engine.md`. **Rule:** LiveStore is chosen only if (a)–(e) are all yes; otherwise the custom engine (this plan's default).
- [ ] **Step 4:** Commit `docs: decision 0001 sync engine`.

### Task 0.7: Spike — snapshot paging under 10 ms CPU

**Files:** `spikes/snapshot/`, `docs/decisions/0002-snapshot-paging.md`

- [ ] **Step 1:** Load the `large` seed into a Durable Object on staging. Page issues out with `SELECT … WHERE id > ? ORDER BY id LIMIT ?` at page sizes 250, 500, 1,000, 2,000, serialised as JSON.
- [ ] **Step 2:** Measure CPU time per page from the Tail Worker (`TraceItem.cpuTime`), 50 requests per size; record p50/p99.
- [ ] **Step 3:** Decision = the largest page size whose **p99 ≤ 7 ms** (30 % headroom under 10 ms). Record it as `SNAPSHOT_PAGE_SIZE`; also record catch-up batch size `CATCHUP_BATCH` measured the same way over `sync_log` rows, and `CATCHUP_MAX` (the gap above which a resnapshot is cheaper than a catch-up).
- [ ] **Step 4:** Commit `docs: decision 0002 snapshot paging`.

### Task 0.8: Spike — write cost per edit

**Files:** `spikes/write-cost/`, `docs/decisions/0003-write-cost.md`

- [ ] **Step 1:** Create the Phase 1+2 schema (issues with all indexes from the spec, `issues_fts` with triggers, `sync_log`, `applied_tx`, `activity`) in a Durable Object.
- [ ] **Step 2:** For each transaction type — `issue.create`, `issue.update` (title), `issue.update` (state), `comment.create`, `label.add` — sum `cursor.rowsWritten` across every statement of one transaction.
- [ ] **Step 3:** Record a table `rows written per transaction type` and the resulting **edits per day** under 100,000 rows written. This table becomes `ROWS_WRITTEN_BUDGET` in `packages/sync/src/budgets.ts` (Task 1.6 asserts against it).
- [ ] **Step 4:** If an issue edit costs more than 10 rows, list which index to drop or merge and why.
- [ ] **Step 5:** Commit `docs: decision 0003 write cost per edit`.

### Task 0.9: Spike — project split boundary

**Files:** `docs/decisions/0004-project-split.md`

- [ ] **Step 1:** Assign every table (Phase 1–4: `projects`, `project_members`, `issues`, `issue_labels`, `labels`, `members`, `workflow_states`, `comments`, `activity`, `attachments`, `notifications`, `saved_searches`, `sync_log`, `applied_tx`, `counters`) to either the **workspace object** (membership, permissions, workspace-wide config) or a **project object**.
- [ ] **Step 2:** Define how a client subscribes after a split (one socket per object, or the workspace object relays) and how sync IDs are ordered across objects (per-object sync IDs; client keeps a `lastSyncId` per object).
- [ ] **Step 3:** Record the rule Phase 1 code must follow so the split is a migration, not a rewrite: **every per-project row carries `project_id`; no SQL query joins two projects except through a function in `apps/worker/src/workspace/cross-project.ts`; sync state is keyed by object name.**
- [ ] **Step 4:** Commit `docs: decision 0004 project split boundary`.

### Task 0.10: Spike — Better Auth on Workers

**Files:** `spikes/auth/`, `docs/decisions/0005-auth.md`

- [ ] **Step 1:** On staging, sign in with Google and with GitHub through Better Auth (Drizzle adapter on D1, `emailAndPassword` disabled).
- [ ] **Step 2:** Measure CPU per request for: callback, `get-session`, sign-out. Pass = every p99 < 10 ms.
- [ ] **Step 3:** Verify account linking: same verified email on both providers links to one user; an unverified GitHub primary email does **not** link.
- [ ] **Step 4:** Record. If CPU fails, the record lists the heavy step and a Cloudflare-only fallback (e.g. a smaller OAuth library with our own D1 session table) for the user to approve before Phase 1.
- [ ] **Step 5:** Commit `docs: decision 0005 auth on workers`. **Gate 0 check.**

---

# Phase 1 · Foundation

Build the sync engine end to end with the smallest possible tracker on top: issues you can create and edit, live in every open browser.

**Gate 1:** two browsers see each other's edits instantly and recover after a reconnect.

### Task 1.1: Domain model and permissions

**Files:**
- Create: `packages/domain/src/{entities.ts,roles.ts,keys.ts,validate.ts}`
- Test: `packages/domain/src/{roles.test.ts,keys.test.ts,validate.test.ts}`

**Interfaces:**
- Produces:
  - `type Role = "owner" | "admin" | "member" | "viewer"`
  - `type Action = "issue.write" | "issue.delete" | "project.manage" | "member.manage" | "workspace.manage"`
  - `can(role: Role, action: Action): boolean` — viewer: none; member: `issue.write`, `issue.delete`; admin: + `project.manage`, `member.manage`; owner: all.
  - `canSeeProject(m: { userId: string; role: Role }, p: { visibility: "workspace" | "private" }, projectMemberIds: ReadonlySet<string>): boolean` — owner/admin see all; others see `workspace` projects and private projects they belong to.
  - `isValidProjectKey(key: string): boolean` — `/^[A-Z][A-Z0-9]{1,9}$/`
  - `formatIssueKey(projectKey: string, n: number): string` → `"WEB-123"`
  - Entity types `Project`, `Issue`, `WorkflowState`, `Member` (fields = columns in Task 1.5) and `IssuePatch = Partial<Pick<Issue, "title" | "description" | "stateId" | "assigneeId">>` (extended in 2.1).
  - Zod schemas `issueTitle` (1–255 chars after trim), `issueDescription` (≤ 100,000 chars).
  - `WorkflowStateCategory = "backlog" | "unstarted" | "started" | "completed" | "canceled"`; `DEFAULT_WORKFLOW_STATES`: Backlog/backlog, Todo/unstarted, In Progress/started, Done/completed, Canceled/canceled.

- [ ] **Step 1: Write the failing tests:** role matrix as `it.each` over all 20 (role, action) pairs; `canSeeProject` for each role × visibility × membership; `formatIssueKey("WEB", 123) === "WEB-123"`; `isValidProjectKey` accepts `WEB`, `A1`, rejects `web`, `W`, `1AB`, `ABCDEFGHIJK`; `issueTitle.parse("  ")` throws.
- [ ] **Step 2:** Run `pnpm test --project domain` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(domain): entities, roles, issue keys, validation`.

### Task 1.2: Sync protocol types

**Files:**
- Create: `packages/sync/src/{protocol.ts,budgets.ts,constants.ts}`
- Test: `packages/sync/src/protocol.test.ts`

**Interfaces:**
- Produces:
  ```ts
  type TxId = string;          // UUIDv7, made by the client
  type SyncId = number;        // strictly increasing per sync object
  type Actor = { userId: string; via: string | null }; // via = agent client name (Phase 3)
  type Op =
    | { kind: "issue.create"; issueId: string; projectId: string; title: string; description?: string; stateId?: string; assigneeId?: string | null }
    | { kind: "issue.update"; issueId: string; patch: IssuePatch };
  type Transaction = { id: TxId; ops: Op[] };            // 1–50 ops
  type EntityName = "project" | "issue" | "member" | "workflow_state" | "project_member";
  type Change = { syncId: SyncId; txId: TxId; actor: Actor; entity: EntityName; entityId: string;
                  projectId: string | null; action: "insert" | "update" | "delete";
                  data: Record<string, unknown> };      // insert: full row; update: changed fields only
  type ClientMessage =
    | { t: "hello"; lastSyncId: SyncId }
    | { t: "pull"; after: SyncId }
    | { t: "tx"; tx: Transaction };
  type RejectCode = "forbidden" | "invalid" | "not_found" | "conflict" | "rate_limited";
  type ServerMessage =
    | { t: "changes"; changes: Change[]; more: boolean }
    | { t: "ack"; txId: TxId; syncId: SyncId; created?: { issueId: string; key: string }[] }
    | { t: "reject"; txId: TxId; code: RejectCode; message: string }
    | { t: "resnapshot" }
    | { t: "caught-up"; syncId: SyncId };
  parseClientMessage(raw: string): ClientMessage   // throws ZodError on bad input
  parseServerMessage(raw: string): ServerMessage
  ```
  `constants.ts` exports `SNAPSHOT_PAGE_SIZE`, `CATCHUP_BATCH`, `CATCHUP_MAX` (values from decision 0002). `budgets.ts` exports `ROWS_WRITTEN_BUDGET: Record<Op["kind"], number>` (values from decision 0003).
- Later tasks extend `Op` and `EntityName`; each extension adds its schema here with a round-trip test.

- [ ] **Step 1: Write the failing tests:** round-trip every `ClientMessage`/`ServerMessage` variant through `JSON.stringify` → `parse*`; `parseClientMessage` rejects a `tx` with 0 ops, with 51 ops, with an `issue.update` whose `patch` is empty, and unknown `t`.
- [ ] **Step 2:** Run `pnpm test --project sync` → FAIL.
- [ ] **Step 3:** Implement with Zod discriminated unions; reuse `issueTitle`/`issueDescription` from `@filigree/domain`.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(sync): transaction, change and message protocol`.

### Task 1.3: Central D1 schema

**Files:**
- Create: `apps/worker/src/db/schema.ts`, `apps/worker/drizzle.config.ts`, `apps/worker/migrations/0000_init.sql` (generated)
- Test: `apps/worker/test/d1-schema.test.ts`

**Interfaces:**
- Produces: Drizzle tables — Better Auth's `user`, `session`, `account`, `verification` (generated with the Better Auth CLI), plus `workspaces(id TEXT PK, name TEXT, slug TEXT UNIQUE, created_by TEXT, created_at INTEGER)` and `workspace_memberships(workspace_id, user_id, PRIMARY KEY(workspace_id, user_id))` — a directory only; roles live in the workspace object. `db(env): DrizzleD1Database<typeof schema>`.

- [ ] **Step 1: Write the failing test:** after migrations, insert a workspace and a membership via Drizzle; a duplicate `slug` insert throws.
- [ ] **Step 2:** Run `pnpm test --project worker -t "d1 schema"` → FAIL.
- [ ] **Step 3:** Write schema; `drizzle-kit generate` into `migrations/`; CI already applies migrations at deploy (Task 0.4).
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(worker): central D1 schema for accounts and workspace directory`.

### Task 1.4: Sign-in and session middleware

**Files:**
- Create: `apps/worker/src/auth/{auth.ts,session.ts}`, `apps/worker/src/routes/me.ts`
- Test: `apps/worker/test/auth.test.ts`

**Interfaces:**
- Consumes: `db(env)` (1.3).
- Produces:
  - `createAuth(env: Env): ReturnType<typeof betterAuth>` — `socialProviders.google` (scopes `openid email profile`) and `.github` (scope `user:email`), each enabled only when its client ID secret is set (`GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET`, `GITHUB_CLIENT_ID`/`GITHUB_CLIENT_SECRET`); `emailAndPassword: { enabled: false }`; `account.accountLinking: { enabled: true, trustedProviders: [] }` (links only on verified email).
  - Hono middleware `requireSession: MiddlewareHandler<{ Bindings: Env; Variables: { user: SessionUser; sessionExpiresAt: number } }>` → 401 JSON `{ error: "unauthenticated" }` without a valid session.
  - `GET /api/auth/*` → Better Auth handler. `GET /api/auth/providers` → `{ providers: ("google" | "github")[] }` (the sign-in page shows whichever are set up).
  - `GET /api/me` → `{ user: { id, name, email, image }, workspaces: { id, name, slug }[] }`.
  - Test helper `signIn(userId)` in `test/helpers.ts`.

- [ ] **Step 1: Write the failing tests:** `GET /api/me` without cookie → 401; with `signIn()` cookie → 200 and `workspaces: []`; expired session row → 401; `createAuth(env).options.emailAndPassword.enabled === false`; `trustedProviders` is empty; `/api/auth/providers` lists only providers whose secrets exist in the test env.
- [ ] **Step 2:** Run `pnpm test --project worker -t "auth"` → FAIL.
- [ ] **Step 3:** Implement. Construct the auth instance per request (bindings are per request).
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(worker): Google and GitHub sign-in via Better Auth`.

### Task 1.5: Workspace object schema and self-migration

**Files:**
- Create: `apps/worker/src/workspace/{schema.ts,migrate.ts}`; Modify: `apps/worker/src/workspace/object.ts`
- Test: `apps/worker/test/workspace-migrate.test.ts`

**Interfaces:**
- Produces:
  - `type Migration = { version: number; up: (sql: SqlStorage) => void }`
  - `migrate(sql: SqlStorage, migrations: readonly Migration[]): { from: number; to: number }` — reads `PRAGMA user_version`, runs each newer migration inside `ctx.storage.transactionSync`, sets `user_version`. Called from the `WorkspaceObject` constructor inside `ctx.blockConcurrencyWhile`.
  - `WORKSPACE_MIGRATIONS` v1 tables:
    - `projects(id TEXT PK, key TEXT UNIQUE, name TEXT, visibility TEXT, issue_counter INTEGER NOT NULL DEFAULT 0, created_at INTEGER, archived_at INTEGER)`
    - `project_members(project_id, user_id, PK(project_id,user_id))`
    - `members(user_id TEXT PK, role TEXT, name TEXT, image TEXT, joined_at INTEGER)`
    - `workflow_states(id TEXT PK, project_id TEXT, name TEXT, category TEXT, position REAL)`
    - `issues(id TEXT PK, project_id TEXT, number INTEGER, title TEXT, description TEXT, state_id TEXT, assignee_id TEXT, creator_id TEXT, created_at INTEGER, updated_at INTEGER, UNIQUE(project_id, number))`
    - indexes `issues(project_id, state_id, assignee_id)`, `issues(assignee_id, state_id)`, `issues(updated_at)`
    - `sync_log(sync_id INTEGER PK AUTOINCREMENT, tx_id TEXT, actor TEXT, entity TEXT, entity_id TEXT, project_id TEXT, action TEXT, data TEXT, created_at INTEGER)`
    - `applied_tx(tx_id TEXT PK, sync_id INTEGER, result TEXT, created_at INTEGER)`
    - `meta(key TEXT PK, value TEXT)` holding `workspace_id`, `pruned_floor` (default `0`).

- [ ] **Step 1: Write the failing tests** (via `runInDurableObject`): fresh object → `user_version === WORKSPACE_MIGRATIONS.at(-1).version` and all tables exist; an object at v1 with 3 issues, then `migrate` with an extra test-only v2 (`ALTER TABLE issues ADD COLUMN x`) → `{from:1,to:2}`, 3 issues kept; a migration that throws leaves `user_version` unchanged.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(worker): workspace SQLite schema with self-migration`.

### Task 1.6: Applying transactions

**Files:**
- Create: `apps/worker/src/workspace/apply.ts`; Modify: `object.ts`
- Test: `apps/worker/test/apply.test.ts`

**Interfaces:**
- Consumes: `can`, `canSeeProject`, `formatIssueKey` (1.1); `Transaction`, `Change`, `ROWS_WRITTEN_BUDGET` (1.2); schema (1.5).
- Produces:
  - `applyTransaction(sql: SqlStorage, actor: Actor, tx: Transaction, now: number): ApplyResult` where `ApplyResult = { ok: true; syncId: SyncId; changes: Change[]; created: { issueId: string; key: string }[]; rowsWritten: number; replay: boolean } | { ok: false; code: RejectCode; message: string }`.
  - Order inside one `transactionSync`: (1) if `applied_tx` has `tx.id` → return stored result with `replay: true` and **no** new changes; (2) load actor's member row → `forbidden` if missing; (3) per op, check `can(role, "issue.write")` and `canSeeProject` → `forbidden`; (4) `issue.create`: increment `projects.issue_counter`, insert issue with `number`, default state = first `unstarted` state; (5) `issue.update`: write only fields present in `patch`, set `updated_at`; (6) append one `sync_log` row per changed entity; (7) insert `applied_tx`. Any reject rolls the whole transaction back.
  - `WorkspaceObject.submit(actor: Actor, tx: Transaction): Promise<ApplyResult>` (RPC; also used by MCP in Phase 3).
  - `WorkspaceObject.init(opts: { workspaceId: string; owner: { userId, name, image }; firstProject: { key: string; name: string } }): Promise<void>` — idempotent; inserts owner member, first project, `DEFAULT_WORKFLOW_STATES`.

- [ ] **Step 1: Write the failing tests:**
  - `creates issues with sequential keys` — two creates → `WEB-1`, `WEB-2`.
  - `parallel creates get distinct keys` — `Promise.all` of 20 `submit` calls → 20 distinct keys `WEB-1..WEB-20`.
  - `resent transaction is applied once` — same `tx.id` twice → second result `replay: true`, same `syncId`, `sync_log` count unchanged.
  - `viewer is rejected` — `{ ok:false, code:"forbidden" }` and no rows changed.
  - `concurrent updates to different fields both survive` — update title from A, then state from B → issue has A's title and B's state; each `sync_log.data` holds only its own field.
  - `invalid op rolls back the whole transaction` — tx `[create ok, update unknown issue]` → `not_found`, no issue created.
  - `rows written stay in budget` — for each op kind, `result.rowsWritten <= ROWS_WRITTEN_BUDGET[kind]`.
- [ ] **Step 2:** Run `pnpm test --project worker -t "apply"` → FAIL.
- [ ] **Step 3:** Implement; sum `cursor.rowsWritten` of every statement into `rowsWritten`.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(worker): idempotent, permission-checked transaction apply with sync log`.

### Task 1.7: WebSocket hub — connect, fan-out, catch-up

**Files:**
- Create: `apps/worker/src/workspace/hub.ts`, `apps/worker/src/routes/sync.ts`; Modify: `object.ts`
- Test: `apps/worker/test/hub.test.ts`, helper `openSocket` in `test/helpers.ts`

**Interfaces:**
- Consumes: `requireSession` (1.4), `applyTransaction` (1.6), protocol (1.2).
- Produces:
  - Route `GET /api/w/:workspaceId/sync` (WebSocket upgrade): `requireSession`, check `workspace_memberships` → 403; forward to `env.WORKSPACE.getByName(workspaceId)` with header `x-filigree-actor: {"userId","sessionExpiresAt"}`. The Durable Object is not publicly addressable, so the header is trusted only there.
  - In the object: `ctx.acceptWebSocket(server, [userId])`; `ws.serializeAttachment({ userId, sessionExpiresAt, visibleProjectIds: string[], role })`.
  - `webSocketMessage`: if `Date.now() >= sessionExpiresAt` → `ws.close(4401, "session expired")`. `hello` → if `lastSyncId < pruned_floor` or `current - lastSyncId > CATCHUP_MAX` → `resnapshot`; else send up to `CATCHUP_BATCH` visible changes with `more`; when none left, `caught-up`. `pull` → next batch. `tx` → `applyTransaction`; on ok, broadcast `changes` to every socket whose attachment can see each change's `projectId` (`null` = workspace-wide, everyone), **then** send `ack` to the sender; on reject send `reject` to the sender only.
  - An alarm set to the earliest `sessionExpiresAt` closes expired sockets with 4401.
  - `refreshVisibility(userId)`: recomputes and re-serializes attachments for that user's sockets; called after any change to `members` or `project_members`; a removed member's sockets are closed with `4403`.

- [ ] **Step 1: Write the failing tests:**
  - `edit from A reaches B` — two sockets; A sends `tx` → B receives `changes` containing the issue; A receives `changes` then `ack`.
  - `private project changes do not reach non-members`.
  - `hello catches up from lastSyncId` — 3 txs, new socket `hello{lastSyncId: first}` → receives the later 2 changes then `caught-up`.
  - `catch-up is batched` — with `CATCHUP_BATCH` + 1 changes → first message `more: true`, `pull` returns the rest.
  - `resnapshot when lastSyncId is below the pruned floor` — set `meta.pruned_floor = 10`, `hello{lastSyncId: 5}` → `resnapshot`.
  - `expired session closes the socket` — `sessionExpiresAt` in the past → close code 4401 on next message.
  - `removing a member stops fan-out to their open socket` — remove B (as owner tx in Phase 2; here via a test-only RPC `removeMember`) → B closed with 4403 and receives no further `changes`.
  - `non-member cannot connect` — 403.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement with the hibernation API (`webSocketMessage`, `webSocketClose`, `ctx.getWebSockets()`); no in-memory state that hibernation would lose.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(worker): hibernating WebSocket hub with fan-out and catch-up`.

### Task 1.8: Workspace creation, snapshot and dev seed endpoints

**Files:**
- Create: `apps/worker/src/routes/{workspaces.ts,snapshot.ts,dev.ts}`, `apps/worker/src/workspace/snapshot.ts`
- Test: `apps/worker/test/{workspaces.test.ts,snapshot.test.ts}`

**Interfaces:**
- Consumes: `WorkspaceObject.init` (1.6), `SNAPSHOT_PAGE_SIZE` (1.2), `generateWorkspace` (0.5).
- Produces:
  - `POST /api/workspaces` body `{ name: string; slug: string; firstProject: { key: string; name: string } }` (Zod) → 201 `{ id, slug }`; writes D1 `workspaces` + `workspace_memberships`, then `init`. Slug taken → 409.
  - `GET /api/w/:workspaceId/snapshot?cursor=<opaque>` → `{ syncId: SyncId | null; entities: { entity: EntityName; rows: object[] }[]; nextCursor: string | null }`. `syncId` is present on the first page only (the max `sync_id` at that moment); pages walk entities in a fixed order (members, projects, project_members, workflow_states, issues) by `id`, `SNAPSHOT_PAGE_SIZE` rows per page, filtered to projects the caller can see.
  - `POST /api/dev/seed` `{ preset: "large" }` — only when `env.ENVIRONMENT !== "production"`; loads seed data into a workspace in batches that each fit 10 ms CPU.
  - Helper `createWorkspace(owner)` in `test/helpers.ts`.

- [ ] **Step 1: Write the failing tests:** create workspace → 201, `GET /api/me` lists it, owner is `owner` in the object; duplicate slug → 409; invalid project key → 400; snapshot of 2.5 × `SNAPSHOT_PAGE_SIZE` issues returns every issue exactly once across pages and `syncId` only on page 1; a private project's issues are absent for a non-member; `/api/dev/seed` → 404 when `ENVIRONMENT = "production"`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement. Snapshot cursor = base64 JSON `{ entityIndex, afterId }`.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(worker): workspace creation, paged snapshot, dev seeding`.

### Task 1.9: CPU budget check (Tail Worker)

**Files:**
- Create: `apps/worker/src/tail/index.ts`, `apps/worker/wrangler.tail.jsonc`, `scripts/check-cpu-budget.ts`; Modify: `.github/workflows/ci.yml`, `wrangler.jsonc` (`tail_consumers`)

**Interfaces:**
- Produces: Tail Worker writing one Analytics Engine point per invocation: `blobs: [route, outcome, txId ?? ""]`, `doubles: [cpuTime, wallTime]`, `indexes: [scriptName]`. `scripts/check-cpu-budget.ts --since <iso>` queries the Analytics Engine SQL API and exits 1 if any route's max `cpuTime` > 10.

- [ ] **Step 1:** Implement the Tail Worker; `route` is the matched Hono route pattern, set by the Worker in a log line the tail reads.
- [ ] **Step 2:** CI `deploy-staging`, after deploy: make sure the persistent staging load-test workspace exists (slug `loadtest`, seed preset `loadtest` = 1 project × 5,000 issues + 40 members, added to `PRESETS`; ≈ 20,000 rows written **once**). The seed call is idempotent and skips when the workspace already exists. **Never seed per push:** the whole `large` preset is ≈ 160,000 rows written, over the Free plan's 100,000 a day. Snapshot page CPU depends on page size and row width, not on total workspace size (decision 0002), so 5,000 issues is enough. Then run `scripts/load-staging.ts` (walk the full snapshot; 50 edits, a few hundred rows written per push), then `check-cpu-budget.ts`.
- [ ] **Step 3:** Verify: push → job green; temporarily set page size to 20,000 on a branch → job red; revert.
- [ ] **Step 4:** Commit `ci: enforce 10 ms CPU budget from Tail Worker data`.

### Task 1.10: Client local store

**Files:**
- Create: `apps/web/src/store/{workspace-store.ts,persist.ts}`
- Test: `apps/web/src/store/workspace-store.test.ts` (Vitest `web` project, `fake-indexeddb`)

**Interfaces:**
- Consumes: protocol types (1.2), domain types (1.1).
- Produces: `class WorkspaceStore` (MobX):
  - `lastSyncId: SyncId`; `issues: ReadonlyMap<string, IssueView>`, `projects`, `members`, `workflowStates` (observable, **visible** = confirmed + pending replayed).
  - `IssueView = Issue & { key: string | null; pending: boolean }` — `key` is `null` until the server assigns it; UI shows `<PROJECTKEY>-?`.
  - `loadSnapshotPage(page: SnapshotPage): void`, `applyChanges(changes: Change[]): void`, `applyLocal(tx: Transaction): void`, `confirm(ack: AckMessage): void`, `rollback(txId: TxId): void`, `pendingTransactions(): Transaction[]`.
  - Algorithm: keep `confirmed` maps and an ordered `pending: Transaction[]`. `applyLocal` appends and applies ops to visible state. `applyChanges` writes to `confirmed`, then rebuilds visible state **only for touched entity IDs** by replaying pending ops that touch them. `rollback` removes the tx and rebuilds its entities.
  - `persist.ts`: `openPersistence(workspaceId): Promise<Persistence>` with `load(): Promise<StoreState | null>`, `save(delta): Promise<void>` (debounced 200 ms), using `idb`, DB `filigree:<workspaceId>`, stores `entities` (key `[entity, id]`), `outbox`, `meta`.

- [ ] **Step 1: Write the failing tests:** `optimistic update is visible immediately`; `rollback restores confirmed value`; `server change to another field keeps the pending local edit` (pending title + server state → both visible); `server change to the same field is overridden by the pending edit until confirm`; `optimistic create shows provisional key until ack` (`key === null`, then `"WEB-7"` after `confirm`); `persisted state reloads with lastSyncId and outbox`.
- [ ] **Step 2:** Run `pnpm test --project web -t "store"` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(web): optimistic local store persisted to IndexedDB`.

### Task 1.11: Sync client

**Files:**
- Create: `apps/web/src/sync/sync-client.ts`
- Test: `apps/web/src/sync/sync-client.test.ts` (fake socket)

**Interfaces:**
- Consumes: `WorkspaceStore` (1.10), protocol (1.2), snapshot route (1.8).
- Produces: `class SyncClient { constructor(opts: { workspaceId: string; store: WorkspaceStore; socketFactory?: (url: string) => WebSocketLike; fetch?: typeof fetch }); start(): Promise<void>; mutate(ops: Op[]): TxId; stop(): void; status: "connecting" | "syncing" | "live" | "offline" }`.
  - `start`: if the store has no `lastSyncId`, page the snapshot (`loadSnapshotPage` each page), then connect with `hello{lastSyncId}`; on `resnapshot` clear and repeat.
  - `mutate`: builds `{ id: uuidv7(), ops }`, `store.applyLocal`, adds to outbox, sends if connected.
  - On every (re)connect after `caught-up`: resend every outbox tx in order (server dedupes by ID).
  - `ack` → `store.confirm`, drop from outbox.
  - `reject` is split by code. **Permanent** (`forbidden`, `invalid`, `not_found`, `conflict`) → `store.rollback`, drop from outbox, emit `onReject(code, message)` for a toast. **Temporary** (`rate_limited`) → keep the tx pending in the outbox and resend it after backoff (same 250 ms → 10 s schedule); never roll back. Network failures need no code: unacked txs are resent on reconnect.
  - Reconnect with exponential backoff 250 ms → 10 s with jitter. Close code 4401 → navigate to sign-in; 4403 → leave workspace.

- [ ] **Step 1: Write the failing tests:** `first start loads snapshot then says hello with its syncId`; `unacked tx is resent after reconnect`; `permanent reject rolls back and emits onReject`; `rate_limited reject keeps the tx pending and resends it after backoff`; `resnapshot clears store and reloads`; `4401 calls onSignedOut`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(web): sync client with outbox, catch-up and resnapshot`.

### Task 1.12: Minimal screens and Gate 1 tests

**Files:**
- Create: `apps/web/src/routes/{sign-in.tsx,workspaces.tsx,issues.tsx,issue.$key.tsx}`, `apps/web/src/components/issues/{issue-row.tsx,create-issue-dialog.tsx}`, `apps/web/src/components/shell/{app-shell.tsx,sidebar.tsx,page-header.tsx,sync-status.tsx}`, `apps/web/src/components/ui/*` (added with the shadcn CLI: button, dialog, dropdown-menu, popover, input, textarea, avatar, sonner)
- Layout: app shell and sidebar per §1 (Projects section, sync status in the footer; Inbox/Views rows hidden until their phases), page header per §2 without Filter/Display, a plain non-virtualized list with the §3 row anatomy, the issue page per §5 with title, description and the properties panel (Status, Assignee only), sign-in and create-workspace per §7. Starter visuals per §8.
- Test: `apps/web/e2e/{sync.spec.ts,rollback.spec.ts}`, helper `apps/web/e2e/fixtures.ts` (signs two users in through a dev-only `POST /api/dev/session`, 404 in production)

**Interfaces:**
- Consumes: `SyncClient`, `WorkspaceStore`, `/api/auth/providers`, `/api/me`, `POST /api/workspaces`.
- Produces: routes `/sign-in`, `/` (workspace list / create), `/w/:slug/issues`, `/w/:slug/issue/:key`. Every route renders from the store only; route components are bundled (no lazy routes).

- [ ] **Step 1: Write the failing e2e tests:**
  - `two browsers see each other's edits` — contexts A and B on the same workspace; A creates "Fix login", B sees it within 1 s; B edits the title, A sees it within 1 s.
  - `dropped connection catches up` — `contextB.setOffline(true)`; A makes 3 edits; `setOffline(false)` → B shows all 3 within 3 s.
  - `edit made offline is sent once on reconnect` — B offline edits a title, reconnects; server `sync_log` (via dev endpoint) has exactly one change for that tx.
  - `rejected transaction rolls back the local change` — viewer edits a title → title reverts and a toast shows "You don't have permission".
- [ ] **Step 2:** Run `pnpm e2e` → FAIL.
- [ ] **Step 3:** Implement the screens (sign-in shows a button per provider from `/api/auth/providers`).
- [ ] **Step 4:** Run `pnpm e2e` → PASS. **Gate 1 check** on staging with two real browsers.
- [ ] **Step 5:** Commit `feat(web): minimal tracker screens; gate 1 sync e2e`.

---

# Phase 2 · Core tracker

Turn the sync slice into a tracker your own team can use every day, with every page change inside one frame.

**Gate 2:** your own team runs its daily work in it, and every page change appears within one frame.

*Before starting: re-read against decisions 0001–0004 and amend.*

### Task 2.0: Product context and design system

**Files:** Create `PRODUCT.md`, `DESIGN.md` (repo root); Modify `apps/web/src/styles.css` (tokens), the UI layout spec §8.

- [ ] Run the `impeccable` skill's `init` interview with Habib → `PRODUCT.md` (who uses Filigree, the jobs on each screen, tone, constraints from the Global Constraints above).
- [ ] Run its new-work pass for the Operate surface → `DESIGN.md`: type, colour tokens (light and dark), density, radius, icon set, status/priority/label colours, motion rules. The layout spec's structure (§1–§7) is fixed input; only its look changes. The result must not resemble Track's or any other product's brand.
- [ ] Replace the §8 starter tokens in `styles.css` with the `DESIGN.md` tokens; update §8 to point at `DESIGN.md`.
- [ ] Verify: screenshots of the Phase 1 screens in light and dark at 1440 and 390 wide; run `impeccable detect --json apps/web/src` and fix its findings.
- [ ] Commit `docs: product context and design system`.

### Task 2.1: Labels, priorities, comments, activity

**Files:** Modify `apps/worker/src/workspace/{schema.ts,apply.ts}`, `packages/sync/src/protocol.ts`, `packages/domain/src/entities.ts`, `apps/web/src/store/workspace-store.ts`. Test: `apps/worker/test/apply-v2.test.ts`.

**Interfaces:**
- Produces: schema v2 — `labels(id, name, color, archived_at)`, `issue_labels(issue_id, label_id, PK)`, `issues.priority INTEGER NOT NULL DEFAULT 0` (0 none, 1 urgent, 2 high, 3 medium, 4 low), `comments(id, issue_id, project_id, author_id, body, created_at, updated_at)`, `activity(id, issue_id, project_id, actor, field, from_value, to_value, created_at)` with index `activity(issue_id, created_at)`. New ops: `label.create`, `label.update`, `issue.addLabel`, `issue.removeLabel`, `comment.create`, `comment.update`; `IssuePatch` gains `priority`. `applyTransaction` writes one `activity` row per changed issue field.
- [ ] Tests: `update writes one activity row per changed field`; `only the comment author can edit a comment`; `removing a label that is not on the issue is a no-op, not an error`; `rows written stay in budget` (budgets extended from decision 0003).
- [ ] Implement → tests pass → commit `feat: labels, priorities, comments and activity`.

### Task 2.2: Members, roles and invite links

**Files:** Create `apps/worker/src/routes/invites.ts`; Modify D1 schema (`invites(id, workspace_id, token_hash, role, created_by, expires_at, used_count, max_uses)`), `apply.ts` (ops `member.setRole`, `member.remove`, `project.create`, `project.update`, `project.setMembers`). Test: `apps/worker/test/invites.test.ts`, `apps/web/e2e/invite.spec.ts`.

**Interfaces:**
- Produces: `POST /api/w/:id/invites` `{ role: Exclude<Role,"owner">; maxUses?: number }` → `{ url }` (token: 32 random bytes base64url, stored as SHA-256 hash; expires in 7 days). `POST /api/invites/:token/accept` (signed in) → adds `member` in the object **first**, then the D1 membership (retry-safe: both idempotent). `member.remove` calls `refreshVisibility` (1.7).
- [ ] Tests: `accepting an invite adds the member with its role`; `expired or used-up invite → 410`; `member cannot create invites (403)`; `the last owner cannot be removed or downgraded`; `removed member's socket closes 4403`.
- [ ] Implement → pass → commit `feat: members, roles and invite links`.

### Task 2.3: Attachments and avatars on R2

**Files:** Create `apps/worker/src/routes/attachments.ts`; schema v3 `attachments(id, issue_id, project_id, r2_key, name, content_type, size, uploader_id, created_at)`; op `attachment.add`, `attachment.remove`. Test: `apps/worker/test/attachments.test.ts`.

**Interfaces:**
- Produces: `POST /api/w/:id/uploads` `{ issueId; name; contentType; size }` → `{ uploadUrl, r2Key, expiresAt }` — presigned R2 S3 `PUT` URL signed with `aws4fetch` using secrets `R2_ACCESS_KEY_ID`/`R2_SECRET_ACCESS_KEY`, valid 10 minutes, `size ≤ 25 MB` (decision recorded in `docs/decisions/0006-upload-limits.md`). Client then sends `attachment.add`. `GET /api/w/:id/files/:attachmentId` → presigned `GET` (5 min) after a visibility check. Avatars: same flow, key `avatars/<userId>`.
- **R2 is optional** (Global Constraints). When `env.FILES` is absent: `GET /api/me` reports `features.attachments: false`; upload and download routes return 501 `{ error: "attachments_disabled" }`; the UI hides attach and avatar-upload controls; avatars fall back to the sign-in provider's image URL. `R2_ACCESS_KEY_ID`/`R2_SECRET_ACCESS_KEY` are needed only when R2 is enabled.
- [ ] Tests: `upload URL is refused for an issue the caller cannot see`; `size over limit → 413`; `attachment.add with an r2Key not under this workspace's prefix → invalid`; `download URL requires visibility`; `without the FILES binding, uploads return 501 attachments_disabled`.
- [ ] Implement → pass → commit `feat: attachments and avatars on R2 with presigned URLs`.

### Task 2.4: In-app notifications through Queues

**Files:** Create `apps/worker/src/jobs/notify-consumer.ts`; schema v4 `notifications(id, user_id, issue_id, kind, actor, created_at, read_at)`; Modify `apply.ts`. Test: `apps/worker/test/notifications.test.ts`.

**Interfaces:**
- Produces: after a committed transaction, the object sends **one** Queue message per transaction: `{ workspaceId, items: { userId, issueId, kind: "assigned" | "commented" | "mentioned" | "state_changed" }[] }` (recipients: assignee, creator, earlier commenters, `@mentions`; never the actor). Consumer `queue(batch)` → `WORKSPACE.getByName(id).addNotifications(items)`, which stores and pushes `{ t: "notifications" }` to the recipient's sockets. Op `notification.markRead`.
- One message per transaction keeps Queue use to ~3 operations per transaction (write, read, delete) under the 10,000/day limit.
- [ ] Tests: `assigning B notifies B, not the actor`; `one queue message per transaction`; `markRead only affects the caller's notifications`.
- [ ] Implement → pass → commit `feat: in-app notifications via Queues`.

### Task 2.5: List and board views (layout §2–§4)

**Files:** Create `apps/web/src/components/issues/{virtual-issue-list.tsx,board.tsx,board-card.tsx,pickers.tsx,display-menu.tsx,filter-menu.tsx,bulk-bar.tsx}`, `apps/web/src/lib/display.ts`; Modify `issues.tsx`, `issue-row.tsx`, `page-header.tsx`; a schema migration adding `issues.sort_order REAL` (next free version; later version numbers in this plan shift up by one) and `sortOrder` in `IssuePatch`. Test: `apps/web/e2e/{virtual,board,display}.spec.ts`, `apps/web/src/lib/display.test.ts`.

**Interfaces:**
- `type IssueDisplay = { layout: "list" | "board"; groupBy: "state" | "assignee" | "priority" | "label" | "none"; orderBy: "priority" | "updated" | "created" | "manual"; properties: ("key" | "priority" | "labels" | "assignee" | "created" | "updated")[] }`; `DEFAULT_DISPLAY`; `groupIssues(issues: IssueView[], d: IssueDisplay, ctx): { groupId: string; label: string; issues: IssueView[] }[]`. Display settings are saved per page in the local store's `meta`.
- `VirtualIssueList({ groups, display, selection })`: TanStack Virtual, **40px rows** (§3), sticky group headers, overscan 10. Board (§4): 320px columns, each virtualized; `@dnd-kit/core` drag between columns → `issue.update { stateId }`, within a column → `sortOrder` (midpoint between neighbours).
- Pickers (status, priority, assignee, labels) open in place on rows, cards and the issue page.
- Selection + bulk bar (§3): changes to ≤ 50 selected issues are one transaction; above 50 the bar offers the bulk-edit job (enabled in Task 4.6).
- [ ] Tests (on the `large` seed): `10,000-row list renders fewer than 100 row elements`; `scrolling to the end shows the last issue`; `board column for Done is virtualized`; `dragging a card to In Progress changes its state in a second browser`; `group by assignee puts unassigned last`; `display settings survive a reload`; `bulk set priority on 3 selected issues sends one transaction`.
- [ ] Implement → pass → commit `feat(web): list and board views with display menu, pickers and bulk bar`.

### Task 2.6: Issue page (layout §5)

**Files:** Create `apps/web/src/components/issues/{issue-header.tsx,issue-description.tsx,issue-activity.tsx,comment-composer.tsx,properties-panel.tsx}`; Modify `issue.$key.tsx`. Test: `apps/web/e2e/issue-page.spec.ts`.

**Interfaces:** consumes `comments` and `activity` from Task 2.1 and attachments from 2.3. Title and description edit in place; activity interleaves field changes and comments by time; actor label `formatActor(actor: Actor, members): string` → `"Ana Ruiz"` or `"Ana Ruiz (via Claude Code)"` (in `apps/web/src/lib/actor.ts`, unit-tested). Properties panel 288px at ≥ 1024px, two-column grid above the activity below that.
- [ ] Tests: `editing the title in place syncs to a second browser`; `Esc cancels a title edit`; `Ctrl+Enter posts a comment`; `field change appears in activity`; `rejected change reverts with a toast`; `properties panel moves above activity at 800px wide`; `formatActor shows the agent`.
- [ ] Implement → pass → commit `feat(web): issue page with properties panel and activity`.

### Task 2.7: Command palette and keyboard shortcuts

**Files:** Create `apps/web/src/components/{command-palette.tsx,shortcuts.ts}`. Layout §6. Test: `apps/web/e2e/keyboard.spec.ts`.

**Interfaces:** Radix Dialog + `cmdk`, Tailwind. Shortcuts: `Mod+K` palette, `C` create issue, `/` focus search, `J`/`K` move selection, `Enter` open, `Esc` back, `A` assign, `S` change state, `L` labels, `P` priority. Shortcuts are ignored while focus is in a text field.
- [ ] Tests: each shortcut does its action; typing `c` inside the title field types a "c".
- [ ] Implement → pass → commit `feat(web): command palette and keyboard shortcuts`.

### Task 2.8: Zero-network navigation and the 16 ms budget

**Files:** Create `apps/web/src/perf/nav-timing.ts`, `apps/web/e2e/perf.spec.ts`; Modify router setup.

**Interfaces:** `markNavStart()` on `pointerdown` of any link/row; `markNavEnd()` in the destination route's `useLayoutEffect`; `performance.measure("nav", "nav-start", "nav-end")`. Workspace details (name, role, settings) come from the store; all route code is in the main bundle.
- [ ] Tests (on the `large` seed, CI machine): `no HTTP request between click and new page` (Playwright `page.on("request")` counts 0 non-WebSocket requests across 20 navigations); `click to new page ≤ 16 ms` (p95 of the 20 `nav` measures ≤ 16; build fails otherwise).
- [ ] Implement → pass → commit `feat(web): zero-network navigation with a 16 ms CI budget`.

### Task 2.9: Observability

**Files:** Create `apps/worker/src/routes/client-errors.ts`, `apps/web/src/perf/report-errors.ts`; Modify Hono logger.

**Interfaces:** `POST /api/client-errors` `{ message, stack?, route, release }` (≤ 8 KB, max 10 per session per minute) → Analytics Engine point `blobs: ["client-error", route, release, message.slice(0,200)]`. Every log line the Worker or object writes for a sync transaction includes `txId`. `scripts/trace-tx.ts <txId>` queries Workers Logs + Analytics Engine for that ID.
- [ ] Tests: `client error is recorded`; `oversized payload → 413`; `sync log lines carry txId` (captured `console.log` in a worker test).
- [ ] Implement → pass → commit `feat: browser error reporting and per-transaction tracing`. **Gate 2 check.**

---

# Phase 3 · Search and AI agents

Add the query language on top of the final schema, then let coding agents work on issues over MCP. The two tracks — search (3.1–3.7) and agents (3.8–3.12) — can run side by side.

**Gate 3:** filters return in one frame, and an agent signed in with OAuth edits an issue over MCP.

*Before starting: settle the query parser (Peggy or Chevrotain). This plan assumes **Peggy**; record the choice in `docs/decisions/0007-query-parser.md`.*

### Task 3.1: Grammar and parser

**Files:** Create `packages/query/src/{grammar.peggy,ast.ts,parse.ts}`, `docs/query-language.md` (the grammar spec). Test: `packages/query/src/parse.test.ts`.

**Interfaces:**
```ts
type Field = "project" | "assignee" | "state" | "label" | "priority" | "created" | "updated" | "reporter";
type Value = { kind: "text"; value: string } | { kind: "me" } | { kind: "empty" }
           | { kind: "date"; value: RelativeDate | string /* ISO date */ };
type RelativeDate = { base: "now"; offset: { amount: number; unit: "h" | "d" | "w" | "m" } };
type QueryNode =
  | { kind: "and" | "or"; children: QueryNode[] }
  | { kind: "not"; child: QueryNode }
  | { kind: "field"; field: Field; op: ":" | ">" | "<" | ".."; values: Value[] }   // values OR'd
  | { kind: "text"; terms: string[] };                                             // free text
type ParseResult = { ok: true; ast: QueryNode } | { ok: false; error: { message: string; offset: number } };
parseQuery(input: string): ParseResult
```
- [ ] Tests: the spec's example `project: WEB assignee: me state: Open, "In Progress" label: -wontfix updated: >now-7d login bug` parses to `and[field project WEB, field assignee me, field state [Open, In Progress], not(field label wontfix), field updated > now-7d, text [login, bug]]`; `-assignee: me` is `not`; `a or b` and parentheses; `updated: 2026-01-01..2026-02-01` range; `assignee: empty`; `reports unbalanced parenthesis with offset`; `unknown field "foo:" is free text`; empty string → `and[]`.
- [ ] Implement → pass → commit `feat(query): grammar and parser`.

### Task 3.2: Resolving names and dates

**Files:** Create `packages/query/src/resolve.ts`. Test: `resolve.test.ts`.

**Interfaces:** `resolveQuery(ast: QueryNode, ctx: ResolveContext): ResolvedQuery` where `ResolveContext = { me: string; now: number; projectsByKey: Map<string,string>; membersByHandle: Map<string,string>; statesByName: Map<string,string[]>; labelsByName: Map<string,string> }` (name matching case-insensitive). `ResolvedQuery` mirrors `QueryNode` with IDs and epoch-ms timestamps; unknown names resolve to an impossible ID so the query returns nothing rather than everything.
- [ ] Tests: `me` → ctx.me; `now-7d` with fixed `now`; state names map to all matching state IDs across projects; unknown label → no results.
- [ ] Implement → pass → commit `feat(query): resolve names and relative dates`.

### Task 3.3: Client compiler

**Files:** Create `packages/query/src/{compile-client.ts,tokenize.ts}`. Test: `compile-client.test.ts`.

**Interfaces:** `compileToPredicate(q: ResolvedQuery): (issue: IssueView & { labelIds: ReadonlySet<string> }) => boolean`. `tokenize(text: string): string[]` mirrors FTS5 `unicode61 remove_diacritics 2` (lowercase, diacritics stripped, split on non-alphanumerics); free text matches when every term is a token of title + description, and a term ending in `*` matches as a prefix.
- [ ] Tests: each field/operator; negation; `empty`; `tokenize("Café-Login") === ["cafe","login"]`; 10,000-issue filter runs in < 8 ms in the test (time-boxed assertion).
- [ ] Implement → pass → commit `feat(query): client compiler over the local store`.

### Task 3.4: Server compiler and FTS5

**Files:** Create `packages/query/src/compile-sql.ts`; schema v5 in the object: `issues_fts` (FTS5, `content='issues'`, `content_rowid='rowid'`, columns `title, description`, tokenizer `unicode61 remove_diacritics 2`) with insert/update/delete triggers, plus a one-time rebuild in the migration. Test: `compile-sql.test.ts`.

**Interfaces:** `compileToSql(q: ResolvedQuery, opts: { limit: number; after?: { updatedAt: number; id: string } }): { sql: string; params: unknown[] }` — selects `i.*`, joins `issues_fts f ON f.rowid = i.rowid` only when there is free text, `ORDER BY f.rank` with free text else `i.updated_at DESC, i.id`, keyset pagination. Free-text terms become an FTS5 string of double-quoted phrases (`"` doubled); trailing `*` kept outside the quotes. `compileFacetSql(q, field: "state" | "assignee" | "priority" | "label"): { sql; params }` — `GROUP BY` over the same `WHERE`.
- [ ] Tests: the spec's example compiles to the spec's SQL shape (same clauses, `LIMIT 50`) with params `[projectId, me, stateId1, stateId2, wontfixId, now-7d, '"login" "bug"']`; `user text never appears in sql` (fuzz 200 random strings, assert `sql` contains none); `FTS5 operators in free text are matched literally` (`NEAR`, `"`, `^`, `:` run without error against a real FTS5 table).
- [ ] Implement → pass → commit `feat(query): SQL + FTS5 compiler`.

### Task 3.5: Compiler parity

**Files:** Create `apps/worker/test/query-parity.test.ts`, `packages/query/test/parity-cases.ts`.

- [ ] Test: a table of ≥ 40 queries (every field, negation, `or`, ranges, `empty`, `me`, free text, prefix) run against one fixture workspace through `compileToPredicate` (in memory) and `compileToSql` (in a real object's SQLite) must return the same issue ID sets.
- [ ] Fix any divergence in the compiler at fault → pass → commit `test(query): client and server compilers return the same issues`.

### Task 3.6: Search API and facets

**Files:** Create `apps/worker/src/routes/search.ts`; Modify `object.ts` (`search(actor, q, cursor)`, `facets(actor, q, field)` RPCs). Test: `apps/worker/test/search.test.ts`.

**Interfaces:** `GET /api/w/:id/search?q=&cursor=` → `{ issues: Issue[]; nextCursor: string | null }` (50 per page; only visible projects; includes archived issues). `GET /api/w/:id/facets?q=&field=` → `{ counts: { id: string; count: number }[] }`. Parse errors → 400 `{ error: { message, offset } }`.
- [ ] Tests: paging; visibility; 400 with offset; CPU budget — the Task 1.9 load script now also runs 20 search queries on the `large` seed.
- [ ] Implement → pass → commit `feat: search API with facets`.

### Task 3.7: Search bar, saved searches

**Files:** Create `packages/query/src/lezer/query.grammar`, `apps/web/src/components/search-bar.tsx`; schema v6 `saved_searches(id, owner_id, name, query, shared, created_at)`, ops `savedSearch.create/update/delete`. Test: `packages/query/src/lezer/lezer.test.ts`, `apps/web/e2e/search.spec.ts`.

**Interfaces:** CodeMirror 6 editor; Lezer grammar mirrors the Peggy grammar for highlighting; autocomplete sources from the store (`assignee:` → members, `state:` → workflow states, `label:` → labels, `project:` → project keys). Results: client compiler over the store each keystroke; server search only for "Include archived".
- [ ] Tests: `every parity-case query parses without Lezer error nodes`; e2e `typing a filter updates the list in the same frame` (≤ 16 ms from input event to list commit); `assignee: suggests members`; `saved search reloads its raw query string`.
- [ ] Implement → pass → commit `feat(web): search bar with highlighting, autocomplete and saved searches`.

### Task 3.8: Soft delete, trash and restore

**Files:** schema v7 `issues.deleted_at INTEGER, issues.deleted_by TEXT`; ops `issue.delete`, `issue.restore`, `issue.archive`, `project.archive`, `label.archive`; `apps/web/src/routes/trash.tsx`. Test: `apps/worker/test/trash.test.ts`.

**Interfaces:** deleted issues are excluded from snapshot, search and views; trash lists them; anyone with `issue.write` can restore. No op deletes more than one issue.
- [ ] Tests: `deleted issue leaves views and search`; `restore brings it back with its key`; `a transaction with two issue.delete ops is invalid`.
- [ ] Implement → pass → commit `feat: soft delete with trash and restore`.

### Task 3.9: OAuth server for agents

**Files:** Modify `apps/worker/src/index.ts`; create `apps/worker/src/oauth/{consent.tsx,grants.ts}`. Test: `apps/worker/test/oauth.test.ts`.

**Interfaces:**
- `export default new OAuthProvider({ apiHandlers: { "/mcp": mcpHandler }, defaultHandler: honoApp, authorizeEndpoint: "/authorize", tokenEndpoint: "/token", clientRegistrationEndpoint: "/register", scopesSupported: ["read","write","delete"], accessTokenTTL: 3600, refreshTokenTTL: 2592000, allowPlainPKCE: false })`, KV binding `OAUTH_KV`.
- `GET /authorize`: requires a session (else sign-in, then back); **rejects requests without `code_challenge`**; renders a consent page naming the client, the requested scopes and a workspace picker; headers `X-Frame-Options: DENY` and `Content-Security-Policy: frame-ancestors 'none'`. `POST /authorize` checks `Origin` equals the deployment origin, then `completeAuthorization({ userId, scope, props: { userId, workspaceId, scopes, clientName } })`.
- `GET /api/agents` → grants for the user (`listUserGrants`); `DELETE /api/agents/:grantId` → `revokeGrant`.
- [ ] Tests: `authorize without PKCE → 400`; `consent page cannot be framed`; `POST /authorize with foreign Origin → 403`; `revoked grant's token gets 401 on /mcp`; `KV writes per token refresh ≤ 3` (count `OAUTH_KV.put` calls across 24 refreshes ≤ 72, keeping well under 1,000 KV writes a day).
- [ ] Implement → pass → commit `feat: OAuth server for MCP agents with consent and revoke`.

### Task 3.10: MCP server and tools

**Files:** Create `apps/worker/src/mcp/{server.ts,tools/read.ts,tools/write.ts,tools/delete.ts,scope.ts}`. Test: `apps/worker/test/mcp.test.ts`.

**Interfaces:**
- `mcpHandler = createMcpHandler(server, { route: "/mcp" })` (stateless Streamable HTTP). `requireScope(props: AgentProps, scope: "read"|"write"|"delete"): void` throws an MCP error when missing — called first in every tool.
- Read: `search_issues({ query, cursor? })`, `get_issue({ key })` (with comments and activity), `list_projects`, `list_labels`, `list_members`, `list_workflow_states`.
- Write: `create_issue`, `update_issue({ key, title?, description?, state?, assignee?, labels?, priority?, project? })`, `add_comment`, `create_project`, `update_project`, `create_label`, `update_label`.
- Delete: `delete_issue({ key })`, `archive_issue`, `restore_issue`, `archive_project`, `archive_label`.
- Each write/delete tool calls `WORKSPACE.getByName(props.workspaceId).submit({ userId: props.userId, via: props.clientName }, tx)`; the UI shows the actor as "<name> (via <clientName>)".
- Rate limits, kept in the object per `(userId, clientName)`: 60 write and 10 delete tool calls per minute → `rate_limited` (decision recorded in `docs/decisions/0008-agent-rate-limits.md`).
- [ ] Tests: `read-only token cannot call update_issue`; `update_issue via MCP reaches an open socket with via = client name`; `delete_issue is soft`; `11th delete in a minute is rate limited`; `search_issues pages 50`.
- [ ] Implement → pass → commit `feat: MCP server with scoped read, write and delete tools`.

### Task 3.11: Connected agents settings

**Files:** Create `apps/web/src/routes/settings.agents.tsx`. Test: `apps/web/e2e/agents.spec.ts`.
- [ ] Test: settings lists a connected agent with its scopes and workspace; **Revoke** removes it and its next `/mcp` call gets 401.
- [ ] Implement → pass → commit `feat(web): connected agents with revoke`.

### Task 3.12: Gate 3 end-to-end

**Files:** Create `apps/worker/test/mcp-e2e.test.ts` (uses the MCP TypeScript SDK client with a scripted OAuth flow against `wrangler dev`).
- [ ] Test: register client → authorize with PKCE → token → `update_issue` → a browser context open on the issue shows the new title within 1 s.
- [ ] Pass → commit `test: gate 3 agent edits an issue over MCP`. **Gate 3 check.**

---

# Phase 4 · Scale and self-hosting

Make big workspaces fit the Free plan, and make the tracker something anyone can deploy and upgrade from a button.

**Gate 4:** a fresh Free plan account deploys it, and a 1 GB test workspace stays inside the daily limits.

*Before starting: re-read decision 0004.*

### Task 4.1: Partial sync

**Files:** Modify `snapshot.ts`, `hub.ts`, `sync-client.ts`; create `GET /api/w/:id/issues/:key/history`. Test: `apps/worker/test/partial-sync.test.ts`, `apps/web/e2e/partial.spec.ts`.

**Interfaces:** snapshot and fan-out send only **active** issues (not archived, not deleted, `updated_at` within 180 days or not in a `completed`/`canceled` state) of projects the user can see, plus their latest 20 comments; history endpoint pages older comments and activity (50 per page). Archived issues come from server search (3.6).
- [ ] Tests: `snapshot omits archived issues`; `opening an old issue loads its history on demand`; `an issue becoming archived is removed from clients' stores`.
- [ ] Implement → pass → commit `feat: partial sync with on-demand history`.

### Task 4.2: Housekeeping on one Cron Trigger

**Files:** Create `apps/worker/src/jobs/housekeeping.ts`; `wrangler.jsonc` `triggers.crons: ["17 3 * * *"]`. Test: `apps/worker/test/housekeeping.test.ts`.

**Interfaces:** `scheduled()` lists workspaces from D1 and calls each object's `housekeep({ now })` RPC: prune `sync_log` and `applied_tx` older than 30 days in batches that fit 10 ms each, set `meta.pruned_floor` to the smallest remaining `sync_id`; purge trash older than 30 days. **SLA checks** named in the spec need an SLA feature no phase defines; they are left out until one is specified.
- [ ] Tests: `prune moves pruned_floor`; `a client below the floor gets resnapshot` (re-runs 1.7's case after a real prune); `prune of 100k rows spans several batches`.
- [ ] Implement → pass → commit `feat: daily housekeeping on one cron trigger`.

### Task 4.3: Split a large workspace by project

**Files:** Create `apps/worker/src/project/object.ts` (`ProjectObject`), `apps/worker/src/workspace/cross-project.ts`, `apps/worker/src/jobs/split-workflow.ts`, `apps/worker/src/config/plan.ts`; `wrangler.jsonc` new class + migration tag + `vars.PLAN = "free"`. Test: `apps/worker/test/split.test.ts`, `apps/worker/test/plan.test.ts`.

**Interfaces:** `planLimits(plan: "free" | "paid"): { objectStorageBytes: number }` (Free 1 GB, Paid 10 GB; an unknown or missing `PLAN` means `"free"`). A split is offered to the owner when a workspace object passes 80% of `objectStorageBytes`. Follow decision 0004 for the table placement and subscription model. A Workflow `SplitWorkspace` moves one project at a time, in steps under 10 ms CPU, while the project is briefly read-only (`project.migrating = true` rejects writes with `conflict`). After the split, the workspace object keeps membership and permissions; the client keeps one `lastSyncId` per object.
- [ ] Tests: `planLimits defaults to free`; `split is offered at 80% of the free limit and not yet on paid`; `issues are identical before and after the split`; `writes during migration are rejected and succeed after`; `edits in a split project still reach an open browser`; `a removed member loses access to split projects`.
- [ ] Implement → pass → commit `feat: split large workspaces into project objects`.

### Task 4.4: Cross-project views

**Files:** Modify `cross-project.ts`; routes for "my issues". Test: `apps/worker/test/cross-project.test.ts`.

**Interfaces:** `queryAcrossProjects(workspaceId, actor, q: ResolvedQuery, cursor): Promise<{ issues; nextCursor }>` — asks each visible project object in parallel for its first page and merges by `updated_at DESC, id`; the cursor carries one position per project.
- [ ] Tests: `"my issues" merges issues from three project objects in order`; `paging across objects returns each issue once`.
- [ ] Implement → pass → commit `feat: cross-project views over split workspaces`.

### Task 4.5: Jira and YouTrack import on Workflows

**Files:** Create `apps/worker/src/jobs/import/{workflow.ts,jira-csv.ts,youtrack-json.ts}`, `apps/web/src/routes/settings.import.tsx`. Test: `apps/worker/test/import.test.ts` with fixture exports.

**Interfaces:** the user uploads an export file (Jira CSV export, YouTrack JSON export) to R2 through the 2.3 flow; no calls to Jira or YouTrack APIs (Cloudflare-only rule). `ImportWorkflow` parses in chunks of 200 rows per step (each under 10 ms CPU), maps users by email, states by name (unknown → Backlog), and submits transactions with `via: "import"`. Progress is shown via a `import_jobs` row.
- **Without R2** (Global Constraints) the import must still work: design the path in this task, e.g. the browser parses the export file and posts it in 200-row chunks that the same Workflow consumes. Test: `import works without the FILES binding`.
- [ ] Tests: `fixture of 1,000 Jira issues imports with keys, states, assignees and comments`; `re-running an import is idempotent` (deterministic tx IDs from source IDs); `a malformed row is reported, not fatal`.
- [ ] Implement → pass → commit `feat: Jira and YouTrack import on Workflows`.

### Task 4.6: Bulk edits and exports on Workflows

**Files:** Create `apps/worker/src/jobs/{bulk-edit.ts,export.ts}`. Test: `apps/worker/test/bulk.test.ts`.

**Interfaces:** `POST /api/w/:id/bulk` `{ query: string; patch: IssuePatch }` → Workflow applying the patch in transactions of 50 issues. `POST /api/w/:id/export` → Workflow writing JSON Lines of all visible issues, comments and activity to R2; returns a download link when done. Bulk **delete** is not offered.
- **Without R2** the export must still work: e.g. the browser builds the JSON Lines file from its local store plus paged server reads for data it has not synced, and downloads it directly. Test: `export works without the FILES binding`.
- [ ] Tests: `bulk state change over 500 issues lands in 10 transactions`; `export round-trips through the importer` (export → import into a fresh workspace → same issues).
- [ ] Implement → pass → commit `feat: bulk edits and exports on Workflows`.

### Task 4.7: Deploy to Cloudflare button and setup guide

**Files:** Create `README.md` (button + quick start), `docs/self-hosting.md`; Modify `wrangler.jsonc` (no account-specific IDs; resources auto-provisioned).

- [ ] `docs/self-hosting.md` covers: the Deploy to Cloudflare button; Google OAuth client with basic scopes only, set to **In production** (no Google verification needed; the consent screen shows the deployment's domain); GitHub OAuth App with the deployment's callback URL and `user:email` scope; **enable Analytics Engine** once before the first deploy (Cloudflare dashboard → *Workers & Pages* → *Analytics Engine*, i.e. `https://dash.cloudflare.com/<account-id>/workers/analytics-engine`; opening the page switches it on; free, no card; do not create a dataset by hand, the Worker creates its own; without this the first deploy fails with error 10089 "You need to enable Analytics Engine"); `wrangler secret put` for `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, `BETTER_AUTH_SECRET`; **optional R2 for attachments** (needs a payment method on file, no hard spending cap, free tier 10 GB and 1M/10M operations a month; steps: subscribe in the dashboard, `wrangler r2 bucket create`, add the `r2_buckets` binding, `wrangler secret put R2_ACCESS_KEY_ID` / `R2_SECRET_ACCESS_KEY`, redeploy; without it everything except attachments and uploaded avatars works); upgrading = deploying a newer release; **running on the Paid plan** (set `PLAN = "paid"` in `wrangler.jsonc` vars; what changes: larger workspaces before a split, higher daily limits; nothing else to configure; not tested by this project on a Paid account).
- [ ] Verify on a **fresh Free plan account without R2 and without a payment method**: button deploy succeeds (after the Analytics Engine step), sign-in works with each provider, a workspace can be created. Record the run in `docs/decisions/0010-fresh-account-deploy.md`.
- [ ] Commit `docs: deploy button and self-hosting guide`.

### Task 4.8: Upgrade test in CI

**Files:** Create `.github/workflows/upgrade.yml`, `scripts/upgrade-test.ts`.

- [ ] Job: deploy the previous release tag to a scratch environment, create a workspace and run the seed (`medium` preset) plus 100 edits, deploy the current commit, then for every workspace call `GET /api/w/:id/health` (returns the object's `user_version`) and assert all equal the latest migration and issue counts are unchanged.
- [ ] Verify: job green on `main`; a deliberately broken migration on a branch turns it red.
- [ ] Commit `ci: upgrade test from previous release`.

### Task 4.9: README, contributing guide

**Files:** `README.md`, `CONTRIBUTING.md` (setup, `pnpm` scripts, test layout, decision records, commit style; contributions are accepted under the repo's MIT `LICENSE`). `LICENSE` already exists (MIT).
- [ ] Commit `docs: README and contributing guide`.

### Task 4.10: Gate 4 — 1 GB workspace inside daily limits

**Files:** `tools/seed` preset `gigabyte`; `scripts/day-simulation.ts`.

- [ ] **Size check, locally** (`wrangler dev` / the Vitest workers pool run the same SQLite engine, and local runs cost no daily quota): seed a workspace to ~1 GB of object storage after pruning and assert `ctx.storage.sql.databaseSize` < 1 GB. Not on the Free account: ~1 GB is millions of rows written, weeks of the 100,000-a-day limit.
- [ ] **Daily-limit check, on the staging account** against the persistent `loadtest` workspace (Task 1.9); daily usage depends on activity, not on workspace size. Simulate a working day (10 users, the edits/day figure from decision 0003, 200 searches, 2 agents) and read the account's daily usage from the Cloudflare GraphQL Analytics API: requests, rows written, DO active time, KV writes, Queue operations — each under its Free plan limit in Global Constraints.
- [ ] Record results in `docs/decisions/0011-gate-4.md`. **Gate 4 check.**

---

## Budgets checked in CI

These limits are checked from Phase 1 on. Once a check exists, it blocks a merge when it fails.

| Budget | Limit | How it is checked | From phase | Task |
|---|---|---|---|---|
| Click to new page | 16 ms (one frame) | Playwright on the seeded workspace | 2 | 2.8 |
| CPU time per request | 10 ms | CPU time from the Tail Worker on the staging deploy, worst snapshot page and search query | 1 | 1.9, 3.6 |
| Rows written per issue edit | Set by the Phase 0 spike | Worker test counts rows written per transaction type | 1 | 1.6, 2.1 |
| Storage per workspace | 1 GB | Size of the seeded workspace's Durable Object after pruning | 4 | 4.10 |
| KV writes | 1,000 a day | KV used only for settings and OAuth tokens; test counts writes per agent session | 3 | 3.9 |
| Sync correctness | No lost or duplicated changes | Two-client, reconnect and resend tests | 1 | 1.6, 1.7, 1.12 |

## Decisions and open questions

| Decision | Options | Settle before | Record |
|---|---|---|---|
| Sync engine | LiveStore, or a custom Linear-style engine (plan default) | Phase 1 | 0001 |
| Local store | LiveStore SQLite in the browser, or a MobX object graph in IndexedDB (plan default; follows the sync engine) | Phase 1 | 0001 |
| Project split boundary | Which tables live in the workspace object and which in project objects | Phase 1 | 0004 |
| Query parser | Peggy (plan default) or Chevrotain | Phase 3 | 0007 |

**Licence: MIT** (decided 2026-12-09; `LICENSE` is the repo's first commit, copyright Habib Yahya). Consequence: no Gateweave Track code, CSS, copy or images may be copied, because Track is AGPL-3.0. Its layout is reproduced from our own spec only.

Choices this plan made that the spec leaves open (change them here if you disagree): roles `owner/admin/member/viewer`; default workflow states; priority scale 0–4; upload limit 25 MB; agent rate limits 60 writes and 10 deletes per minute; sync-log retention 30 days; "active" issue = not archived/deleted and updated within 180 days or still open; imports from export files rather than Jira/YouTrack APIs.

Open questions carried over from the doc:

- [ ] Who builds it, and are there target dates? This plan uses gates, not dates, until both are known.
- [ ] Is real-time co-editing of descriptions (Yjs) needed, and in which phase?
- [ ] Does offline editing stay out of scope for the first release? (Plan assumes yes; Task 1.12 still makes brief disconnects safe.)
- [ ] The spec lists **SLA checks** (cron) and **Email Service owner alerts**, but no phase builds an SLA or alert feature. Specify them or drop them.
