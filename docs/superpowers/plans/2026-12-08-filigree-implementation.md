# Filigree Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build an open-source, local-first issue tracker that anyone deploys to their own Cloudflare account and runs on the Workers Free plan by default (a Paid plan account runs the same code with more headroom), where page changes are instant: issue pages and the Inbox paint in the first frame after the click, and list pages and the palette's issue within two frames (33 ms p95 on 10,000 issues; Task 2.8).

**Architecture:** React SPA reading and writing a local store (MobX, persisted to IndexedDB); Hono on Workers; one Durable Object per workspace that orders every transaction, stores it in its own SQLite, appends it to a sync log and fans it out over hibernating WebSockets. One small central D1 database holds users, sessions and the workspace directory. Search is one query grammar with two compilers (SQL + FTS5 on the server, a predicate over the local store on the client). Coding agents connect over MCP at `/mcp` with OAuth.

**Tech Stack:** TypeScript, pnpm workspaces, React + Vite, TanStack Router + TanStack Virtual, MobX + `idb`, Tailwind v4 + shadcn/ui (Radix) + `cmdk` + `sonner` + `lucide-react` + `@dnd-kit/core`, Hono, Zod, Drizzle, our own OAuth 2.0 code for Google and GitHub (WebCrypto and `fetch`, no library; users, accounts and sessions are our own D1 rows, decision 0005), Cloudflare Workers / Durable Objects (SQLite) / D1 / R2 / Queues / Workflows / KV / Analytics Engine, Peggy, CodeMirror 6 + Lezer, `agents` (`createMcpHandler`), `@cloudflare/workers-oauth-provider`, Vitest 4 + `@cloudflare/vitest-plugin` (formerly `@cloudflare/vitest-pool-workers`), Playwright.

**Spec:** [`docs/superpowers/specs/2026-12-08-filigree-architecture.md`](../specs/2026-12-08-filigree-architecture.md) (local copy of tab 1 of the Claude Docs doc *Issue Tracker Architecture Recommendation (Cloudflare)*, https://claude.ai/artifact/VDvEcqubJJvtwZBjQ3ghVa). The doc's **Build plan** tab is the backbone of this plan: its five phases, gates, budgets and open decisions are carried over verbatim where they set a value.

**UI layout spec:** [`docs/superpowers/specs/2026-12-08-filigree-ui-layout.md`](../specs/2026-12-08-filigree-ui-layout.md) — the starter layout (app shell, list, board, issue page, overlays), modelled on Gateweave Track's layout. Track is AGPL-3.0 and Filigree is MIT: we reproduce the layout, never its code, CSS, copy or images (see that spec's header). Every UI task below cites the section it builds; "§n" means a section of that spec.

---

## How this plan is staged

The build has five phases. **A phase starts only when the previous gate passes.** Phase 0 settles choices that reshape later phases, so:

- **Phases 0 and 1 are fully specified** below and are ready to execute.
- **Phases 2–4 are specified at task level** (files, interfaces, tests). Before each of those phases starts, re-read its tasks against the Phase 0 decision records (`docs/decisions/`) and amend the tasks they invalidate. Each amendment is a commit to this file.
- **Sync engine: custom, Linear-style (decided, decision 0001; confirmed by the user 2026-12-12).** The spec's repo layout already has `packages/sync` ("the transaction and sync-log protocol, shared by client and server"), and Phase 4 needs partial sync and a project split, which the spec says the custom engine controls fully. Spike 0.6 compared LiveStore, which failed criteria (a)–(d). Decisions 0001–0005 were applied to the task text below on 2026-12-12.

## Global Constraints

Every task's requirements implicitly include these. Values are copied from the spec.

- **Cloudflare only (hard rule).** Workers, Durable Objects, D1, R2, Queues, Workflows, KV, Workers Analytics Engine, Email Service. No outside databases, search servers or SaaS APIs. Only exceptions: Google and GitHub sign-in (OAuth). Open-source libraries running inside the app are fine.
- **Free plan by default, Paid plan optional.** Everything must work on the Workers Free plan; nothing may require the Paid plan. A deployment on a Paid account runs the same code and gets more headroom. The few values that depend on the plan (so far: the per-object storage limit that triggers a project split) come from one `PLAN` variable (`"free"`, the default, or `"paid"`) through `planLimits()` in `apps/worker/src/config/plan.ts` (Task 4.3). The design rules below (10 ms CPU per request, paging, hibernation) apply on both plans. **Testing uses Free plan accounts only** (local, CI, staging, gates, the fresh-account deploy); Paid plan values are covered by unit tests, not by a Paid account.
- **R2 is optional (decided in Phase 0), and reached only through the Workers binding (user ruling 2026-12-13, decision 0006).** Enabling R2 needs a payment method on file even inside its free tier, Cloudflare's blocking spend limits cover Workers and Durable Objects but not R2, and budget alerts only send email. So a Free plan deployment must not depend on R2, and the hard stop lives in Filigree's code. Every feature works without the `FILES` binding; attachments and uploaded avatars switch off when it is missing, and imports and exports never use R2. With R2 on, every upload and download goes through the Worker and `env.FILES`: no R2 API tokens, no presigned URLs, no S3 client, and a private bucket. The Worker enforces 10 MB per file, a safe-type allowlist, 8 GB stored per deployment, monthly operation caps at half the free tier, and per-user and per-deployment upload rate limits, counted exactly by one `QuotaObject` per deployment (Task 2.3). Its stub accessor, `apps/worker/src/quota/stub.ts`, is the one exception to split rule 3 below. The default `wrangler.jsonc` declares no `r2_buckets`; enabling R2 is an opt-in step in the setup guide (Task 4.7). Staging has R2 on, with its own bucket `filigree-staging-files`. **Analytics Engine** is required but must be switched on once in the dashboard (free, no card); the setup guide covers it.
- **CPU time per request: 10 ms.** Applies to every Worker request, every Durable Object event, every Workflow step.
- **Write capacity: planning value 4,900 edits a day per deployment** (decision 0003; 5,000 until Task 2.4 measured notifications). The measured range is 4,933–9,667 edits a day in the working-day mix, after a reserve of 10,000 rows a day for writes that are not edits. The limit is per account, not per workspace. Task 4.10 measures what production bills and may raise the value; 9,667 is not a planning value.
- **Project split rules (decision 0004).** Phase 1 code follows these so that a Phase 4 split is a migration, not a rewrite:
  1. Every per-project row carries `project_id`. `schema.ts` exports `TABLE_PLACEMENT: Record<string, "workspace" | "project" | "object">`, and each schema task extends it. FTS5 virtual tables are exempt from the `project_id` column check; they are placed by their content table.
  2. No statement matches or correlates rows of one project against rows of another, whether by `JOIN`, correlated subquery or `IN` subquery. A statement that reads several projects (through an explicit `project_id` list or an object-local table: `sync_log`, `applied_tx`, `meta`) must be **split-decomposable**: its result for a set of projects equals the merge of the per-project results. Anything a user sees as one list across projects is merged by a function in `apps/worker/src/workspace/cross-project.ts`. Checked by review and by split-equivalence tests in 1.7, 1.8 and 3.6.
  3. Only `cross-project.ts` (and `apps/worker/test/**`) gets Durable Object stubs (ESLint `no-restricted-syntax` on `getByName` and `idFromName`).
  4. Sync state is keyed by object name (`ObjectName`, `packages/sync/src/objects.ts`): the client stores `lastSyncIds[object]`, `hello` carries `object`, and each object has its own `meta.pruned_floor`.
  5. One transaction has one scope: `Transaction.projectId: string | null`, and `OP_SCOPE: Record<Op["kind"], "project" | "workspace">` fixes each op kind's scope.
  6. Project-scope apply code reads workspace tables only from the mirrored set (`members`, `projects`, `project_members`, `labels`), only by key, and never writes them. Workspace-scope ops are applied in their own function, which calls `onMirrorChanged(rows)` whenever it wrote a mirrored table.
  7. Project rows refer to workspace rows by ID, never by a copied name (including label IDs in `activity`).
  8. Per-project state that changes with project writes lives in project tables (the issue counter is in `counters`, not `projects`).
  9. `sync_log` is a complete data log for project tables, scoped by project: every write to a project table appears as a change under the row's `projectId`, except the append-only `activity` and `applied_tx` and the `counters` row. A `delete` under `projectId` P means the entity left P. No synthetic changes.
  10. The client applies an `update` or `delete` of a project entity only when the change's `projectId` equals the stored row's; an `insert` upserts; `resnapshot` from an object clears only that object's entities.
- **Click to new page (user ruling 2026-12-14).** Navigations to issue pages and the Inbox are painted in the first frame after the input, with no screen refresh missed (frame interval ≤ 1.5× the measured refresh period); the CI gate allows ≥ 95 % per run (57 of 60). Navigations to list pages, and from the palette to an issue, on the 10,000-issue `perf` seed have a 33 ms p95 (two frames). No network request may happen between an input and the new page; a page may fetch after it is shown (Settings → Members fetches its invites). Measured from the input event's time to after the destination frame's paint, 60 navigations per kind. Honest limit: issue pages take 11–15 ms of work, so a real user's input that lands late in a refresh can still paint one refresh later; cutting issue pages to about 5 ms would be a later optimisation (user ruling 2026-12-14).
- **Durable Object storage:** 1 GB per object, 5 GB per account. **D1:** 500 MB per database, 10 databases. **SQLite rows written:** 100,000 a day (Durable Objects and D1, each). **KV writes:** 1,000 a day. **Requests:** 100,000 a day (Workers, and Durable Objects separately). **DO active time:** 13,000 GB-s a day. **R2** (optional, Task 2.3): 10 GB-month stored, 1M Class A and 10M Class B operations a month. **Queues:** 10,000 operations a day, messages kept 24 hours. **Cron Triggers:** 5 per account (use one). **Analytics Engine:** 100,000 data points a day.
- **TypeScript end to end.** One pnpm monorepo: `apps/web`, `apps/worker`, `packages/domain`, `packages/sync`, `packages/query`.
- **`packages/domain` has no Cloudflare imports.** The Durable Object stays a thin shell over it.
- **No passwords or password hashes stored.** Sign-in is Google and/or GitHub only. Two sign-ins link to one account only when both providers report the same verified email, and a user is created only from a provider-verified email (decision 0005). Session tokens are random; D1 stores only their SHA-256.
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
3. **A member removed (or downgraded) while their WebSocket is open** must stop receiving that project's changes immediately, and their queued transactions must be rejected. "Immediately" (user ruling 2026-12-12, decision 0004): revocation takes effect immediately in the workspace object and in every reachable project object; if a push to a project object fails, that object fails closed at most `MIRROR_LEASE` (300 s, 5 min) after its last gap-free confirmation. → Task 1.7 tests `removing a member stops fan-out to their open socket` and `a removed member cannot reconnect`; Task 1.6 test `a removed member's transaction is forbidden`; losing one project (narrowing): Task 1.7 test `removing B from a private project sends visibility without it and stops fan-out for it`, and Task 1.11 test `visibility without a project drops its rows`; Task 4.3 test `with a failed push, the host fails closed after the lease`.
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
      wrangler.jsonc           Worker, WorkspaceObject class, D1, KV, AE, static assets (R2 only when the deployer enables it; no Queue from Task 2.4)
      src/index.ts             entry: fetch / scheduled (the `queue()` stub goes in Task 2.4); OAuthProvider wrapper from Phase 3
      src/app.ts               Hono app (routes mounted here)
      src/auth/                Google and GitHub OAuth flows (providers.ts); sign-in, linking, allowlist (oauth.ts); D1 sessions, requireSession (session.ts)
      src/db/                  Drizzle schema + migrations for central D1
      src/routes/              HTTP routes (workspaces, snapshot, sync upgrade, attachments, search, client-errors)
      src/workspace/           WorkspaceObject (thin shell), SQLite schema + migrations, apply, hub, snapshot, cross-project.ts (the only holder of DO stubs)
      src/mcp/                 MCP server + tools (Phase 3)
      src/oauth/               consent page + grant listing (Phase 3)
      src/jobs/                cron housekeeping, Workflows (Phase 4; no Queue consumer module, Task 2.4)
      src/route-mark.ts        route marks for the CPU gate (the Tail Worker was retired 2026-12-14, Task 2.10)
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
    sync/src/                  Transaction, Op, Change, ClientMessage, ServerMessage (Zod), constants, budgets, objects (ObjectName, OP_SCOPE)
    query/src/                 grammar.peggy, ast.ts, resolve.ts, compile-client.ts, compile-sql.ts, tokenize.ts, lezer/
```

Package names: `@filigree/web`, `@filigree/worker`, `@filigree/domain`, `@filigree/sync`, `@filigree/query`, `@filigree/seed`.

## Conventions used by every task

- **Commands.** `pnpm test --project <name>` runs one Vitest project (`domain`, `sync`, `query`, `worker`, `web`); add `-t "<test name>"` for one test. `pnpm e2e` runs Playwright against `wrangler dev`. `pnpm typecheck` and `pnpm lint` run across the workspace.
- **Worker tests** run in `@cloudflare/vitest-plugin` (the renamed `@cloudflare/vitest-pool-workers`) with real bindings from `wrangler.jsonc`; D1 migrations are applied in `test/setup.ts` with `applyD1Migrations`. Durable Object internals are reached with `runInDurableObject`.
- **Test helpers** (created in the task that first needs them, then reused): `apps/worker/test/helpers.ts` exports `signIn(userId): Promise<{cookie: string}>` (inserts a verified user + session row directly; `cookie` is the `Cookie` header value `__Host-filigree_session=<token>`), `createWorkspace(owner): Promise<{workspaceId, projectId, projectKey}>`, `openSocket(workspaceId, cookie): Promise<TestSocket>` with `send(msg: ClientMessage)` and `next(predicate?): Promise<ServerMessage>`.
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
- Produces: `Env` type in `apps/worker/src/env.ts` with bindings `WORKSPACE: DurableObjectNamespace<WorkspaceObject>`, `DB: D1Database`, `FILES?: R2Bucket` (optional: present only where the deployer enables R2; see Global Constraints), `NOTIFY: Queue`, `CONFIG: KVNamespace`, `OAUTH_KV: KVNamespace`, `METRICS: AnalyticsEngineDataset`, `ASSETS: Fetcher`. `app: Hono<{ Bindings: Env }>` in `src/app.ts`. Class `WorkspaceObject extends DurableObject<Env>` (empty for now).

- [ ] **Step 1: Write the failing test** `health.test.ts`: `const res = await SELF.fetch("https://x/api/health"); expect(res.status).toBe(200); expect(await res.json()).toEqual({ ok: true })`.
- [ ] **Step 2:** Run `pnpm test --project worker` → FAIL (no route).
- [ ] **Step 3:** Write `wrangler.jsonc`: `compatibility_date` = the scaffold date, `compatibility_flags: ["nodejs_compat"]`, `durable_objects.bindings: [{ name: "WORKSPACE", class_name: "WorkspaceObject" }]`, `migrations: [{ tag: "v1", new_sqlite_classes: ["WorkspaceObject"] }]`, D1 `DB` (no R2 binding: `FILES` is declared only by a deployer who enables R2; see Global Constraints and Task 2.3), Queue producer+consumer `NOTIFY`, KV `CONFIG` and `OAUTH_KV`, `analytics_engine_datasets: [{ binding: "METRICS" }]`, `assets: { directory: "../web/dist", binding: "ASSETS", not_found_handling: "single-page-application" }`, `observability: { enabled: true }`. Add `GET /api/health` to the Hono app.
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

The loader that writes seed data into a Durable Object arrives with Task 1.8 (`tools/seed/src/load.ts`, posting to `POST /api/dev/seed/workspace` and `POST /api/dev/seed/rows`, off unless the dev-endpoint guard is enabled; see 1.8). Spikes 0.7 and 0.8 use a throwaway loader in `spikes/`.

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
- [ ] **Step 3:** Record the rule Phase 1 code must follow so the split is a migration, not a rewrite: **every per-project row carries `project_id`; no SQL query joins two projects except through a function in `apps/worker/src/workspace/cross-project.ts`; sync state is keyed by object name.** (Decision 0004 amended the second rule with the split-decomposable criterion; the rules in force are under Global Constraints.)
- [ ] **Step 4:** Commit `docs: decision 0004 project split boundary`.

### Task 0.10: Spike — Better Auth on Workers

**Files:** `spikes/auth/`, `docs/decisions/0005-auth.md`

- [ ] **Step 1:** On staging, sign in with Google and with GitHub through Better Auth (Drizzle adapter on D1, `emailAndPassword` disabled).
- [ ] **Step 2:** Measure CPU per request for: callback, `get-session`, sign-out. Pass = every p99 < 10 ms.
- [ ] **Step 3:** Verify account linking: same verified email on both providers links to one user; an unverified GitHub primary email does **not** link.
- [ ] **Step 4:** Record. If CPU fails, the record lists the heavy step and a Cloudflare-only fallback (e.g. a smaller OAuth library with our own D1 session table) for the user to approve before Phase 1. (Outcome: Better Auth failed the CPU check; the user approved the fallback, Arctic plus our own D1 sessions, on 2026-12-12 (Arctic was later replaced by our own OAuth code, as it was deprecated upstream; see Task 1.4), and Tasks 1.3, 1.4, 1.9 and 4.7 were amended. See decision 0005.)
- [ ] **Step 5:** Commit `docs: decision 0005 auth on workers`. **Gate 0 check.**

---

# Phase 1 · Foundation

Build the sync engine end to end with the smallest possible tracker on top: issues you can create and edit, live in every open browser.

**Gate 1:** two browsers see each other's edits instantly and recover after a reconnect.

### Task 1.1: Domain model and permissions

**Files:**
- Create: `packages/domain/src/{entities.ts,roles.ts,keys.ts,validate.ts}`; Modify: `packages/domain/package.json` (add `zod`), `packages/domain/src/index.ts` (re-export every module)
- Test: `packages/domain/src/{roles.test.ts,keys.test.ts,validate.test.ts}`

**Interfaces:**
- Produces:
  - `type Role = "owner" | "admin" | "member" | "viewer"`
  - `type Action = "issue.write" | "issue.delete" | "project.manage" | "member.manage" | "workspace.manage"`
  - `can(role: Role, action: Action): boolean` — viewer: none; member: `issue.write`, `issue.delete`; admin: + `project.manage`, `member.manage`; owner: all.
  - `canSeeProject(m: { userId: string; role: Role }, p: { visibility: "workspace" | "private" }, projectMemberIds: ReadonlySet<string>): boolean` — owner/admin see all; others see `workspace` projects and private projects they belong to.
  - `isValidProjectKey(key: string): boolean` — `/^[A-Z][A-Z0-9]{1,9}$/`
  - `formatIssueKey(projectKey: string, n: number): string` → `"WEB-123"`
  - Entity types `Project`, `Issue`, `WorkflowState`, `Member`, `ProjectMember`: **camelCase, one field per Task 1.5 column** (`projectId`, `stateId`, `assigneeId`, `creatorId`, `createdAt`, `updatedAt`, `number`, `userId`, …), and `IssuePatch = Partial<Pick<Issue, "title" | "description" | "stateId" | "assigneeId">>` (extended in 2.1).
  - **These types are the wire format:** `Change.data` and snapshot rows (1.2, 1.8) carry this shape, never column names. The Worker maps column ↔ field in one module, `apps/worker/src/workspace/rows.ts` (1.6).
  - Zod schemas `issueTitle` (1–255 chars after trim), `issueDescription` (≤ 100,000 chars).
  - `WorkflowStateCategory = "backlog" | "unstarted" | "started" | "completed" | "canceled"`; `DEFAULT_WORKFLOW_STATES`: Backlog/backlog, Todo/unstarted, In Progress/started, Done/completed, Canceled/canceled.

- [ ] **Step 1: Write the failing tests:** role matrix as `it.each` over all 20 (role, action) pairs; `canSeeProject` for each role × visibility × membership; `formatIssueKey("WEB", 123) === "WEB-123"`; `isValidProjectKey` accepts `WEB`, `A1`, rejects `web`, `W`, `1AB`, `ABCDEFGHIJK`; `issueTitle.parse("  ")` throws.
- [ ] **Step 2:** Run `pnpm test --project domain` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(domain): entities, roles, issue keys, validation`.

### Task 1.2: Sync protocol types

**Files:**
- Create: `packages/sync/src/{protocol.ts,budgets.ts,constants.ts,objects.ts}`; Modify: `packages/sync/package.json` (add `zod` and `@filigree/domain`), `packages/sync/src/index.ts` (re-export every module)
- Test: `packages/sync/src/protocol.test.ts`

**Interfaces:**
- Produces:
  ```ts
  type TxId = string;          // UUIDv7, made by the client
  type SyncId = number;        // strictly increasing per sync object
  type ObjectName = string;    // objects.ts; the sync object a change, cursor or socket belongs to
  type Actor = { userId: string; via: string | null }; // via = agent client name (Phase 3)
  type Op =
    | { kind: "issue.create"; issueId: string; projectId: string; title: string; description?: string; stateId?: string; assigneeId?: string | null }
    | { kind: "issue.update"; issueId: string; patch: IssuePatch };
  type Transaction = { id: TxId; projectId: string | null; ops: Op[] };  // 1–50 ops; projectId = the scope (null = workspace)
  type EntityName = "project" | "issue" | "member" | "workflow_state" | "project_member";
  // Entity identity (entityId, and the snapshot page key in 1.8): `id` for project, issue, workflow_state;
  // `userId` for member; for project_member the composite string `${projectId}\u0000${userId}`.
  // Change.projectId is the row's `project_id`; for a `project` change its own `id`; for a `member` change `null`.
  type Change = { syncId: SyncId; txId: TxId; actor: Actor; entity: EntityName; entityId: string;
                  projectId: string | null; action: "insert" | "update" | "delete";
                  data: Record<string, unknown> };      // domain entity fields (1.1, camelCase); insert: full row; update: changed fields only
  type ClientMessage =
    | { t: "hello"; v: number; object: ObjectName; lastSyncId: SyncId }   // v = PROTOCOL_VERSION
    | { t: "pull"; after: SyncId }
    | { t: "tx"; tx: Transaction };
  type RejectCode = "forbidden" | "invalid" | "not_found" | "conflict" | "rate_limited" | "internal";  // internal: the server failed unexpectedly (1.7); permanent
  type ServerMessage =
    | { t: "changes"; changes: Change[]; more: boolean; upTo?: SyncId }   // upTo: catch-up batches only (1.7)
    | { t: "ack"; txId: TxId; syncId: SyncId; created?: { issueId: string; key: string }[] }
    | { t: "reject"; txId: TxId; code: RejectCode; message: string }
    | { t: "resnapshot" }
    | { t: "caught-up"; syncId: SyncId }
    | { t: "visibility"; projectIds: string[] };   // the full set of projects this socket can see in this object (1.7)
  type AckMessage = Extract<ServerMessage, { t: "ack" }>;
  type ChangesMessage = Extract<ServerMessage, { t: "changes" }>;
  type SnapshotPage = { object: ObjectName | null; syncId: SyncId | null; entities: { entity: EntityName; rows: Record<string, unknown>[] }[];
                        nextCursor: string | null };   // Zod schema `snapshotPage`; the 1.8 response; rows are domain entity shapes
  parseClientMessage(raw: string): ClientMessage   // throws ZodError on bad input, and on a frame over TX_MAX_BYTES
  parseServerMessage(raw: string): ServerMessage
  ```
  Derive every message type with `z.infer` from its Zod schema (with `exactOptionalPropertyTypes`, hand-written types with `upTo?` or `created?` fail typecheck against parsed values).
  `constants.ts` exports (decision 0002) `SNAPSHOT_PAGE_SIZE = 250`, `CATCHUP_BATCH = 250`, `CATCHUP_MAX = 5_500`, and the byte cap on one outgoing `changes` message, `CHANGES_MAX_BYTES = 200_000` of serialised JSON (decision 0002's ~200 KB; it stays far under the 900,000-byte frame cap of decision 0001, above which frames can fail on hibernated Durable Object WebSockets). Also `TX_MAX_BYTES = 800_000`, the cap on one incoming client frame (UTF-8 bytes; `parseClientMessage` rejects a larger frame, and 1.11's `mutate` throws above it), and the keep-alive strings `KEEPALIVE_PING` and `KEEPALIVE_PONG` (1.7 and 1.11 must match them byte for byte) with a provisional `KEEPALIVE_MS = 60_000` and a comment pointing at Task 1.9 Step 4, which measures the real interval. **Protocol version** (final Phase 1 review): `PROTOCOL_VERSION = 1`, sent as `hello.v` (the schema accepts only the current value) and in the snapshot request header `PROTOCOL_HEADER = "x-filigree-protocol"`; bump it with any change a client still running the previous bundle would fail to parse (Task 2.1's new entities and op kinds are the first). `CLOSE_UPDATE_REQUIRED = 4426` (after HTTP 426) is documented next to the other close codes (1007, 4401, 4403). `isOutdatedHello(raw)` tells a frame that failed `parseClientMessage` apart when it is a `hello` whose `v` is missing or other, judged before its remaining fields (a later version may reshape them); it ignores frames over 4 KB.
  `budgets.ts` exports (decision 0003, Task 1.6 column) `ROWS_WRITTEN_BUDGET: Record<Op["kind"], number> = { "issue.create": 9, "issue.update": 6 }` — the maximum `rowsWritten` of a one-op transaction, where `issue.update` means a one-field patch — and `ISSUE_UPDATE_ALL_FIELDS_BUDGET = 6`, for an `issue.update` whose patch sets every field. Tasks 2.1, 3.4 and 3.8 raise both as their schema lands.
  `objects.ts` exports `workspaceObjectName(workspaceId): ObjectName` (= `workspaceId`), `projectObjectName(workspaceId, projectId): ObjectName` (Phase 4: `` `${workspaceId}:${projectId}` ``) and `OP_SCOPE: Record<Op["kind"], "project" | "workspace">` (decision 0004 rule 5: `issue.*` except `issue.move`, `comment.*`, `attachment.*` are project scope; `member.*`, `project.*`, `label.*`, `savedSearch.*`, `notification.markRead`, `issue.move` are workspace scope).
- Later tasks extend `Op` and `EntityName` (and `OP_SCOPE`, whose `Record` type forces every new kind to be scoped); each extension adds its schema here with a round-trip test. Task 4.3 adds the temporary `RejectCode` `moved`.
- **Ids the client chooses must be UUIDs** (final Phase 1 review): `transaction.id` and `issue.create.issueId` are checked with `z.uuid()`, so `parseClientMessage` and the `submit` RPC's parse refuse anything else (the socket closes 1007; `submit` answers `invalid`). Such an id becomes a row key and so a snapshot cursor's `afterId`; one long id would push the cursor URL past the edge's 16 KB limit and stop every snapshot that crosses its row. Every later client-chosen id (labels, comments, Task 2.1) uses the same check. Ids the server echoes (`ack`, `reject`, `Change.txId`) stay `min(1)`: the object's own changes use `init:<workspaceId>`. The dev seed's row keys are capped at 200 characters, like the dev session's user id.

- [ ] **Step 1: Write the failing tests:** round-trip every `ClientMessage`/`ServerMessage` variant (including `visibility`) through `JSON.stringify` → `parse*`; round-trip a `SnapshotPage` (first page and a later page) through `snapshotPage`; `parseClientMessage` rejects a frame over `TX_MAX_BYTES`; it rejects a `tx` with 0 ops, with 51 ops, with an `issue.update` whose `patch` is empty, and unknown `t`; it rejects a `tx` whose `issue.create.projectId` differs from `tx.projectId`, and one that puts a project-scope op in a transaction with `projectId: null`; it rejects a transaction id or `issue.create.issueId` that is not a UUID (an 800 KB id included) and accepts a UUIDv7; it rejects a `hello` without the current `v`, and `isOutdatedHello` recognises it. (Phase 1 has no workspace-scope op kind, so the reverse case is tested in Task 2.1.)
- [ ] **Step 2:** Run `pnpm test --project sync` → FAIL.
- [ ] **Step 3:** Implement with Zod discriminated unions; reuse `issueTitle`/`issueDescription` from `@filigree/domain`.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(sync): transaction, change and message protocol`.

### Task 1.3: Central D1 schema

**Files:**
- Create: `apps/worker/src/db/schema.ts`, `apps/worker/drizzle.config.ts`, `apps/worker/migrations/0000_init.sql` (generated); Modify: `apps/worker/package.json` (add `drizzle-orm` `0.45.4` and `drizzle-kit` `0.31.11`, the versions the spike pinned)
- Test: `apps/worker/test/d1-schema.test.ts`

**Interfaces:**
- Produces: Drizzle tables — our own sign-in tables (decision 0005):
  - `user(id, name, email UNIQUE, email_verified, image, created_at, updated_at)`
  - `account(id, user_id, provider_id, account_id, created_at, UNIQUE(provider_id, account_id))` — every callback looks an account up by that pair
  - `session(id, token_hash UNIQUE, user_id, expires_at, created_at)`
  - no `verification` table: OAuth state and the PKCE verifier live in a short-lived HttpOnly cookie (1.4)
  - no stored provider tokens: Filigree needs only the identity

  plus `workspaces(id TEXT PK, name TEXT, slug TEXT UNIQUE, created_by TEXT, created_at INTEGER)` and `workspace_memberships(workspace_id, user_id, PRIMARY KEY(workspace_id, user_id))` — a directory only; roles live in the workspace object. `db(env): DrizzleD1Database<typeof schema>`.

- [ ] **Step 1: Write the failing test:** after migrations, insert a workspace and a membership via Drizzle; a duplicate `slug` insert throws; a duplicate `(provider_id, account_id)` account insert throws.
- [ ] **Step 2:** Run `pnpm test --project worker -t "d1 schema"` → FAIL.
- [ ] **Step 3:** Write schema; `drizzle-kit generate --name init` into `migrations/` (gives `0000_init.sql`); CI already applies migrations at deploy (Task 0.4).
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(worker): central D1 schema for accounts and workspace directory`.

### Task 1.4: Sign-in and session middleware

**Decision 0005:** Better Auth failed the 10 ms CPU rule. The user approved the fallback on 2026-12-12: our own code for users, accounts, sessions and linking. The spike used Arctic for the OAuth clients; Arctic and `@oslojs/*` (except `encoding`) were deprecated upstream on 2026-07-29, so the user ruled on 2026-12-12 to write the two authorization-code flows ourselves with WebCrypto and `fetch`, making the same requests. `spikes/auth/src/raw-auth.ts` is the measured shape (warm real-provider callbacks 4 to 8 ms, session read p50 1 ms, sign-out 1 ms); keep to it.

**Files:**
- Create: `apps/worker/src/auth/{providers.ts,oauth.ts,session.ts,origin.ts}`, `apps/worker/src/routes/me.ts`; Modify: `apps/worker/src/env.ts`, `apps/worker/src/app.ts` (mount the routes and the origin middleware). No new dependency.
- Test: `apps/worker/test/{auth.test.ts,linking.test.ts,oauth-mock.ts,helpers.ts}` (`oauth-mock.ts` ported from `spikes/auth/test/oauth-mock.ts` and `spikes/auth/src/mock-idp.ts`). Worker tests send requests with `exports.default.fetch` from `cloudflare:workers`, as `apps/worker/test/health.test.ts` does, not `SELF`.

**Dispatch:** an implementer runs Steps 1–5 only. Steps 6–8 are a **controller checkpoint run after Task 1.9 lands**; it blocks Gate 1, not Tasks 1.5–1.12.

**Interfaces:**
- Consumes: the 1.3 tables. The callback and `validateSession` use `env.DB` prepared statements directly, as measured; Drizzle is not on these paths.
- Produces:
  - `Env` gets `GOOGLE_CLIENT_ID?`, `GOOGLE_CLIENT_SECRET?`, `GITHUB_CLIENT_ID?`, `GITHUB_CLIENT_SECRET?`, `ALLOWED_EMAIL_DOMAINS?` and `ALLOWED_EMAILS?`, all `string`.
  - `auth/providers.ts`: the two authorization-code flows, WebCrypto and `fetch` only (no OAuth library: Arctic was deprecated upstream on 2026-07-29). `randomToken()` (32 random bytes, base64url, for the state and the PKCE verifier), `s256(verifier)`, `googleAuthorizationUrl`, `githubAuthorizationUrl`, `decodeJwtPayload`, `googleIdentity` and `githubIdentity`. Token requests are form POSTs with the client credentials in HTTP Basic auth, `Accept: application/json`, `code` and `redirect_uri` (plus `code_verifier` for Google); a non-200 answer, a body that is not a JSON object, or one carrying `error` (GitHub answers a bad code with 200 and `error`) is a failed exchange. GitHub API calls send `User-Agent` and `Accept: application/vnd.github+json`.
  - `auth/oauth.ts`: a provider is configured when both its client ID and secret are set. Redirect URI `<request origin>/api/auth/callback/<provider>`. Google: scopes `openid email profile`, with PKCE S256. GitHub: scope `user:email`.
  - **`prompt=select_account` on both providers' authorization URLs.** Without it, someone who signs out of Filigree on a shared machine and clicks "Sign in with GitHub" is signed straight back in to the previous GitHub account.
  - **Provider routes are constrained** to `:provider{google|github}`, so `/api/auth/providers` and `/api/auth/sign-out` never match them, whatever the registration order. A known but unconfigured provider → 404.
  - `GET /api/auth/:provider{google|github}` (start): a new state, plus a PKCE verifier for Google, in the cookie `__Host-filigree_oauth` (`HttpOnly`, `Secure`, `SameSite=Lax`, `Path=/`, 10 minutes) holding the provider, the state and the verifier; then 302 to the provider.
  - `GET /api/auth/callback/:provider{google|github}`, in this order:
    1. **state check**: the cookie and the query's `state` must both be present and non-empty, the states must be equal, and the cookie's provider must equal `:provider`; otherwise `state_mismatch`;
    2. the code exchange (`googleIdentity` / `githubIdentity`). A provider `error` in the query, a missing `code`, or a failed exchange (the token request fails, a wrong PKCE verifier, or GitHub's `/user` or `/user/emails` fails) → `oauth_failed`;
    3. the identity:
       - **Google**: the id_token from the token response, its payload decoded as base64url JSON by `decodeJwtPayload`. It came straight from Google's token endpoint over TLS, so **no JWKS fetch** and no signature check (OIDC Core 3.1.3.7, step 6). Still check, with no network call, that `iss` is `https://accounts.google.com` or `accounts.google.com`, `aud` equals `GOOGLE_CLIENT_ID`, and `exp` is in the future; otherwise `invalid_id_token`. A missing or malformed id_token, or one without a `sub` or `email` claim, is also `invalid_id_token`.
       - **GitHub**: `/user` and `/user/emails` fetched in parallel. Use the **primary** email and its `verified` flag only, with no fallback to another address. With no primary, or an unverified one, the identity's email counts as unverified, so rule 3 gives `email_not_verified` (rule 1 still signs an existing account in). The allowlist also sees only the primary: a primary outside the list fails closed, even if another verified address is on it.
    4. **one D1 read**: one statement that finds the account by `(provider_id, account_id)` or the user by email. When the state cookie carries an invite token (Task 2.2), the invite lookup joins it as a second SELECT in one `DB.batch`, so it is still one read;
    5. the linking rule (below);
    6. **one `DB.batch` write**: the account and the user when new, plus the session (Task 2.2 adds the invite's sign-up count);
    7. set the session cookie and 302 to `/` (Task 2.2: to the invite page).

    **The state cookie is cleared on every outcome**, success and every error.
  - **Email normalisation** (controller ruling 2026-12-12, fix round 1). One normaliser, `normaliseEmail` in `auth/oauth.ts`, is used before the lookup, before storing and for the allowlist (the email and each `ALLOWED_EMAILS` entry), so one address is one user. The email is trimmed; the domain is the part after `lastIndexOf("@")`, normalised to its ASCII (punycode) form with `new URL("http://" + domain).hostname`, so an IDN matches and is stored as its punycode form; each `ALLOWED_EMAIL_DOMAINS` entry gets the same domain normalisation. The local part is **ASCII-only lowercased** (`A`–`Z` → `a`–`z`) and not otherwise folded. Never full Unicode `toLowerCase()`: it maps U+212A KELVIN SIGN to ASCII `k`, so `Kate@example.com` would link onto `kate@example.com`. A domain containing whitespace or any of `/ \ ? # @ : % [ ]` does not normalise (the email counts as unverified; an allowlist entry never matches).
  - **The linking rule:**
    1. an existing `(provider, account_id)` signs in;
    2. a user with the same email gets the new account only when **both** the provider and the local row say the email is verified; otherwise `account_not_linked`;
    3. a new user is created **only** when the provider says the email is verified; otherwise `email_not_verified`. This stops an unverified GitHub email from claiming an address first and locking its owner out. When a sign-up allowlist is set (below), the verified email must also be on it; otherwise `signup_not_allowed`.
  - **Sign-up allowlist** (user ruling 2026-12-12). Two optional Worker vars, `ALLOWED_EMAIL_DOMAINS` and `ALLOWED_EMAILS`, each comma-separated; entries are trimmed, normalised as above (so compared ASCII-case-insensitively), and empty entries are ignored.
    - Both unset or empty → sign-up is open.
    - Otherwise a new user is admitted when the provider-verified email is in `ALLOWED_EMAILS`, or its domain equals an entry of `ALLOWED_EMAIL_DOMAINS` exactly (a subdomain matches only if it is listed itself).
    - Checked **only at rule 3**, when a new user would be created. Rules 1 and 2 (signing in as an existing user, linking a new provider to one) are never blocked.
    - `signUpAllowed(env, email): boolean` in `auth/oauth.ts`. Task 2.2 adds a valid invite as a bypass.
  - **Errors** (`state_mismatch`, `oauth_failed`, `invalid_id_token`, `account_not_linked`, `email_not_verified`, `signup_not_allowed`, and `sign_in_failed` for any write-batch failure, e.g. two first sign-ups racing on the unique email) get a small friendly HTML page, not a bare code: status 400, a link back to sign-in, and the code in a `data-error` attribute on the page's root element (tests read it from there).
    - For `account_not_linked` and `email_not_verified` the page says "Verify your primary email on GitHub, or sign in with Google." (Under rule 3 every local row is verified, so both codes come from an unverified provider email.)
    - For `signup_not_allowed` it says "Sign-up on this Filigree is limited. Ask a workspace admin for an invite link." It never shows the allowlist.
  - `auth/session.ts`:
    - `createSession(db: D1Database, userId: string, now: number): Promise<{ statement: D1PreparedStatement; token: string; expiresAt: number }>`. The token is 32 random bytes, base64url. The statement inserts only its SHA-256, as `token_hash`, and goes into the callback's batch. A session expires 7 days after sign-in, with no sliding renewal, so reading a session never writes. Expired rows are deleted by Task 4.2's daily cron.
    - `createDevSession(db: D1Database, userId: string): Promise<{ token: string }>`: inserts a verified user (`email_verified = 1`, email `<userId>@dev.invalid`, since `user.email` is UNIQUE NOT NULL) if missing, and a session row through `createSession`. The one implementation of "verified user + hashed session" for the test helper `signIn` and Task 1.9's `POST /api/dev/session`.
    - `validateSession(db: D1Database, token: string): Promise<{ user: SessionUser; expiresAt: number } | null>`: one query joining `session` and `user` on `token_hash`, unexpired rows only.
    - Hono middleware `requireSession: MiddlewareHandler<{ Bindings: Env; Variables: { user: SessionUser; sessionExpiresAt: number } }>` → 401 JSON `{ error: "unauthenticated" }` without a valid session.
    - The session cookie is `__Host-filigree_session`: `HttpOnly`, `Secure`, `SameSite=Lax`, `Path=/`, `Max-Age` 7 days. **No IP address or user agent is stored** on sessions.
  - **CSRF:** our own small middleware on `/api/*` (`auth/origin.ts`), not `hono/csrf`, which checks only form-type or bodyless requests and so misses a JSON POST. Any request other than `GET` and `HEAD` whose `Origin` is missing, or differs from the request's own origin, → 403 JSON `{ error: "forbidden_origin" }`. It runs before every `/api/*` route, including Task 1.8's dev-endpoint guard, so a non-GET `/api/dev/*` call without `Origin` gets 403, not the guard's 404. Scripts and test helpers that send non-GET requests (`tools/seed/src/load.ts`, `load-staging.ts`, `fixtures.ts`, worker tests) send `Origin` set to the target's origin.
  - `POST /api/auth/sign-out` → deletes the caller's session row, clears the cookie, 200 `{ ok: true }`.
  - `GET /api/auth/providers` → `{ providers: ("google" | "github")[] }` (the sign-in page shows whichever are set up).
  - `GET /api/me` → `{ user: { id, name, email, image }, workspaces: { id, name, slug }[] }`, with `Cache-Control: private, no-store`.
  - Test helper `signIn(userId)` in `test/helpers.ts`: calls `createDevSession` and returns `{ cookie }`, the `Cookie` header value `__Host-filigree_session=<token>` (unlike Task 1.9's `POST /api/dev/session`, which returns the token only).

- [ ] **Step 1: Write the failing tests.** Google and GitHub are mocked by replacing `globalThis.fetch` in the test isolate (`oauth-mock.ts`), so our code exchange and GitHub's `/user` and `/user/emails` calls run unchanged; only the network answers are fake. `oauth-mock.ts` is adapted to our routes: `oauthSignIn` starts at `GET /api/auth/:provider`, and reads a refusal's code from the error page's `data-error` attribute (the spike read it from a redirect). The mock token endpoints check what a real one checks: both check the client ID and secret and the `redirect_uri`; Google's recomputes S256 of the posted `code_verifier` and compares it with the `code_challenge` from the authorization URL; GitHub's answers form-encoded without `Accept: application/json`, and its API refuses a request without `User-Agent`.
  - In `auth.test.ts`, `describe("auth")`:
    - `GET /api/me` without cookie → 401; with `signIn()` cookie → 200 and `workspaces: []`; expired session row → 401;
    - `/api/auth/providers` lists only providers whose secrets exist in the test env;
    - `sign-out deletes the session row` — then `GET /api/me` with the same cookie → 401;
    - `sign-out with foreign Origin → 403` — and the session row stays;
    - `JSON POST with foreign Origin → 403` — a `content-type: application/json` POST to an `/api/*` route with a foreign `Origin`, and one with no `Origin`, each → 403; the same request with the own origin passes the check;
    - `session stores only the token's hash` — no `session` column holds the cookie value;
    - `authorization URL asks for the account picker` — `GET /api/auth/google` and `GET /api/auth/github` each → 302 whose `Location` has `prompt=select_account`, plus the HttpOnly `__Host-filigree_oauth` cookie;
    - `callback with a mismatched state is refused` — states differ, no state cookie, no `state` in the query, a cookie made for the other provider (both directions), and an empty state on both sides. Each → `state_mismatch`, no session row, and the state cookie is cleared;
    - `Google id_token with a wrong iss, aud or exp is refused` — `invalid_id_token`, no session row;
    - `Google id_token missing, malformed or without sub or email is refused` — `invalid_id_token`, no session row;
    - `provider error or failed code exchange shows oauth_failed` — `?error=access_denied`, no `code`, and a token endpoint answering 400: each → `oauth_failed`, no session row, and the state cookie is cleared;
    - `a wrong PKCE verifier shows oauth_failed` — the state cookie's verifier replaced; the mock token endpoint's S256 check refuses it;
    - `GitHub token error, or /user or /user/emails failing, shows oauth_failed` — no session row, no `user` row;
    - `a successful sign-in sets the session cookie and clears the state cookie` — Google and GitHub: the session `Set-Cookie` has `HttpOnly`, `Secure`, `SameSite=Lax`, `Path=/`, `Max-Age=604800`;
    - `callback does one D1 read and one batched write` — with a `DB` wrapper that counts calls, a returning user, a new user and a new link each make 1 read (one `first`/`all`, or one `batch` of SELECTs only) and 1 write `batch`. Task 2.2 adds the invite case.
  - In `linking.test.ts`, ported from `spikes/auth/test/linking.test.ts`, `describe("linking")`:
    - `Google then GitHub with the same verified email link to one user` — one user, accounts `github, google`; both sessions resolve to that user;
    - `GitHub then Google with the same verified email link to one user`;
    - `email case does not split a user` — Google with `Ann@Example.COM`, then GitHub with ` ann@example.com ` → one user, stored as `ann@example.com`;
    - `Kelvin sign does not link to an ASCII address` — a verified `Kate@example.com` (U+212A) neither links to `kate@example.com` (it gets a separate user) nor passes an `ALLOWED_EMAILS` entry for `kate@…`;
    - `IDN email is stored in punycode form` — `di@bücher.example` then `di@xn--bcher-kva.example` → one user, stored as `di@xn--bcher-kva.example`;
    - `unverified GitHub email does not link to an existing Google user` — `account_not_linked`, no session, no new user, and the user keeps only `google`;
    - `unverified GitHub email with a new address creates no user` — `email_not_verified`, the friendly page, no `user` row;
    - `GitHub uses only the primary email` — no primary, or an unverified primary next to a verified secondary → `email_not_verified`, no `user` row.
  - CVE-2026-53516 (GHSA-g38m-r43w-p2q7), in the same file:
    - `verified Google sign-in does not link onto an unverified local user` — the advisory's setup. Insert a `user` row with `email_verified = 0` directly (our code never creates one). Then the victim's verified Google sign-in → `account_not_linked`; no `google` account on that row, and `email_verified` stays 0;
    - `an unverified GitHub email cannot claim an address; the owner then signs in with Google` — the attacker's GitHub sign-in gets `email_not_verified` and no row; the owner's Google sign-in creates the user; a later verified GitHub sign-in links to it.
  - Not ported: the spike's Better Auth assertions (`emailAndPassword`, `trustedProviders`, `socialProviders`) and its two `requireLocalEmailVerified: false` controls, which toggle a Better Auth option our code does not have.
  - In `linking.test.ts`, `describe("allowlist")`; each test passes its vars in the env given to `app.fetch`:
    - `unset allowlist leaves sign-up open` — both vars unset, and both set to `""`: a new verified user is created;
    - `allowlist refuses a new user outside the list` — `signup_not_allowed`, the friendly page, no `user` row, and the page does not contain the listed domains or emails;
    - `allowlist admits a listed domain and a listed email` — `ALLOWED_EMAIL_DOMAINS=" Example.com ,"` admits `ann@example.com`; `ALLOWED_EMAILS` admits `bo@other.org`;
    - `allowlist never blocks an existing user or linking` — a user created before the allowlist was set signs in again, and links a new provider with the same verified email, while their email is outside the list;
    - `subdomain does not match unless listed` — `example.com` refuses `cy@eu.example.com`; listing `eu.example.com` admits it;
    - `IDN domain matches its punycode form` — `bücher.example` admits `ida@xn--bcher-kva.example`, and `xn--bcher-kva.example` admits `idb@bücher.example` (two addresses, so each is a sign-up);
    - `GitHub primary outside the allowlist fails closed` — a verified secondary on the list does not admit a primary that is not.
- [ ] **Step 2:** Run `pnpm test --project worker -t "auth|linking|allowlist"` → FAIL.
- [ ] **Step 3:** Implement. **Keep the callback to the measured shape** (decision 0005 condition): one D1 read and one batched write, and no per-sign-in JWKS fetch or other extra round trip. The only outbound requests are the provider's own: Google's token request; GitHub's token request, then `/user` and `/user/emails`.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(worker): Google and GitHub sign-in with Arctic and D1 sessions` (the first version; fix round 1, `fix(worker): own OAuth code instead of Arctic; ASCII email normalisation`, replaced Arctic with `auth/providers.ts`).
- [ ] **Step 6 (controller checkpoint, after Task 1.9 lands):** Delete the unused secret from staging: `wrangler secret delete BETTER_AUTH_SECRET --env staging`. Session tokens are hashed, not signed, so nothing needs it.
- [ ] **Step 7: Real-provider check (controller checkpoint with the user, on staging, after Task 1.9 lands; decision 0005 condition).** The user signs in with Google ×3 and GitHub ×3, signing out in between. Read each callback's `cpuTime` from Task 1.9's Tail Worker, plus a **temporary** log line per request with an isolate id and its request number in that isolate, deployed by hand from a branch (`wrangler deploy --env staging`; CI deploys only `main`, so this never goes to `main`). Redeploy `main` after the check. Pass = every **warm** callback (not one of its isolate's first 3 requests) < 10 ms.
- [ ] **Step 8 (controller checkpoint):** If any warm callback is ≥ 10 ms, **stop** and return to the user with decision 0005's levers: move the token exchange's user creation off the callback; accept rare cold overruns explicitly; or the Paid plan. The checkpoint, and so Gate 1, is not passed until the user rules; Tasks 1.5–1.12 go on meanwhile.

### Task 1.5: Workspace object schema and self-migration

**Files:**
- Create: `apps/worker/src/workspace/{schema.ts,migrate.ts}`; Modify: `apps/worker/src/workspace/object.ts`
- Test: `apps/worker/test/workspace-migrate.test.ts`

**Interfaces:**
- Produces:
  - `type Migration = { version: number; up: (sql: SqlStorage) => void }`
  - `migrate(storage: DurableObjectStorage, migrations: readonly Migration[]): { from: number; to: number }` — reads `PRAGMA user_version`, then runs **all** pending migrations plus the `user_version` write inside **one** `storage.transactionSync`, so a failure leaves the version and every table unchanged. Called from the `WorkspaceObject` constructor inside `ctx.blockConcurrencyWhile`. Check first that `PRAGMA user_version` is allowed in Durable Object SQLite; if it is not, keep the version in `meta` (a missing `meta` table = version 0).
  - `WORKSPACE_MIGRATIONS` v1 tables (shapes from decisions 0003 and 0004):
    - `projects(id TEXT PK, key TEXT UNIQUE, name TEXT, visibility TEXT, created_at INTEGER, archived_at INTEGER)` — workspace table; the issue counter lives in `counters`
    - `project_members(project_id, user_id, PK(project_id,user_id))`
    - `members(user_id TEXT PK, role TEXT, name TEXT, image TEXT, joined_at INTEGER)`
    - `workflow_states(id TEXT PK, project_id TEXT NOT NULL, name TEXT, category TEXT, position REAL)`
    - `issues(id TEXT PK, project_id TEXT NOT NULL, number INTEGER, title TEXT, description TEXT, state_id TEXT, assignee_id TEXT, creator_id TEXT, created_at INTEGER, updated_at INTEGER, UNIQUE(project_id, number))`
    - indexes `issues(project_id, state_id, assignee_id)`, `issues(assignee_id, state_id)`, `issues(updated_at)` — keep all three (decision 0003)
    - `counters(project_id TEXT NOT NULL PRIMARY KEY, issue_counter INTEGER NOT NULL) WITHOUT ROWID` — one row per project, not synced
    - `sync_log(sync_id INTEGER PRIMARY KEY, tx_id TEXT, actor TEXT, entity TEXT, entity_id TEXT, project_id TEXT, action TEXT, data TEXT, created_at INTEGER)` — **no `AUTOINCREMENT`** (it writes a `sqlite_sequence` row per change); `sync_id` keeps increasing because Task 4.2 never deletes the newest row
    - `applied_tx(tx_id TEXT PRIMARY KEY, project_id TEXT, sync_id INTEGER, result TEXT, created_at INTEGER) WITHOUT ROWID` — `project_id` is the transaction's scope (`null` = workspace)
    - `meta(key TEXT PK, value TEXT)` holding `workspace_id`, `pruned_floor` (default `0`), `role` (`"workspace"`; Task 4.3 adds `"project"`). `role` and `workspace_id` are written by `init` (1.6), not by migration v1: Task 4.3 reruns the same migrations for project objects.
  - `TABLE_PLACEMENT` (decision 0004 rule 1): `projects`, `project_members`, `members` → `"workspace"`; `workflow_states`, `issues`, `counters` → `"project"`; `sync_log`, `applied_tx`, `meta` → `"object"`.

- [ ] **Step 1: Write the failing tests** (via `runInDurableObject`): fresh object → `user_version === WORKSPACE_MIGRATIONS.at(-1).version` and all tables exist; an object at v1 with 3 issues, then `migrate` with an extra test-only v2 (`ALTER TABLE issues ADD COLUMN x`) → `{from:1,to:2}`, 3 issues kept; `a migration that throws leaves user_version unchanged` — two pending migrations, the second throwing → `user_version` and the tables are as before the first; `every table is placed and project tables carry project_id` — every table in `sqlite_master` (except `sqlite_*`, `_cf_%` such as the object's internal `_cf_KV`, and FTS5 shadow tables) is in `TABLE_PLACEMENT`, and every `"project"` table has `project_id TEXT NOT NULL`. FTS5 virtual tables are exempt from the `project_id` column check; they are placed by their content table (Task 3.4's `issues_fts` → `"project"`).
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(worker): workspace SQLite schema with self-migration`.

### Task 1.6: Applying transactions

**Files:**
- Create: `apps/worker/src/workspace/{apply.ts,rows.ts}`; Modify: `object.ts`
- Test: `apps/worker/test/apply.test.ts`

**Interfaces:**
- Consumes: `can`, `canSeeProject`, `formatIssueKey`, domain entity types (1.1); `Transaction`, `Change`, `EntityName`, `OP_SCOPE`, `ROWS_WRITTEN_BUDGET`, `ISSUE_UPDATE_ALL_FIELDS_BUDGET` (1.2); schema and `TABLE_PLACEMENT` (1.5).
- Produces:
  - `rows.ts`: the one column ↔ field mapping (both directions) for every `EntityName`, between the 1.5 columns (snake_case) and the 1.1 domain entity fields (camelCase). Used by apply (`sync_log.data` is stored already mapped, so catch-up does no per-row mapping), by 1.8's snapshot, and by the rule-9 rebuild test below.
  - `type MirrorRow = { table: "members" | "projects" | "project_members" | "labels"; userId?: string; projectId?: string }`.
  - `applyTransaction(storage: DurableObjectStorage, actor: Actor, tx: Transaction, now: number, onMirrorChanged: (rows: MirrorRow[]) => void = () => {}): ApplyResult` where `ApplyResult = { ok: true; syncId: SyncId; changes: Change[]; created: { issueId: string; key: string }[]; rowsWritten: number; replay: boolean } | { ok: false; code: RejectCode; message: string }`.
  - Order inside one `transactionSync`: (1) if `applied_tx` has `tx.id` → return stored result with `replay: true` and **no** new changes; (2) load actor's member row → `forbidden` if missing; (3) `tx.projectId === null` → `invalid` ("no workspace-scope ops yet"); per op, check `can(role, "issue.write")` and `canSeeProject` → `forbidden`; check the scope (decision 0004 rule 5): an op whose `OP_SCOPE` differs from the transaction's → `invalid`; in a **project-scope** transaction only, an op whose target entity exists in a project other than `tx.projectId` → `invalid` (an unknown entity is still `not_found`; workspace-scope transactions skip this check, so Task 3.10's `issue.move` is not rejected); a `stateId` (in `issue.create` or a patch) must be a `workflow_states` row with the issue's `project_id`, read by key, else `invalid`; an `assigneeId` must be `null` or a `members` row, else `invalid`; (4) `issue.create`: an `issueId` that already exists → `conflict` (the only Phase 1 producer of that code; 1.11 treats it as permanent); increment `counters.issue_counter` for the project (keep the counter row: `max(number) + 1` would reuse a purged issue's key after Task 4.2 purges the trash), insert issue with `number`, default state = first `unstarted` state; (5) `issue.update`: write only fields present in `patch`, set `updated_at`; (6) append one `sync_log` row per changed entity, `data` mapped through `rows.ts` (an update's `data` = the patched fields plus `updatedAt`); (7) insert `applied_tx` with `project_id = tx.projectId`. Any reject rolls the whole transaction back.
  - Project-scope and workspace-scope ops are applied by separate functions in `apply.ts` (decision 0004 rule 6). Project-scope code reads `members`, `projects`, `project_members` only by key and never writes them. Phase 1 has no workspace-scope op kind, so it has only the project-scope function; Task 2.1 adds the workspace-scope one, which calls `onMirrorChanged(rows)` whenever it wrote a mirrored table. The hook defaults to a no-op; 1.7 implements it on `WorkspaceObject` and passes it in.
  - `WorkspaceObject.submit(actor: Actor, tx: Transaction): Promise<ApplyResult>` (RPC; also used by MCP in Phase 3; 1.7 routes it through the hub's apply-then-broadcast path).
  - `WorkspaceObject.init(opts: { workspaceId: string; owner: { userId, name, image }; firstProject: { key: string; name: string } }): Promise<void>` — idempotent; writes `meta.workspace_id` and `meta.role = "workspace"`, inserts owner member, first project with its `counters` row, `DEFAULT_WORKFLOW_STATES`. **`init` logs its `members`, `projects` and `workflow_states` inserts in `sync_log`** (rule 9) under `txId = "init:<workspaceId>"`, `actor = { userId: <owner>, via: null }`.
  - **Rule 9 exemption:** Task 1.8's dev seed writes rows with no `sync_log` (dev data only; decision 0004's split bulk-copies rows and replays only from the copy watermark, so a split stays correct).

- [ ] **Step 1: Write the failing tests:**
  - `creates issues with sequential keys` — two creates → `WEB-1`, `WEB-2`.
  - `parallel creates get distinct keys` — `Promise.all` of 20 `submit` calls → 20 distinct keys `WEB-1..WEB-20`. (It passes by construction while `applyTransaction` stays synchronous in a single-threaded object; keep it, with a comment saying so, as a guard against an `await` creeping in between the counter read and write.)
  - `resent transaction is applied once` — same `tx.id` twice → second result `replay: true`, same `syncId`, `sync_log` count unchanged.
  - `viewer is rejected` — `{ ok:false, code:"forbidden" }` and no rows changed.
  - `a removed member's transaction is forbidden` — delete the actor's `members` row (via `runInDurableObject`), then `submit` → `forbidden`, no rows changed.
  - `a workspace-scope transaction is invalid in Phase 1` — `tx.projectId: null` → `invalid`.
  - `state from another project is invalid` — `issue.create` and `issue.update` with a `stateId` of another project → `invalid`; an `assigneeId` with no `members` row → `invalid`.
  - `create with an existing issueId is a conflict` — no rows changed.
  - `concurrent updates to different fields both survive` — update title from A, then state from B → issue has A's title and B's state; each `sync_log.data` holds only its own field plus `updatedAt`.
  - `invalid op rolls back the whole transaction` — tx `[create ok, update unknown issue]` → `not_found`, no issue created.
  - `rows written stay in budget` — one op per transaction: `issue.create`, and `issue.update` with a one-field patch for each of title, description, state and assignee, each `result.rowsWritten <= ROWS_WRITTEN_BUDGET[kind]`; plus one `issue.update` whose patch sets every field, `<= ISSUE_UPDATE_ALL_FIELDS_BUDGET`. Keep `<=`: the budgets equal the measured cost (decision 0003), so an extra index or trigger write fails the test.
  - `a transaction whose ops span two projects is invalid`.
  - `issue.create writes no workspace table` — no row of a `TABLE_PLACEMENT` `"workspace"` table changes.
  - `replaying sync_log rebuilds issues` — apply random transactions, rebuild `issues` from `sync_log` alone (mapped back to columns through `rows.ts`), keyed on (`entityId`, `projectId`) with rule 10's semantics, compare with the table (decision 0004 rule 9; from Task 3.10 on the random transactions include `issue.move`).
- [ ] **Step 2:** Run `pnpm test --project worker -t "apply"` → FAIL.
- [ ] **Step 3:** Implement; sum `cursor.rowsWritten` of every statement into `rowsWritten`.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(worker): idempotent, permission-checked transaction apply with sync log`.

### Task 1.7: WebSocket hub — connect, fan-out, catch-up

**Files:**
- Create: `apps/worker/src/workspace/{hub.ts,cross-project.ts,visibility.ts}`, `apps/worker/src/routes/sync.ts`; Modify: `object.ts`, `apps/worker/src/app.ts` (mount the route), `eslint.config.js`
- Test: `apps/worker/test/hub.test.ts`, helpers `createWorkspace` and `openSocket` in `test/helpers.ts`. Tests set membership with `runInDurableObject` plus direct D1 inserts; no test-only RPC on the `WorkspaceObject` class.

**Reference design (decision 0001):** Replicache's push/pull shape — server result always wins, contentless "poke" to trigger a pull — is the reference for this protocol. Ideas only: **no Replicache code is copied** (its licence was not verified), the same rule as for Gateweave Track. Deliberate differences: catch-up reads our `sync_log` cursor (not Replicache's row-version/CVR diff, which may exceed 10 ms on large workspaces), the first load is a paged snapshot (1.8), visibility is per project, and fan-out sends the changes themselves rather than a poke (ruling 2026-12-12: a poke would cost every client one more round trip and one more billed request per transaction).

**Interfaces:**
- Consumes: `requireSession`, `signIn` (1.4); `applyTransaction`, `MirrorRow`, the `onMirrorChanged(rows: MirrorRow[]): void` hook parameter, `init`, `submit` (1.6); `canSeeProject`, `Role` (1.1); protocol (including `visibility`, `KEEPALIVE_PING`, `KEEPALIVE_PONG`, `parseClientMessage` with its `TX_MAX_BYTES` check) and `objects.ts` (1.2).
- Produces:
  - `visibility.ts`: `visibleProjectIds(sql: SqlStorage, userId: string, role: Role): string[]`, wrapping `canSeeProject`. The one visibility computation for the socket attachment, `visibility` messages and 1.8's snapshot. (Apply checks a single project with `canSeeProject` on key reads, as rule 6 requires.)
  - Test helper `createWorkspace(owner): Promise<{ workspaceId, projectId, projectKey }>` in `test/helpers.ts`: direct D1 inserts (`workspaces`, `workspace_memberships`) plus `workspaceStub(env, workspaceId).init(...)`. 1.8 reuses it.
  - `cross-project.ts` (decision 0004 §Decision 6; runs no SQL; with one object it is a pass-through): `workspaceStub(env, workspaceId): DurableObjectStub<WorkspaceObject>`; `hostStub(env, workspaceId, object: ObjectName)` (Phase 1: throws unless `object` is the workspace object); `forEachHost<T>(env, workspaceId, fn: (stub, object: ObjectName) => Promise<T>): Promise<T[]>` (Phase 1: calls `fn` once). ESLint `no-restricted-syntax` bans `getByName` and `idFromName` outside `cross-project.ts` and `apps/worker/test/**` (rule 3).
  - Route `GET /api/w/:workspaceId/sync` (WebSocket upgrade): `Origin` must equal the request's own origin, else 403 before anything else (the 1.4 origin middleware skips GETs, and a browser sends cookies on a cross-site WebSocket upgrade); the test helper `openSocket` sends the own origin. Then `requireSession`, check `workspace_memberships` → 403; forward to `workspaceStub(env, workspaceId)` with header `x-filigree-actor: {"userId","sessionExpiresAt"}`. The Worker **sets** that header (overwriting any client-supplied one), never passes one through. The Durable Object is not publicly addressable, so the header is trusted only there.
  - In the object: an upgrade whose actor has no `members` row → 403 (the D1 row can outlive the object's member row). Otherwise `ctx.acceptWebSocket(server, [userId])`; `ws.serializeAttachment({ userId, sessionExpiresAt, visibleProjectIds: string[], role, caughtUp: boolean })` (`caughtUp` starts `false`; the attachment also records whether `hello` has arrived), `visibleProjectIds` from `visibleProjectIds(…)`. Keep-alives are answered without waking the object: `ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(KEEPALIVE_PING, KEEPALIVE_PONG))` (the browser WebSocket API cannot send protocol pings, so the keep-alive is an application message; 1.11 sends it).
  - `webSocketMessage`: a `hello` whose `v` is missing or not `PROTOCOL_VERSION` → `ws.close(CLOSE_UPDATE_REQUIRED)` (4426; `isOutdatedHello`, checked when the parse fails, so the client is told to reload rather than that its frame is broken; final Phase 1 review). Any other frame that fails `parseClientMessage` (including one over `TX_MAX_BYTES`) → `ws.close(1007)`. If `Date.now() >= sessionExpiresAt` → `ws.close(4401, "session expired")`. `hello` → first set `caughtUp = false`; then if `hello.object` is not this object, or `lastSyncId < pruned_floor`, or `lastSyncId > current` (a client "ahead" would miss changes silently), or `current - lastSyncId > CATCHUP_MAX` → `resnapshot`; else send `visibility` (the attachment's `visibleProjectIds`), then a batch with `more`; when none left, send `caught-up` and set the socket's attachment `caughtUp = true`. `pull` → next batch; `pull` before `hello` → ignored; `pull` with `after < pruned_floor` or `after > current` → `resnapshot`. **A batch is bounded by `sync_id` range, not by visible rows returned** (decision 0002): `upTo = min(after + CATCHUP_BATCH, current)`, read `sync_id > after AND sync_id <= upTo`, filter to the socket's visible projects, `more = upTo < current`; a batch may therefore carry few or no changes. A batch also stops reading once the `data` of the rows it has read (visible or not; the row that crosses the cap is included) reach `CHANGES_MAX_BYTES`; then `upTo` = the last `sync_id` read and `more = upTo < current` (a single larger change is read and sent alone). Consume the `sql.exec` cursor row by row, so the stop bounds the read and not just the message. `tx` → `applyTransaction`; on ok, broadcast `changes` to every socket whose attachment is `caughtUp` and can see each change's `projectId` (`null` = workspace-wide, everyone), **then** send `ack` to the sender; on reject send `reject` to the sender only. An error from apply that is not a reject (a bug, a constraint failure; the transaction rolls back) is caught in `commit`, logged with `console.error` and answered `reject { code: "internal" }`, for the socket and the `submit` RPC alike; without an answer the client would wait out its 10 s deadline and resend it forever (final Phase 1 review). The `submit` RPC (1.6) goes through the same serialized apply-then-broadcast path, so RPC writes (MCP, Phase 3) reach open clients.
  - **Fan-out goes only to caught-up sockets.** A socket still in catch-up gets no fan-out: a fan-out would let its client jump the cursor past ranges it has not pulled yet (losing changes), and a later catch-up batch could then overwrite newer values with stale ones. The socket receives those changes through its own continued pulls instead, because catch-up runs until `upTo` reaches `current`.
  - **Every outgoing `changes` message is split by bytes as well as count:** at most `CATCHUP_BATCH` changes and at most `CHANGES_MAX_BYTES` of serialised JSON (decisions 0001, 0002). A fan-out or batch over the cap is sent as several `changes` messages (a single change larger than the cap is sent alone in its own message); the earlier parts carry `more: true` and no `upTo`. For a catch-up batch the last part carries the batch's `upTo` and `more`; for a fan-out the last part carries `more: false` and never an `upTo`. **Every catch-up batch carries `upTo`, the upper `sync_id` bound it scanned,** and the client's next `pull.after` is `upTo`. A scanned range with no visible changes is still answered with `changes: []` and its `upTo`, so the cursor always advances. The client sends `pull` only on a message that carries `upTo` and `more: true`. Fan-out arrives only after `caught-up`, carries no `upTo`, and the client advances to the highest `syncId` it received.
  - **Apply and fan-out are serialized** (decision 0001): a transaction is applied and broadcast before the next one is admitted, so a later transaction never broadcasts before an earlier one.
  - An alarm set to the earliest `sessionExpiresAt` closes expired sockets with 4401.
  - `WorkspaceObject.onMirrorChanged(rows: MirrorRow[]): void`, the hook 1.6's `applyTransaction` takes: a `members` or `project_members` row → `refreshVisibility(row.userId)`; a `projects` row → `refreshVisibility` for every socket's user; `labels` → nothing in Phase 1. Its first caller is Task 1.8's `POST /api/dev/member`; Task 2.1's workspace-scope apply function is the next.
  - `refreshVisibility(userId)`: recomputes `visibleProjectIds` and `role` for that user's sockets and re-serializes them, carrying `caughtUp` and `sessionExpiresAt` over unchanged (resetting `caughtUp` would silently stop fan-out to a socket that has already received `caught-up`); a removed member's sockets are closed with `4403`. Each remaining socket whose visible set changed (widened or narrowed) is sent `visibility` with the new set.
  - **New-member visibility (decided, option B, user 2026-12-12).** A user who gains a project (added to a private project, a project made visible, a role upgrade; and the same while offline) has none of its existing rows: rows below the socket's cursor are never re-sent. A user who loses a project but stays a member still holds its rows. So the object tells each socket its visible set, and the client fixes the difference: `visibility` after every `hello` that is not answered with `resnapshot` (before the first catch-up batch), and from `refreshVisibility` whenever a socket's set changes. The client drops lost projects and backfills gained ones with `snapshot?projects=` (1.8, 1.10, 1.11). No new server state: the set lives in the attachment, so it survives hibernation.
  - **Measure (staging, Phase 1; recorded by Task 1.9):** whether messages answered by `setWebSocketAutoResponse` count toward the 100,000 daily Durable Object requests (decision 0004 "Not settled").

- [ ] **Step 1: Write the failing tests:**
  - `edit from A reaches B` — two sockets; A sends `tx` → B receives `changes` containing the issue; A receives `changes` then `ack`.
  - `private project changes do not reach non-members`.
  - `hello catches up from lastSyncId` — 3 txs, new socket `hello{lastSyncId: first}` → receives the later 2 changes then `caught-up`.
  - `catch-up is batched` — with `CATCHUP_BATCH` + 1 changes → first message `more: true`, `pull` returns the rest.
  - `catch-up advances past an invisible range` — `CATCHUP_BATCH` changes in a private project the socket cannot see, then 1 visible change → first message `changes: []` with `upTo` = the range end and `more: true`; `pull{after: upTo}` returns the visible change with `more: false`, and that final `upTo` equals `current`.
  - `a socket in catch-up receives no fan-out until caught-up` — B says `hello` from far back and pulls slowly; A commits a tx mid catch-up → B gets no fan-out `changes` before its `caught-up`, receives A's change through its pulls, and its cursor never passes an unpulled range; after `caught-up`, A's next tx reaches B by fan-out.
  - `refreshVisibility keeps caughtUp` — B is caught up; C is removed and B is added to a private project (each through `runInDurableObject`: write the row, then call `onMirrorChanged`) → B receives `visibility` including that project, and A's next tx still reaches B by fan-out.
  - `hello sends the visible project set` — `visibility` with exactly the socket's visible projects arrives before the first `changes`.
  - `adding B to a private project sends visibility to B's open socket` — the set now includes it; sockets whose set did not change get no `visibility`.
  - `removing B from a private project sends visibility without it and stops fan-out for it` — B stays connected; A's next tx in that project does not reach B.
  - `resnapshot when lastSyncId is below the pruned floor` — set `meta.pruned_floor = 10`, `hello{lastSyncId: 5}` → `resnapshot`.
  - `hello ahead of current gets resnapshot` — `hello{lastSyncId: current + 1}` → `resnapshot`.
  - `pull below the pruned floor gets resnapshot`.
  - `pull before hello is ignored` — no message in reply.
  - `expired session closes the socket` — `sessionExpiresAt` in the past → close code 4401 on next message.
  - `removing a member stops fan-out to their open socket` — delete B's `members` row through `runInDurableObject` and call `onMirrorChanged` (Phase 2's `member.remove` does this as an owner tx) → B closed with 4403 and receives no further `changes`.
  - `a removed member cannot reconnect` — after that removal (B's D1 membership row still exists) → B's next upgrade gets 403.
  - `non-member cannot connect` — 403, also when the request carries a forged `x-filigree-actor` naming a member.
  - `sync upgrade with foreign Origin → 403` — a member's valid session with a foreign `Origin`, and with none, → 403 and no socket; a forged `x-filigree-actor` does not change that.
  - `hello for another object gets resnapshot`.
  - `catch-up scans by sync_id range` — a member who sees 1 project in 8 gets batches with `more: true` that hold fewer than `CATCHUP_BATCH` changes, and every visible change exactly once.
  - `changes messages stay under the byte cap` — a batch of wide changes (each under the cap) over `CHANGES_MAX_BYTES` arrives as several messages, each at most `CHANGES_MAX_BYTES`; and a catch-up over 4 changes of 150 KB each needs a `pull`, and no batch carries more than two of them.
  - `a malformed or oversized frame closes the socket with 1007` — a non-JSON frame, and a `tx` frame over `TX_MAX_BYTES`.
  - `a hello with a missing or other protocol version closes the socket with 4426` — no `v`, `v` one below and one above `PROTOCOL_VERSION`, and a newer `v` with reshaped fields → close 4426 and no message sent.
  - `an unexpected apply error is answered with reject internal` — a project with no `counters` row makes `issue.create` throw → the socket gets `reject { code: "internal" }`, `submit` returns the same, nothing is written, the socket stays open.
  - `catch-up is split-equivalent` — catch-up for projects {A, B} equals the merge of catch-up for {A} and for {B} (rule 2). "Merge" = the union of changes keyed by `syncId`, compared as sets, ignoring batch and message boundaries and `upTo` (workspace-wide `projectId: null` changes appear in both halves, once in the union). Build the halves from users with different visibility, not by changing the code under test.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement with the hibernation API (`webSocketMessage`, `webSocketClose`, `ctx.getWebSockets()`); no in-memory state that hibernation would lose.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(worker): hibernating WebSocket hub with fan-out and catch-up`.

### Task 1.8: Workspace creation, snapshot and dev seed endpoints

**Files:**
- Create: `apps/worker/src/routes/{workspaces.ts,snapshot.ts,dev.ts}`, `apps/worker/src/workspace/snapshot.ts`, `tools/seed/src/load.ts`; Modify: `apps/worker/src/env.ts`, `apps/worker/src/workspace/object.ts` (the snapshot `fetch` handler and the dev seed and dev member RPCs), `apps/worker/src/app.ts` (mount the routes), `tools/seed/package.json` and root `package.json` (script `seed:load`)
- Test: `apps/worker/test/{workspaces.test.ts,snapshot.test.ts,dev.test.ts}`. Every non-GET test call sends `Origin` (1.4's origin middleware runs before the dev-endpoint guard).

**Interfaces:**
- Consumes: `WorkspaceObject.init`, `rows.ts` (1.6); `workspaceStub`, `visibleProjectIds`, `WorkspaceObject.onMirrorChanged`, test helper `createWorkspace` (1.7); `SNAPSHOT_PAGE_SIZE`, `CHANGES_MAX_BYTES`, `SnapshotPage`, `snapshotPage`, entity identity (1.2); `requireSession`, `signIn` (1.4); `isValidProjectKey` (1.1). Only the Node loader consumes `generateWorkspace` and `PRESETS` (0.5): **the Worker never imports `@filigree/seed`**.
- Produces:
  - `POST /api/workspaces` body `{ name: string; slug: string; firstProject: { key: string; name: string } }` (Zod) → 201 `{ id, slug }`; writes D1 `workspaces` + `workspace_memberships` first, then `init` (the order of 0004's invite). If `init` throws, delete those two D1 rows before answering 500, so a retry is not a 409. Slug taken → 409.
  - `GET /api/w/:workspaceId/snapshot?cursor=<opaque>&projects=<id,id,…>` → `SnapshotPage` (1.2; the object builds its responses to that type). **Protocol version first** (final Phase 1 review): a request whose `x-filigree-protocol` header (`PROTOCOL_HEADER`) is missing or not `PROTOCOL_VERSION` → 426 `{ error: "update_required" }`, before any D1 read. **Authorization as for the sync route (1.7):** `requireSession` → D1 `workspace_memberships` → 403; forward through `workspaceStub` with `x-filigree-actor` (set by the Worker, never passed through); the object answers 403 when the actor has no `members` row. `object` and `syncId` are present on the first page only (`syncId` = `COALESCE(max(sync_id), 0)` at that moment, so never `null` on page 1); pages walk entities in a fixed order (members, projects, project_members, workflow_states, issues), filtered to the caller's `visibleProjectIds` (1.7), rows mapped to the domain entity shape through `rows.ts`. **Page key** (1.2's entity identity): `user_id` for members; `id` for projects, workflow_states and issues; for project_members the pair, `WHERE (project_id, user_id) > (?, ?)`, with the cursor's `afterId` holding `"<projectId>\u0000<userId>"`. The snapshot covers only projects this object hosts (in Phase 1, all of them), and sends workspace entities only when `meta.role` is `"workspace"` (decision 0004).
  - **`projects` filter** (the 1.11 backfill): the set is the intersection with the caller's visible projects (an id the caller cannot see is ignored, not an error); with `projects`, the snapshot sends only project-keyed entities (`projects` by `id`, project_members, workflow_states, issues), limited to that set, and no `members`: the client already holds every member, and a backfill page could overwrite a newer `member` change. Page 1 still returns `syncId`. Pages stay bounded by rows scanned, so a backfill of one small project walks the whole id range (`large`: up to 160 short or empty pages); accepted for Phase 1 (a rare event), revisit in Task 4.1 if measured as a problem.
  - **Pages are bounded by rows scanned, not rows returned** (decision 0002): scan `<key> > cursor ORDER BY <key> LIMIT SNAPSHOT_PAGE_SIZE`, filter to visible projects, and set `nextCursor` to the last **scanned** key. **A page is also bounded by bytes** (rows can hold 100,000-character descriptions): a row that would take the page's serialized rows over `CHANGES_MAX_BYTES` ends the page before it, unless it is the page's first row (then it is sent alone); `nextCursor` = the last row included. The cap must stop the **read**: consume the `sql.exec` cursor row by row and stop there (no `toArray()`). Pages may be short or empty; the client keeps paging until `nextCursor` is `null`.
  - **The issue page stays on the primary key:** `… WHERE id > ? ORDER BY id LIMIT ?`, then filter to the visible (or requested) projects in JS. No `project_id IN (…)` in the SQL: with `LIMIT`, that form bounds rows returned, not rows scanned (decision 0002), and it can make SQLite choose `issues(project_id, state_id, assignee_id)` and sort in a temp B-tree, which cost p99 27 ms at 500 rows and grows with project size. It also avoids SQLite's bound-parameter limit (100 on Cloudflare). (Controller ruling 2026-12-12, Task 1.8.)
  - **The Worker passes the object's `Response` through:** the object serialises the page and the route returns `stub.fetch(…)`'s `Response` (not RPC plus `JSON.stringify` in the Worker, which roughly doubles the work), so most of the Worker's 10 ms stays free for `requireSession` and routing.
  - **Dev-endpoint guard**, a Hono middleware on `/api/dev/*` in `routes/dev.ts`. Every `/api/dev/*` route sits behind it (this task's seed and member routes, Task 1.9's session, and any later one). Dev routes write data or mint sessions, so they are **off unless explicitly enabled**:
    - enabled only when the secret `DEV_ENDPOINTS_KEY` is set and non-empty, **and** `ENVIRONMENT !== "production"`. `ENVIRONMENT` alone is not enough: the default `wrangler.jsonc` sets it to `"development"`, which is what a self-hosted deploy gets;
    - every request must carry `x-filigree-dev-key` equal to `DEV_ENDPOINTS_KEY`. Compare in constant time: hash both values with SHA-256, then `crypto.subtle.timingSafeEqual` on the digests (it needs equal lengths, and the raw header may differ in length);
    - otherwise → 404, the same as an unknown route, whichever check failed;
    - `DEV_ENDPOINTS_KEY` is never in `wrangler.jsonc`. Staging gets it with `wrangler secret put DEV_ENDPOINTS_KEY --env staging`, and CI's `deploy-staging` job reads it from the repo secret `DEV_ENDPOINTS_KEY` for its seed call and load script (1.9). Local `wrangler dev` sets it in `apps/worker/.dev.vars` (git-ignored). The e2e run, locally and in CI's `check` job, needs no secret: Playwright passes a random key per run (1.12). The setup guide (4.7) never mentions it.
  - `Env` gets `ENVIRONMENT: string` and `DEV_ENDPOINTS_KEY?: string`.
  - **Dev seed** (behind the dev-endpoint guard). Generating seed data in the Worker, or loading many batches in one object event, is far over 10 ms of CPU, so a Node loader generates locally and posts one batch per request:
    - `POST /api/dev/seed/workspace { slug, members, firstProject }` — `members` are the generated seed's member rows (`members[0]` is the owner) and `firstProject` its first project's `{ key, name }`. Creates the D1 `workspaces` row, a verified `user` row per member **if missing** (`INSERT … ON CONFLICT DO NOTHING`, email `<userId>@dev.invalid` as in `createDevSession`; every preset uses `seed: 1`, so presets and slugs share member ids), and a `workspace_memberships` row per member, then calls `init` with `members[0]` as owner and `firstProject`. If the slug exists, it changes nothing and returns the existing ids with `created: false`. Response `{ workspaceId, ownerUserId, projectId, created }` (`projectId` = the first project `init` made).
    - `POST /api/dev/seed/rows { workspaceId, table, rows }` — `table` is `members`, `projects`, `workflow_states` or `issues`; rows in the seed's column shape (`tools/seed` `SeedData`, snake_case; a `projects` row carries `issue_counter`); at most 100 rows per request (100 issues measured at most 5 ms object CPU and 600 rows written, decision 0002). Upserts by primary key and maps `issue_counter` to the project's `counters` row. **Each `table` maps to one fixed upsert statement with a fixed column list; an unknown `table` → 400; keys outside that list are ignored** (which is how `priority` is dropped until 2.1). Never build SQL from `table` or from row keys (Global Constraint: user text never goes into an SQL string). Writes no `sync_log` (rule 9 exemption, 1.6) and calls no `onMirrorChanged`, so open sockets learn nothing of seeded rows: seed before opening sockets, or rely only on a later `POST /api/dev/member` (as 1.12's private-project e2e does).
    - `tools/seed/src/load.ts`, run as `pnpm seed:load --url <origin> --preset <name> --slug <slug>`: generates the preset, posts `seed/workspace`; unless `created: false`, posts the rows table by table in batches (the seed's first project id replaced by the returned `projectId`; comments and activity are skipped until their tables exist); either way prints `{ workspaceId, ownerUserId }` as JSON. It sends `Origin` and `x-filigree-dev-key` (from `DEV_ENDPOINTS_KEY` in its environment).
    - **Known leftovers, accepted for dev data (do not fix ad hoc):** the first project ends up with `init`'s 5 default states plus the seed's 5 (the seed's issues reference the seed's); a partly failed load is not resumed (`created: false` skips it; rerun with a new slug).
  - **`POST /api/dev/member { workspaceId, userId, role, projectIds? }`** (behind the guard): writes the D1 `workspace_memberships` row first, then, in the object, upserts the `members` row (name and image from the D1 `user` row; 404 if there is no `user` row, so create it first with `POST /api/dev/session` or `signIn`) and inserts a `project_members` row per `projectIds` entry, and calls `onMirrorChanged` with those rows (1.7), which sends `visibility` to the user's open sockets. It logs no `sync_log` change and broadcasts nothing, so other open clients (the owner's) do not see the new `member` or `project_member` row until their next snapshot; no test may rely on them seeing it. Phase 1's only way to add a second member or a viewer (invites are Task 2.2); used by 1.12's `fixtures.ts`.

- [ ] **Step 1: Write the failing tests:**
  - create workspace → 201, `GET /api/me` lists it, owner is `owner` in the object; duplicate slug → 409; invalid project key → 400.
  - snapshot of 2.5 × `SNAPSHOT_PAGE_SIZE` issues returns every issue exactly once across pages and `object` and `syncId` only on page 1; a private project's issues are absent for a non-member.
  - `snapshot without session → 401`; `snapshot of a workspace you are not in → 403` — a forged `x-filigree-actor` naming a member does not change the 403.
  - `snapshot without the current protocol version → 426` — no header, an older or newer value, and a non-number; the current value → 200.
  - `snapshot projects filter returns only those projects` — and returns no `members` rows; an id the caller cannot see is ignored, not an error.
  - `snapshot pages project_members by their composite key` — more than `SNAPSHOT_PAGE_SIZE` `project_members` rows come back exactly once each across pages.
  - `snapshot page stops at the byte cap` — 10 issues with 60 KB descriptions: no page's rows exceed `CHANGES_MAX_BYTES` (except a single row larger than it), and every issue arrives once.
  - `issue page query stays on the primary key` — `EXPLAIN QUERY PLAN` of the issue page, on the path actually used, is a `SEARCH … (id>?)` with no `USE TEMP B-TREE FOR ORDER BY`.
  - `a page scans at most SNAPSHOT_PAGE_SIZE issue rows` — for a member who sees 1 project in 8, each issue page's `rowsRead <= SNAPSHOT_PAGE_SIZE + 1` and pages may be short.
  - `snapshot is split-equivalent` — the snapshot for projects {A, B} equals the merge of the snapshots for {A} and for {B} (rule 2): the union of rows keyed by entity identity, compared as sets, ignoring page boundaries; halves built from users with different visibility.
  - In `dev.test.ts`: `dev seed is 404 unless enabled` — 404 and nothing seeded, for both seed routes, with `DEV_ENDPOINTS_KEY` unset, with it empty, with the `x-filigree-dev-key` header missing or wrong, and with `ENVIRONMENT = "production"` even when the key and header match; `dev member is 404 unless enabled` — the same cases; `dev seed creates a workspace and loads rows` — `created: true`, then the same slug again → `created: false` with the same ids; a second slug with the same members succeeds (existing `user` rows are kept); posted issue rows are in the object and the project's `counters` row holds the seed's counter; an unknown `table` → 400; `dev member adds a member` — the D1 membership and the object's `members` and `project_members` rows exist; adding an existing member to a private project sends `visibility` to that member's open socket.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement. Snapshot cursor = base64 JSON `{ syncId, entityIndex, afterId }` (it carries page 1's `syncId`; Task 4.3 restarts a snapshot that runs across a split's cutover).
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(worker): workspace creation, paged snapshot, dev seeding`.

### Task 1.9: CPU budget check (Tail Worker)

> **Source changed 2026-12-14.** Tail Workers are Workers Paid only: Cloudflare refused the staging deploy with code 100150 on 2026-12-13, and `tail_consumers` was removed from `env.staging` (commit fe96d1d). Never declare `tail_consumers` in any config.
>
> **The interim gate (Phase 2 fix wave, 2026-12-14).** The Tail Worker is retired: CI no longer deploys it, and `apps/worker/src/tail/`, `wrangler.tail.jsonc` and the Analytics Engine gate code are gone. The route-mark helper moved to `apps/worker/src/route-mark.ts`, and `TRACE_ROUTES` stays on in staging for Task 2.10. Until Task 2.10 lands, `scripts/check-cpu-budget.ts` reads every invocation in the load window from the SQL API (`POST /accounts/{id}/analytics/sql`): `events.workersInvocations` for the Worker and `events.durableObjectsInvocations` for its objects, CPU in µs. In plain words:
> - A Worker invocation is **cold** when `startupCpuTimeUs` is above 0, and warm otherwise. A cold one fails only over 50 ms.
> - **Warm (controller ruling 2026-12-14):** any warm invocation over **20 ms** fails. The 10 ms limit is a share: the window fails when more than **1 %** of its warm invocations are over 10 ms. Each row counts its `sampleInterval`, so the share is of the invocations the rows stand for, not of stored rows. A single garbage-collection spike (staging had warm requests at 10.9 to 15.6 ms, each with about 3.5 ms of GC) does not turn CI red; a route that is over 10 ms as a rule does. Task 2.11 cuts the spikes.
> - Object rows have no startup column, so every object invocation is held to the two warm rules.
> - The table prints, per source and invocation type, the max warm CPU, the warm invocations over 10 ms and their share, and a line with the window's share, so the numbers show on every run.
> - An invocation whose status says it exceeded a limit fails.
> - The per-route rule (at most 1 % of a route's invocations over 7 ms) is **skipped**: these datasets have no route. The check prints that it is skipped.
> - The check waits, up to 5 minutes, until each dataset's rows stand for at least the Worker and object invocations `load-staging.ts` made, and fails if they never do.
> - Both datasets are sampled: a stored row stands for `sampleInterval` invocations, and some invocations have no row of their own (on one staging run, 264 rows stood for 369 requests). The rules judge every stored row, so an invocation over the limit can be missed. The table shows rows against invocations.
> - `load-staging.ts` prints the window (`since`, `until`) and the two counts. The check widens the window by 3 s on each side for clock skew; `load-staging.ts` keeps 5 s quiet after its warm-ups, so no warm-up falls inside.
>
> The text below is the original design.

**Files:**
- Create: `apps/worker/src/tail/{index,trace}.ts` (`trace.ts`: the route-mark format shared by the Worker, the object and the tail), `apps/worker/wrangler.tail.jsonc`, `scripts/{check-cpu-budget.ts,load-staging.ts,tsconfig.json}` plus a small pure module for the percentile and gate decision; Modify: `.github/workflows/ci.yml` (`deploy-staging` `timeout-minutes: 20`), `apps/worker/wrangler.jsonc` (`tail_consumers`, under `env.staging` only), `apps/worker/src/routes/dev.ts` (1.8), `apps/worker/src/app.ts` (the dev-endpoint guard on `/api/dev/*` before any mount, and the per-request route log line the tail reads), `apps/worker/src/workspace/{object,hub}.ts` (the object's own route marks: snapshot vs sync, `ws hello`, `ws tx` with its `txId`, `rpc submit`), `tools/seed/src/generate.ts` (`loadtest` preset), root `package.json` (`pnpm typecheck` is `pnpm -r typecheck`, which never reaches root `scripts/`; make it also typecheck `scripts/tsconfig.json`)
- Test: `apps/worker/test/dev.test.ts` (1.8), `apps/worker/test/tail.test.ts`, the gate module's unit tests
- Route marks are written only when the staging-only var `TRACE_ROUTES` turns them on, so a self-hosted deploy (no tail) spends none of the Free plan's 200,000 daily log events on them.
- Leave the top-level `r2_buckets` in `wrangler.jsonc` alone: it breaks Global Constraint "R2 is optional" but is tracked as a follow-up for Tasks 2.3/4.7.

**Dispatch:** an implementer runs Steps 1, 2 and 5. Steps 3 and 4 are controller or user steps (a hand deploy of a branch; an hour of sockets and a GraphQL read).

**Interfaces:**
- Consumes: `createDevSession` (1.4); the dev-endpoint guard, `tools/seed/src/load.ts` and `POST /api/dev/seed/workspace` (1.8); `PRESETS` (0.5); `KEEPALIVE_MS` (1.2).
- Produces: Tail Worker writing one Analytics Engine point per invocation: `blobs: [route, outcome, txId ?? ""]`, `doubles: [cpuTime, wallTime, eventTimestamp]` (`eventTimestamp` is the invocation's own time, falling back to the tail's `Date.now()`; Analytics Engine's `timestamp` is the write time, which lags, so the check filters on `double3`), `indexes: [scriptName]`; `txId` is capped (64 chars) and each trace item is written in its own try/catch, so one bad point cannot drop the rest of a batch. A Tail Worker works on the Free plan (decision 0002). **Analytics Engine samples points** (it kept 130 of 282 in the spike), so a max over the per-invocation points can miss the worst invocation. The Tail Worker therefore **also writes every over-budget invocation (`cpuTime > 10`, the Free plan limit) as a separate point under its own index** (`indexes: ["over-budget"]`), which stays rare enough not to be sampled away. `scripts/check-cpu-budget.ts --since <iso>` queries the Analytics Engine SQL API and exits 1 if there is any warm over-budget point, **or** if a listed route's p99 is above 7 ms (the design line, 30 % under the limit), decided by the exact over-line count described below, never by a weighted percentile. A gate on *every* invocation at 7 ms would flake: page sizes were chosen for p99 ≤ 7, which leaves up to 1 % of invocations above 7 by design (ruling 2026-12-12). Below 100 invocations a nearest-rank p99 is the maximum, so **the p99 rule applies only to routes with ≥ 100 invocations** (exact counts from `load-staging.ts`, below); smaller routes are gated by the over-budget rule alone, and the check prints which routes were p99-gated (ruling 2026-12-13). The p99 rule is decided by an exact count, not a weighted percentile: the Tail Worker also writes every invocation over 7 ms as its own point under index `over-line` (rare, so not sampled away), and a p99-gated route fails when its over-line count exceeds 1 % of its invocations. **Cold invocations** (the first in each isolate, flagged in the route mark, stored as `blob4`) are judged separately: platform startup and GC put about 2–3 of every ~480 invocations over 7 ms on routes with a 1–2 ms median, so the 10 ms and 1 % rules count warm invocations only, and a cold invocation fails only above 50 ms (a startup or bundle-size regression guard) (ruling 2026-12-13). On the first staging run Analytics Engine kept about 1 point in 4, and a weighted percentile let a single 8 ms page fail the gate (ruling 2026-12-13). The check also exits 1 when it finds no points at all, and it waits (`--min-invocations`) until the expected number of points has been ingested before deciding, so it cannot pass on missing data: without sampling (`count()` = `sum(_sample_interval)`) it waits for the exact count, and a shortfall at the deadline is ingestion lag and fails closed; when sampling is observed the sampled estimate decides nothing (it is about ±9 % noisy, may never reach the count, and an overshoot would end the wait early), so the wait ends once the raw row count `count()` has not grown over two consecutive polls, and fails if it is still growing at the deadline (final Phase 1 review; the earlier 90 % floor failed about 1 clean run in 8 to 10). Which routes are p99-gated, and their invocation counts, come from `load-staging.ts`'s exact counts (`--route-counts`), never from Analytics Engine's per-route estimates: on staging a route that got 110 requests was estimated at 94 from 14 sampled points (ruling 2026-12-13). A listed route fails when its over-line points (weighted by `_sample_interval`) exceed 1 % of its known count; unlisted routes are gated by the 10 ms rule only. Live `wrangler tail` is not a substitute (it lost about 35 % of object trace items). The Analytics Engine SQL API needs an account token with Analytics read: check `CLOUDFLARE_API_TOKEN`'s permissions, or add a repo secret for it.
- The Tail Worker is attached to staging only: `tail_consumers` sits under `env.staging`, never in the default config, which every self-hosted deploy uses (check wrangler's inheritance rule for that key, so the top level does not supply it). CI `deploy-staging` deploys `wrangler.tail.jsonc` **before** the main Worker, so a fresh account's first deploy finds its tail.
- Produces: `POST /api/dev/session` `{ userId: string }` → `{ cookie: string }`: calls `createDevSession` (1.4); `cookie` is the session token only (callers set the name `__Host-filigree_session`). It mints a session for any user, so it sits **behind Task 1.8's dev-endpoint guard** (off unless `DEV_ENDPOINTS_KEY` is set and non-empty and `ENVIRONMENT !== "production"`, and only with a matching `x-filigree-dev-key` header; 404 otherwise). The CI seed step and `load-staging.ts` send the header from the repo secret `DEV_ENDPOINTS_KEY`, and `Origin` on every non-GET call.

- [ ] **Step 1:** Implement the Tail Worker; `route` is the matched Hono route pattern, set by the Worker in a log line the tail reads. Then `POST /api/dev/session`, test first: `dev session is 404 unless enabled` — 404 with `DEV_ENDPOINTS_KEY` unset, with it empty, and with `ENVIRONMENT = "production"` even when the key and header match; `dev session is 404 without the right key header` — header missing or wrong → 404 and no `session` row; `dev session mints a working session when enabled` — the cookie gets 200 from `GET /api/me`. Run `pnpm test --project worker -t "dev session"` → FAIL; implement; run → PASS.
- [ ] **Step 2:** CI `deploy-staging`, after deploy: make sure the persistent staging load-test workspace exists with `pnpm seed:load --url <staging origin> --preset loadtest --slug loadtest` (1.8's loader). Seed preset `loadtest` = 1 project × 5,000 issues + 40 members, added to `PRESETS` (widen its key type to `"large" | "small" | "loadtest"`); a 1.5-schema issue writes 6 rows (decision 0003), so ≈ 30,000 rows written **once**, on a quiet day: it does not fit in decision 0003's 10,000-row reserve. The loader is idempotent and skips when the workspace already exists (`created: false`); either way it prints `{ workspaceId, ownerUserId }`, which CI passes to `load-staging.ts`. **Never seed per push:** the whole `large` preset is ≈ 160,000 rows written, over the Free plan's 100,000 a day. Snapshot page CPU depends on page size and row width, not on total workspace size (decision 0002) — this holds only with Task 1.8's primary-key page query and rows-scanned bound — so 5,000 issues is enough. **Warm up first:** the first request after a deploy can exceed 10 ms (13 ms once in 5 deploys, decision 0002), so send one warm-up request per route before the measured load, then take a timestamp, so the check excludes the warm-ups. Then run `scripts/load-staging.ts` (walk the full snapshot repeatedly until at least 100 pages are measured, so the snapshot routes are p99-gated; 50 edits ≈ 360 rows written per push, 465 once their prune is counted, inside decision 0003's 10,000-row reserve, so `ws tx` stays under 100 and is gated at 10 ms only). `load-staging.ts` prints the `since` timestamp it took after the warm-ups, the expected invocation count and the exact counts of the routes it drove to ≥ 100 invocations, then `check-cpu-budget.ts --since <that timestamp> --min-invocations <that count> --route-counts <those counts>`; the issue count it expects comes from `PRESETS.loadtest`, not a copy.

  **Sign-in routes** (decision 0005): `load-staging.ts` also sends 110 `GET /api/me` on one session, which measures `requireSession`, and 110 `POST /api/auth/sign-out`, each on its own session (≈ 225 D1 rows written per push; 110 leaves a margin over the 100-invocation p99 threshold). Sessions come from `POST /api/dev/session` (above); the snapshot walk and the edits use `{ userId: ownerUserId }`, so the session's user is in both the object's `members` and D1 `workspace_memberships`. Their inserts and deletes count against D1's 100,000 rows a day, not the object's. Both routes get a warm-up request like the others.

  **OAuth callbacks are not in this check.** CI cannot drive them against the real Google and GitHub, and a mocked-provider callback on staging would need a provider bypass in shipped code. They are covered by Task 1.4 instead: its test `callback does one D1 read and one batched write` guards the measured shape, and its Step 7 is the manual real-provider check (decision 0005).
- [ ] **Step 3 (controller or user step):** Verify: push → job green. Then the negative check (`deploy-staging` runs only on pushes to `main`, so a branch push never deploys): set page size to 20,000 **and `CHANGES_MAX_BYTES` to 20,000,000** on a branch (the 200 KB byte cap alone still bounds the page: with only the page size raised the gate passed, 2026-12-13), deploy it by hand (`wrangler deploy --env staging`), run `load-staging.ts` and `check-cpu-budget.ts` locally → exit 1; then redeploy `main`. Never push the 20,000 page size to `main`.
- [x] **Step 4 (controller or user step; measure, record in decision 0004):** *Done 2026-12-13: auto-responded pings are not counted as object requests, the edge kept idle sockets open past 62 minutes, and `KEEPALIVE_MS` stays 60 s for dead-link detection (decision 0004, "Measured on staging").* on staging, hold sockets open with keep-alives answered by `setWebSocketAutoResponse` for an hour, then read the object request count from the GraphQL Analytics API: do auto-responded messages count toward the 100,000 daily Durable Object requests, and at 1:1 or 20:1? Measure the edge's idle limit for a socket the same way (it sets the longest usable keep-alive interval for Task 1.11; update the provisional `KEEPALIVE_MS` in `packages/sync/src/constants.ts` to match). Record the answer; it does not block this task.
- [ ] **Step 5:** Commit `ci: enforce 10 ms CPU budget from Tail Worker data`.

### Task 1.10: Client local store

**Files:**
- Create: `apps/web/src/store/{workspace-store.ts,persist.ts}`; Modify: root `vitest.config.ts` (add the `web` project, jsdom; it is missing today), `apps/web/package.json` (add `mobx`, `idb`, `fake-indexeddb`, `jsdom`)
- Test: `apps/web/src/store/workspace-store.test.ts` (Vitest `web` project, `fake-indexeddb`). `fake-indexeddb` schedules with `setImmediate`, so the debounce test uses `vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })`, or it hangs.

**Reference design (decision 0001):** Replicache's client side — a pending-mutation queue persisted immediately, rewind to the last server state and replay pending on each server update, server result always wins (which covers rejects and server-assigned keys). Ideas only: **no Replicache code is copied** (its licence was not verified), the same rule as for Gateweave Track. The local store is an in-memory MobX object graph persisted to IndexedDB (decision 0001).

**Interfaces:**
- Consumes: `Change`, `Transaction`, `TxId`, `SyncId`, `ObjectName`, `AckMessage`, `SnapshotPage`, entity identity (1.2); domain entity types, the wire format (1.1).
- Produces: `class WorkspaceStore` (MobX), constructed with its `Persistence` and the signed-in user (`new WorkspaceStore(persistence, { userId })`, so `applyLocal` can write the outbox and an optimistic create has its `creatorId`); `await store.load()` reads the persisted state once before first use; `advanceCursor(object, syncId)` moves `lastSyncIds[object]` forward on an empty catch-up batch or `caught-up` (1.11); `applyChanges` for an object with a pending snapshot is refused (the cursor must never pass an unfinished snapshot):
  - `lastSyncIds: Record<ObjectName, SyncId>` (decision 0004 rule 4); `loadedProjects: Record<ObjectName, string[]>` (projects whose rows are fully loaded); `issues: ReadonlyMap<string, IssueView>`, `projects`, `members`, `projectMembers`, `workflowStates` (observable, **visible** = confirmed + pending replayed; rows are the 1.1 domain shapes, keyed by entity identity).
  - `IssueView = Omit<Issue, "number"> & { number: number | null; key: string | null; pending: boolean }` — `number` and `key` are `null` until the server assigns them; UI shows `<PROJECTKEY>-?`.
  - `loadSnapshotPage(page: SnapshotPage): void` (the full snapshot: page 1 first clears that object's rows, `lastSyncIds` and `loadedProjects` entries, so a restarted snapshot drops rows the server has since removed; it holds page 1's `object` and `syncId` in a persisted pending-snapshot field, and sets `lastSyncIds[object]` and `loadedProjects[object]` (= the projects the snapshot returned) **only when it applies the page with `nextCursor === null`**, so a tab closed mid-snapshot reloads with no `lastSyncIds[object]` and restarts the snapshot), `loadBackfillPage(object: ObjectName, page: SnapshotPage): void` (rows of a `?projects=` page only; never touches `lastSyncIds` or `loadedProjects`), `markProjectsLoaded(object: ObjectName, projectIds: string[]): void`, `dropProject(object: ObjectName, projectId: string): void` (removes that project's issues, project_members, workflow_states and its `project` row, and its pending outbox txs, which would be rejected `forbidden`; removes it from `loadedProjects[object]`), `applyChanges(object: ObjectName, changes: Change[]): void`, `applyLocal(tx: Transaction): void`, `confirm(ack: AckMessage): void`, `rollback(txId: TxId): void`, `clearObject(object: ObjectName): void` (for `resnapshot`: clears only the entities that object owns, its `lastSyncIds` and `loadedProjects` entries), `pendingTransactions(): Transaction[]` (each carries its `projectId` scope).
  - Algorithm: keep `confirmed` maps and an ordered `pending: Transaction[]`. `applyLocal` appends and applies ops to visible state. `applyChanges` writes to `confirmed`, then rebuilds visible state **only for touched entity IDs** by replaying pending ops that touch them. `rollback` removes the tx and rebuilds its entities. Rule 10: an `update` or `delete` of a project entity applies only when the change's `projectId` equals the stored row's; an `insert` upserts (and so moves an entity to its new project).
  - `persist.ts`: `openPersistence(workspaceId): Promise<Persistence>` with `load(): Promise<StoreState | null>`, `save(delta): Promise<void>` (debounced 200 ms; entity snapshots only; the `meta` keys are written in the same IndexedDB transaction as the entity delta they describe, never ahead of it), outbox writes per tx (put on `applyLocal`, delete on `confirm`, `rollback` and `dropProject`; never clear-and-rewrite, because every tab of a workspace shares the database: on load a tab adopts and resends every persisted tx, which is safe because the object replays a known `txId` idempotently (1.6); a leader tab is Phase 4) (ruling 2026-12-13), using `idb`, DB `filigree:<userId>:<workspaceId>` (per user: every `filigree:*` database is deleted on sign-out and on a 4401/401, so a shared browser never shows one user another's rows or replays their outbox; the app opens it from the last-known user before `/api/me` answers and wipes on a mismatch, ruling 2026-12-13), stores `entities` (key `[entity, id]`), `outbox`, `meta` (the `lastSyncId`, `loadedProjects` and pending-snapshot keys include the object name). **The outbox is written to IndexedDB immediately on `applyLocal`, not on the 200 ms debounce** (decision 0001: the LiveStore spike lost an event committed less than 6 ms before the tab closed, and a 200 ms debounce has the same window).

- [ ] **Step 1: Write the failing tests:** `optimistic update is visible immediately`; `rollback restores confirmed value`; `server change to another field keeps the pending local edit` (pending title + server state → both visible); `server change to the same field is overridden by the pending edit until confirm`; `optimistic create shows provisional key until ack` (`key === null`, then `"WEB-7"` after `confirm`); `persisted state reloads with lastSyncIds, loadedProjects and outbox`; `cursor is never persisted ahead of rows` — a reload before a debounced save completes finds the new `lastSyncIds`/`loadedProjects` only together with the rows they describe; `outbox is written without the debounce` — right after `applyLocal`, with fake timers not advanced, the IndexedDB `outbox` store holds the tx; `update with another projectId is ignored`; `insert moves an entity to its new project`; `lastSyncId is stored per object`; `interrupted snapshot restarts on next start` — pages applied without the last one, then a reload → no `lastSyncIds[object]` and no `loadedProjects[object]`; `dropProject removes the project's rows and outbox txs` — other projects' rows and txs stay; `backfill pages leave the cursor alone` — `loadBackfillPage` changes neither `lastSyncIds` nor `loadedProjects`.
- [ ] **Step 2:** Run `pnpm test --project web -t "store"` → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(web): optimistic local store persisted to IndexedDB`.

### Task 1.11: Sync client

**Files:**
- Create: `apps/web/src/sync/sync-client.ts`
- Test: `apps/web/src/sync/sync-client.test.ts` (fake socket)

**Interfaces:**
- Consumes: `WorkspaceStore` with `loadSnapshotPage`, `loadBackfillPage`, `markProjectsLoaded`, `dropProject`, `loadedProjects`, `applyChanges`, `applyLocal`, `confirm`, `rollback`, `clearObject`, `pendingTransactions` (1.10); protocol including `visibility`, `TX_MAX_BYTES`, `KEEPALIVE_PING`, `KEEPALIVE_PONG`, `KEEPALIVE_MS` (1.2); snapshot route with `?projects=` (1.8).
- Produces: `class SyncClient { constructor(opts: { workspaceId: string; object: ObjectName; store: WorkspaceStore; socketFactory?: (url: string) => WebSocketLike; fetch?: typeof fetch; onReject?: (code: RejectCode, message: string) => void; onSignedOut?: () => void; onRemoved?: () => void; checkAccess?: () => Promise<"signed-out" | "removed" | "member" | "unknown">; onUpdateRequired?: () => void }); start(): Promise<void>; mutate(ops: Op[]): TxId; stop(): void; status: "connecting" | "syncing" | "live" | "offline"; loadProgress: { pages: number; done: boolean } }`. One `SyncClient` per sync object; in Phase 1 there is one, for the workspace object. Phase 4 (Task 4.3) adds a manager that runs one per host.
  - `start`: if the store has no `lastSyncIds[object]`, page the snapshot from page 1 (`loadSnapshotPage` each page) until `nextCursor` is `null` — pages may be short or empty (1.8); an interrupted earlier snapshot is restarted after `store.clearObject(object)` (so a project lost between attempts keeps no rows), since the store sets `lastSyncIds[object]` only after the last page — then connect with `hello{object, lastSyncId}`; on `resnapshot` call `store.clearObject(object)` and repeat. **Show first-load progress** (`loadProgress`, rendered by the sync status in 1.12): a full `large` snapshot is 160 sequential pages, about 16 s at the ~100 ms round trip measured in decision 0002.
  - **On `visibility`** (1.7; arrives after every `hello` and whenever the user's visible set changes): removed = `loadedProjects[object]` − `projectIds` → `store.dropProject` each; added = `projectIds` − `loadedProjects[object]` → backfill: page `snapshot?projects=<added>` to the end (`loadBackfillPage` each page; before page 1, clear those projects' rows for the object, outbox untouched, so a restarted backfill keeps no rows the server has since removed); while it runs, buffer every incoming change (catch-up or fan-out) whose `projectId` is in added — the cursor still advances normally — then, after the last page, replay the buffered changes with `syncId` > the backfill's page-1 `syncId` in order through `applyChanges`, then `store.markProjectsLoaded(object, added)`. A backfill interrupted by a socket drop or reload leaves `loadedProjects` unchanged, so the next `hello` → `visibility` restarts it; a user added while offline is handled the same way. After a first load, `loadedProjects` already holds the snapshot's projects, so the first `visibility` changes nothing.
    - **Concurrency and cancellation.** Track in-flight projects as `backfilling`. On `visibility`: removed = (`loadedProjects[object]` ∪ `backfilling` ∪ project ids present in the store) − `projectIds`, and each is dropped (an in-flight one is also cancelled); added = `projectIds` − `loadedProjects[object]` − `backfilling`. A socket close, `resnapshot` or `stop()` aborts every backfill and discards its buffer. A failed page request retries on the reconnect backoff. `markProjectsLoaded` marks only the added projects whose `project` row the backfill returned and that are still in the latest `visibility`. After a backfill, drop later-arriving changes for its projects with `syncId` ≤ its page-1 `syncId` (a catch-up still below that point would re-apply older values over the fresher rows).
  - `mutate`: builds `{ id: uuidv7(), projectId, ops }`. `projectId` comes from `issue.create.projectId`, or for `issue.update` from the stored issue's `projectId` (`mutate` throws synchronously if that issue is not in the store; `null` for workspace-scope ops, `OP_SCOPE`). An `ops` array that mixes scopes or projects is rejected synchronously (`mutate` throws and nothing is applied), and so is a `tx` frame over `TX_MAX_BYTES`. Then `store.applyLocal` (which writes the outbox immediately), and sends **only when `status === "live"`** (after `caught-up`): the server sends no fan-out to a socket in catch-up, so an earlier send would get its `ack` before its change and the edit would flicker back. Otherwise the tx waits in the outbox for the post-`caught-up` resend. Only outbox transactions whose host is this client's `object` are sent on its socket.
  - **Keep-alive:** `KEEPALIVE_PING` every `KEEPALIVE_MS`, answered by the object's `setWebSocketAutoResponse` (1.7). A `KEEPALIVE_PONG` frame is ignored before `parseServerMessage` (which would otherwise throw on it). `KEEPALIVE_MS` is 60 s: Task 1.9 Step 4 found auto-responded pings free and the edge holding idle sockets past 62 minutes, so the interval is set by dead-link detection (decision 0004). If auto-responded messages count 1:1 as requests, 30-second pings from 20 tabs open around the clock would use 57,600 of the 100,000 daily object requests (decision 0004).
  - **Losing the network (Gate 1 finding):** a socket on a dead link stays open in the browser for minutes (the OS has not noticed yet), so the status would stay `live` while edits buffer in `ws.send`. Two checks show it: (a) the window `offline` event while running drops the connection at once (teardown, status `offline`, backoff), while `navigator.onLine` is false no reconnect timer runs (`offline` is reliable; `online` can be a false positive, which (b) covers); the `online` event cancels a pending reconnect timer, resets the backoff and connects now; `start` adds both listeners and `stop` removes them; (b) an answer deadline: sending a frame that expects an answer (the keep-alive ping, or a `tx` when live) arms `LIVENESS_TIMEOUT_MS` (10 s, in `constants.ts`) unless one is already armed; any received frame, `KEEPALIVE_PONG` included, clears it; when it fires, the connection restarts as if the socket had closed. An edit made on a dead link therefore shows `offline` within 10 s, and an idle dead link within `KEEPALIVE_MS` + 10 s. No extra request: the tx's ack, or the ping's auto-response, is the answer.
  - **Multi-tab:** each tab runs its own client in Phase 1. A multi-tab leader (SharedWorker or Web Locks) is a later optimisation, not Phase 1 (decision 0001).
  - On every (re)connect after `caught-up`: read the IndexedDB outbox first; a pending tx no longer there was settled by another tab (acked or rejected) and is dropped locally without a toast (`caught-up` means its change, if acked, is already applied); then resend the txs still in the outbox, in order (the object replays an applied `txId` idempotently; it does not record rejects, hence the reconcile). A tx deleted between that read and the send can still be re-judged: accepted for Phase 1, a leader tab is Phase 4 (ruling 2026-12-13).
  - Catch-up cursor (1.7): a `changes` message with `upTo` sets `lastSyncIds[object] = upTo`, and the client sends `pull{after: upTo}` only when that message also has `more: true`; byte-split parts without `upTo` never trigger a pull. Fan-out `changes` (only after `caught-up`) advance the cursor to the highest `syncId` received.
  - `ack` → `store.confirm`, drop from outbox.
  - `reject` is split by code. **Permanent** (`forbidden`, `invalid`, `not_found`, `conflict`, `internal`; `internal` toasts "Something went wrong saving that change") → `store.rollback`, drop from outbox, emit `onReject(code, message)` for a toast. **Temporary** (`rate_limited`) → keep the tx pending in the outbox and resend it after backoff (same 250 ms → 10 s schedule); never roll back; it may then apply after txs made later (per-field last-writer-wins limits this to same-field edits). Network failures need no code: unacked txs are resent on reconnect. HTTP 401/403 from the snapshot routes are handled like close codes 4401/4403.
  - Reconnect with exponential backoff 250 ms → 10 s with jitter. Close code 4401 → `onSignedOut()` (navigate to sign-in); 4403 → `onRemoved()` (leave the workspace) when it comes from the workspace object; from a project object (Phase 4) it drops only that object's data.
  - **A socket closed before it ever opened** (final Phase 1 review): a browser reports a refused upgrade (HTTP 401 or 403, for a session that ended or a membership removed while the tab was asleep) only as close code 1006, so the plain backoff would retry forever. On such a close the client calls `checkAccess` once before the next attempt: `signed-out` → as 4401, `removed` → as 4403, anything else (`member`, `unknown`, a rejection, or no answer within 10 s) → the normal backoff. Once per close-before-open, so at most once per backoff attempt; never after the close of a socket that opened. A result that arrives after another connection started (the `online` event, `stop`) is dropped.
  - **Protocol version** (final Phase 1 review): `hello` carries `v: PROTOCOL_VERSION`, and every snapshot request sends it in `PROTOCOL_HEADER`. Close code `CLOSE_UPDATE_REQUIRED` (4426), HTTP 426 from a snapshot or backfill page, a server message `parseServerMessage` refuses, and a snapshot page whose JSON fails `snapshotPage` are all handled the same way (a body that is not JSON is retried like a network failure: a captive portal answers 200 with its own page): `stop()` (no reconnect or retry: either would replay what this bundle cannot read, forever), then `onUpdateRequired()`. The store, cursor and outbox stay as they are, so unsent edits are resent after the reload, and the cursor never passes a change this bundle could not read. Unknown entities are never skipped.

- [ ] **Step 1: Write the failing tests:** `first start loads snapshot then says hello with its syncId`; `snapshot paging continues past an empty page`; `interrupted snapshot restarts on next start`; `unacked tx is resent after reconnect`; `mutate during catch-up is sent after caught-up`; `permanent reject rolls back and emits onReject`; `rate_limited reject keeps the tx pending and resends it after backoff`; `resnapshot clears store and reloads`; `4401 calls onSignedOut`; `4403 calls onRemoved`; `pulls only on upTo with more`; `byte-split part without upTo does not pull`; `fan-out advances the cursor to the highest syncId`; `ack confirms and drops the tx from the outbox`; `mutate throws on mixed projects and nothing is applied` (also for an `issue.update` of an issue not in the store, and on a tx frame over `TX_MAX_BYTES`); `visibility with a new project backfills it`; `changes during a backfill are applied after its pages` (no stale overwrite); `interrupted backfill restarts after reconnect`; `visibility without a project drops its rows`; `visibility during a backfill` (one project added again: no second backfill; an in-flight project removed: its rows are dropped and it is never marked loaded); `a socket refused before it opened` (a close before `open` with `checkAccess` answering `signed-out` → `onSignedOut` and no further socket; `removed` → `onRemoved`; `unknown` or a rejection → the backoff continues, one check per attempt; a socket that opened and dropped → no check); `after a deploy changed the protocol` (snapshot requests carry the version; close 4426, a 426 on the first snapshot and on a backfill page, an unparseable `changes` message and an unparseable snapshot page each call `onUpdateRequired` once, with no reconnect or retry; the outbox and the cursor stay).
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(web): sync client with outbox, catch-up and resnapshot`.

### Task 1.12: Minimal screens and Gate 1 tests

**Files:**
- Create: `apps/web/src/routes/{sign-in.tsx,workspaces.tsx,issues.tsx,issue.$key.tsx}`, `apps/web/src/components/issues/{issue-row.tsx,create-issue-dialog.tsx}`, `apps/web/src/components/shell/{app-shell.tsx,sidebar.tsx,page-header.tsx,sync-status.tsx}`, `apps/web/src/components/ui/*` (added with the shadcn CLI: button, dialog, dropdown-menu, popover, input, textarea, avatar, sonner), the shadcn setup `apps/web/components.json` and `apps/web/src/lib/utils.ts`
- Layout: app shell and sidebar per §1 (Projects section, sync status in the footer, showing first-load progress from `SyncClient.loadProgress`; Inbox/Views rows hidden until their phases, and every other row or action whose screen does not exist yet (Search, My issues, Settings, Projects "+") likewise; dead rows are worse (ruling 2026-12-13)), page header per §2 without Filter/Display, a plain non-virtualized list with the §3 row anatomy, the issue page per §5 with title, description and the properties panel (Status, Assignee only), sign-in and create-workspace per §7. Starter visuals per §8.
- Modify: `apps/worker/src/routes/dev.ts` (adds `GET /api/dev/sync-log`), `apps/worker/src/workspace/object.ts` (the RPC behind it), `apps/web/playwright.config.ts` (the dev key, below), `apps/web/src/router.tsx` (0.3's code-based route tree), `apps/web/e2e/smoke.spec.ts` (its `/` heading assertion breaks once `/` needs sign-in), `apps/web/tsconfig.json` and `apps/web/vite.config.ts` (the `@/` alias shadcn needs)
- Test: `apps/web/e2e/{sync.spec.ts,rollback.spec.ts}`, helper `apps/web/e2e/fixtures.ts` (signs users in through `POST /api/dev/session` from Task 1.9, then makes user B a member and the viewer a `viewer` through `POST /api/dev/member` from Task 1.8, in that order since the member route needs the `user` row, all behind Task 1.8's dev-endpoint guard: 404 unless `DEV_ENDPOINTS_KEY` is set and sent in `x-filigree-dev-key`; every non-GET call also sends `Origin`); `apps/worker/test/dev.test.ts` (1.8)
- **Dev key for e2e:** `playwright.config.ts` sets `process.env.DEV_ENDPOINTS_KEY` to a random value per run (32 random bytes, hex) when it is not already set, and its `webServer` command appends `--var DEV_ENDPOINTS_KEY:<key>` to `wrangler dev --port 8787`, with the key interpolated in the config (not by the shell, so it works on Windows too). The `webServer` command applies the D1 migrations first (`wrangler d1 migrations apply DB --local`; `wrangler dev` does not) and sets `reuseExistingServer: false`, so a server started earlier with another key is never reused. `fixtures.ts` reads the same key from `process.env.DEV_ENDPOINTS_KEY` and sends it as `x-filigree-dev-key`. CI's `check` job (Task 0.4 Step 1) runs `pnpm e2e` as before and needs no secret.
- **e2e runs Chromium only.** The session cookie is `__Host-filigree_session`, which must be `Secure`; Chromium accepts `Secure` cookies on `http://localhost`, WebKit rejects them. `fixtures.ts` puts the session from `POST /api/dev/session` (its `cookie` is the token only) into the browser context with `addCookies`: name `__Host-filigree_session`, `secure: true`, and Playwright's `url` form `https://localhost:8787` (https: an `http:` url makes Playwright store the cookie non-Secure, which Chromium refuses for a `__Host-` name; Chromium still sends it to the http dev server) with no `domain` and no `path` (it gives a host-only cookie with path `/`, as `__Host-` requires; `addCookies` throws if `url` and `path` are both given).
- **A viewer can attempt an edit.** Phase 1 does not hide the edit controls from viewers; the server's reject and the rollback are what the viewer sees.
- **Session checks (final Phase 1 review).** `workspace-runtime.tsx` backs the sync client's `checkAccess` (1.11) with `GET /api/me`: 401, or another user now signed in, → `signed-out`; signed in without this workspace → `removed`; a network error or any other status → `unknown`. It changes no session state; the `onSignedOut` and `onRemoved` handlers do. `loadMe` drops an answer to a request made before this tab's session ended: a generation counter, bumped by `endLocalSession` and `sessionChangedElsewhere`, is read before the request and checked after it, so a stale answer can never re-cache the previous user (whose next `beginSignIn` would wipe the new user's database and outbox). Tests in `apps/web/src/lib/workspace-runtime.test.ts`: a refused upgrade with `/api/me` 401 → `onSignedOut` and no further socket; with the workspace missing → `onRemoved`; with a network error → the backoff continues; an answer to a request made before `endLocalSession` or `sessionChangedElsewhere` is dropped.
- **After a deploy changes the protocol (final Phase 1 review).** `onUpdateRequired` (1.11) shows a toast that stays (`duration: Infinity`, not dismissible): "Filigree was updated. Reload to continue.", with a Reload button. Nothing is cleared, so edits waiting in the outbox are resent after the reload. Test in `workspace-runtime.test.ts`: a snapshot answered 426 stops sync and shows that toast. `scripts/load-staging.ts` sends `hello.v` and the protocol header like the client; the e2e drives the real client, so `fixtures.ts` needs no change.

**Interfaces:**
- Consumes: `SyncClient` with `onReject`, `onSignedOut`, `onRemoved` (1.11), `WorkspaceStore` (1.10), `/api/auth/providers`, `/api/me`, `POST /api/workspaces`, `POST /api/dev/session` (1.9), `POST /api/dev/member` and `POST /api/dev/seed/rows` (1.8).
- Produces: routes `/sign-in`, `/` (workspace list / create), `/w/:slug/issues`, `/w/:slug/issue/:key`. Every route renders from the store only; route components are bundled (no lazy routes).
- Produces: `GET /api/dev/sync-log?workspaceId=<id>&txId=<id>` or `…&entityId=<id>` → `{ changes: { syncId, txId, entity, entityId, action }[] }`, the `sync_log` rows of one transaction or of one entity (the e2e cannot know an offline edit's `txId`), behind Task 1.8's dev-endpoint guard.

- [ ] **Step 1: Write the failing tests:**
  - `dev sync-log is 404 unless enabled` (in `dev.test.ts`) — the same cases as `dev seed is 404 unless enabled`.

  Then the failing e2e tests:
  - `two browsers see each other's edits` — contexts A and B on the same workspace; A creates "Fix login", B sees it within 1 s; B edits the title, A sees it within 1 s.
  - **Dropping B's socket:** first check that `contextB.setOffline(true)` closes the open WebSocket (in Chromium it does not: use `page.routeWebSocket`, opt-in for the person a test drops, so every other socket stays a direct browser-to-Worker one) (B's sync status shows Offline). If it does not, drop the socket with `page.routeWebSocket` (close the route) instead. Either way, the two tests below assert B's status goes offline → syncing → live, so they really exercise a reconnect.
  - `dropped connection catches up` — drop B's socket; A makes 3 edits; restore → B shows all 3 within 3 s.
  - `edit made offline is sent once on reconnect` — B's socket dropped, B edits a title, reconnects; server `sync_log` (read through `GET /api/dev/sync-log?entityId=<issue id>`) has exactly one `update` change for that edit (on a fresh issue created for this test, so no other edit shows up).
  - `browser offline shows Offline` — B `context.setOffline(true)` → B's status shows Offline within 2 s (the `offline` event; the socket itself stays open in Chromium); B edits a title; `setOffline(false)` → B goes live and A shows the edit within 3 s.
  - `rejected transaction rolls back the local change` — viewer edits a title → title reverts and a toast shows "You don't have permission".
  - `added to a private project, B sees its existing issues without reload` — a private project with its workflow states and 3 issues (seeded through `POST /api/dev/seed/rows`, in the seed's column shape) that B cannot see; B has the app open; `POST /api/dev/member` adds B to it → B shows the 3 issues within 3 s, with no reload (1.7 `visibility` → 1.11 backfill).
- [ ] **Step 2:** Run `pnpm test --project worker -t "dev sync-log"` and `pnpm e2e` → FAIL.
- [ ] **Step 3:** Implement the screens (sign-in shows a button per provider from `/api/auth/providers`).
- [ ] **Step 4:** Run `pnpm e2e` → PASS. **Gate 1 check** on staging with two real browsers.
- [ ] **Step 5:** Commit `feat(web): minimal tracker screens; gate 1 sync e2e`.

---

# Phase 2 · Core tracker

Turn the sync slice into a tracker your own team can use every day, with page changes inside the click-to-page budget (Task 2.8).

**Gate 2:** your own team runs its daily work in it, and page changes meet the click-to-page budget (user ruling 2026-12-14, Task 2.8): issue pages and the Inbox paint in the first frame after the click, with no screen refresh missed; list pages, and the palette's issue, paint within two frames (33 ms p95) on the 10,000-issue `perf` seed.

*Before starting: decisions 0001–0004 are applied below (2026-12-12); re-read against any later decision records and amend.*
*Re-read against 0005 and the Phase 2 pre-flight (2026-12-13).*

**Rules for every Phase 2 task** (pre-flight 2026-12-13):
- **Shape changes.** A task that adds an entity or changes an entity's shape bumps `PROTOCOL_VERSION` (`packages/sync/src/constants.ts`; its comment also requires a bump for a new op kind or message field). It also bumps the client **store schema version** (Task 2.1): when the stored version differs, the store clears `entities` and the cursors, keeps the outbox, and the next start resnapshots. Test in each such task: `a store written by the previous schema resnapshots and keeps its outbox`.
- **Budgets.** `ROWS_WRITTEN_BUDGET` is a `Record<Op["kind"], number>`, so every new op kind needs a value. Each task derives its values with decision 0003's counting rules, adds them next to the op in `budgets.ts`, and covers them in its `rows written stay in budget` test.
- **Schema versions** take the next free number in landing order. What landed (renumbered 2026-12-14, final review): 2.1 v2, 2.2 v3 (`projects.color`), 2.4 v4 (notifications), 2.3 v5 (attachments), 2.5 v6 (`sort_order`); next are 3.4 v7, 3.7 v8, 3.8 v9. A reordering renumbers the later ones in the same plan commit. A migration runs in one `transactionSync` in the object's constructor, so it never backfills rows.

### Task 2.0: Product context and design system

**Files:** Create `PRODUCT.md`, `DESIGN.md` (repo root), `.impeccable/design.json` (the `DESIGN.md` sidecar), `.impeccable/config.json`, and any surface briefs or `.impeccable/live/config.json` the skill writes (its init reference lists the files to commit); Modify `apps/web/src/index.css` (tokens; it imports the vendored `apps/web/src/styles/shadcn-tailwind.css`, which stays as is), `apps/web/src/components/shell/sidebar.tsx` and `apps/web/src/router.tsx` (touch fixes), `apps/worker/src/auth/oauth.ts` (`refuse()` page), the UI layout spec §8.

- [ ] Load both the `impeccable` and the `design-taste-frontend` skills (the user's global instructions). Where they conflict, impeccable wins.
- [ ] Run the `impeccable` skill's `init` interview with Habib → `PRODUCT.md` (who uses Filigree, the jobs on each screen, tone, constraints from the Global Constraints above).
- [ ] Run its new-work pass for the Operate surface → `DESIGN.md`: type, colour tokens (light and dark), density, radius, icon set, status/priority/label colours, motion rules. The layout spec's structure (§1–§7) is fixed input; only its look changes. The result must not resemble Track's or any other product's brand. `DESIGN.md` must also cover what Tasks 2.5–2.7 need:
  - **Priority:** 5 levels (0 none, 1 urgent, 2 high, 3 medium, 4 low) with distinct icon shapes, so colour is never the only signal (§9). Urgent has its own mark.
  - **Labels:** a palette of 8–10 keys, each with a light and a dark value and a chip contrast rule. At most 2 chips per row, then `+n` (§3). The keys are `LABEL_COLORS` in `@filigree/domain`. If Task 2.1 lands first, it ships the key list and this task fills in the values.
  - **Status:** confirm or replace the five `--status-*` categories.
  - **Density** (fixed by §1–§6): 40px list rows, 32px nav rows, 56px page header, 48px mobile top bar, 288px properties panel, 320px board columns, 640px palette, 768px text column.
  - **Interaction states:** focus ring; `J`/`K` focus vs `X` selection (§3); hover checkbox; drag source, overlay and drop indicator; sticky group header; the pending key (`WEB-?`) and an unconfirmed field (no spinner, §5); the rejected-change toast; the agent badge (§5).
  - **Typography:** markdown in descriptions and comments (headings, code and lists in the 768px column); the key in tabular numerals in 64px and 36px columns (§1, §3).
  - **Motion,** including reduced motion: the palette opens in under one frame (§6), drag, toasts.
  - **Touch (B-M6):** rows of at least 44px in the drawer and on touch screens; toasts bottom-centre on phones.
- [ ] **Fonts are self-hosted** (bundled with the web app). No font CDN: Cloudflare only (Global Constraints), the click-to-page budget, and a CDN request would leak the `/invite/<token>` path in its `Referer`.
- [ ] Replace the §8 starter tokens in `index.css` with the `DESIGN.md` tokens; update §8 to point at `DESIGN.md`. In the same pass, fix B-M6: drawer rows ≥ 44px (`sidebar.tsx` uses `h-8` today) and toasts bottom-centre on phones (`router.tsx` places them `bottom-right` always). Restyle the server-rendered sign-in error page (`refuse()` in `oauth.ts`, hard-coded colours today) from the `DESIGN.md` values: neither the tokens nor `impeccable detect apps/web/src` reach it.
- [ ] Verify: screenshots of the Phase 1 screens, signed in with seeded data (`small` preset), in light and dark at 1440 and 390 wide; run `impeccable detect --json apps/web/src` and fix its findings.
- [ ] Commit `docs: product context and design system`.

### Task 2.1: Labels, priorities, comments, activity

**Files:**
- Worker: Modify `apps/worker/src/workspace/{schema.ts,apply.ts,rows.ts,snapshot.ts,hub.ts,dev-seed.ts}`.
  - `rows.ts`: `ENTITY_TABLE`, `ENTITY_COLUMNS`, `entityId` and `changeProjectId` for the new entities.
  - `snapshot.ts`: new `SCANS` entries, **appended only** (cursors index `SCANS` by position). Look `ISSUE_PAGE_SQL` up by entity: today it is `SCANS[SCANS.length - 1]`, which points at the wrong scan once anything is appended.
  - `hub.ts`: the version-skew reject (below).
  - `dev-seed.ts`: accept `priority`, labels, comments and activity.
- Packages: Modify `packages/sync/src/{protocol.ts,objects.ts,budgets.ts,constants.ts}` (`OP_SCOPE`, budgets, `PROTOCOL_VERSION`), `packages/domain/src/{entities.ts,roles.ts,validate.ts}`.
- Web: Modify `apps/web/src/store/{workspace-store.ts,persist.ts}` (the hard-coded entity lists, `entitySets`, `confirmed`, `visible`, `targetsOf`, `applyOp`; the store schema version), `apps/web/src/sync/sync-client.ts` (`projectOf` switches on op kind and needs every new kind; `label.*` is workspace scope).
- Worker: also Modify `apps/worker/src/workspace/migrate.ts` (strictly ascending versions).
- Seed: Modify `tools/seed/src/{generate.ts,load.ts,generate.test.ts}`.
- Test: `apps/worker/test/apply-v2.test.ts`, `apps/web/src/store/workspace-store.test.ts` (derived activity, store schema version); Modify `apps/worker/test/apply.test.ts` (the replay test extension) and `apps/worker/test/workspace-migrate.test.ts` (the rename). Delete the Phase 1 test `a workspace-scope transaction is invalid in Phase 1` (`apps/worker/test/apply.test.ts`), which this task makes false.

**Interfaces:**
- Produces: schema v2 (shapes from decisions 0003 and 0004):
  - `labels(id, name, color, archived_at)` — workspace-wide (a mirrored table after a split).
  - `issue_labels(issue_id, label_id, project_id TEXT NOT NULL, PRIMARY KEY (issue_id, label_id)) WITHOUT ROWID`.
  - `issues.priority INTEGER NOT NULL DEFAULT 0` (0 none, 1 urgent, 2 high, 3 medium, 4 low).
  - `comments(id TEXT PRIMARY KEY, issue_id, project_id TEXT NOT NULL, author_id, via, body, created_at, updated_at) WITHOUT ROWID`, plus index `comments(issue_id, created_at)` (the issue page and Task 4.1's "latest 20 comments" need it). `via TEXT` holds the agent's client name (null for a person), so a comment can show "Ana Ruiz (via Claude Code)" (spec, §5, Task 3.10). It is a non-key column, so it costs 0 extra rows (decision 0004's counting rule).
  - `activity(id, issue_id, project_id TEXT NOT NULL, actor, field, from_value, to_value, created_at, PRIMARY KEY (issue_id, created_at, id)) WITHOUT ROWID` — the clustered key replaces a separate `activity(issue_id, created_at)` index, so one activity row costs 1 row written instead of 3.
  - `TABLE_PLACEMENT`: `labels` → `"workspace"`; `issue_labels`, `comments`, `activity` → `"project"`.
  - New ops: `label.create`, `label.update` (workspace scope), `issue.addLabel`, `issue.removeLabel`, `comment.create`, `comment.update` (project scope); `IssuePatch` gains `priority`. `applyTransaction` writes one `activity` row per changed issue field.
  - Modelling (decision 0003; the budgets depend on it): `comment.create`, `issue.addLabel` and `issue.removeLabel` also set `issues.updated_at` and append a `sync_log` change for the issue (two changes per op); a label change writes one `activity` row with field `labels`, storing label **IDs**, never names (rule 7). `activity` is not a `sync_log` entity. `issue.create` writes no `activity` row (decision 0003): the issue page's "created the issue" line comes from `createdAt` and `creatorId`, and budget 9 assumes this.
  - `issue.addLabel` validates the label against the `labels` table (a mirror after a split). `label.create` and `label.update` write a mirrored table, so they call `onMirrorChanged` (rule 6).
  - `budgets.ts` (Task 2.1 column of decision 0003): `issue.create` 9, `issue.update` (one field) 7, `ISSUE_UPDATE_ALL_FIELDS_BUDGET` 11, `comment.create` 7, `comment.update` 3, `issue.addLabel` 7, `issue.removeLabel` 7, `label.create` 4, `label.update` 3.
- **Wire identities** (next to `entityName` in `protocol.ts`): `label` (id); `issue_label` (`${issueId}\u0000${labelId}`, the 1.2 composite rule); `comment` (id); `activity` (`${issueId}\u0000${createdAt}\u0000${id}`). `Change.projectId` is null for `label`.
- **`activity` values:**
  - `field` uses domain field names (`stateId`, `assigneeId`, `priority`, `title`, `description`, `labels`), not column names.
  - `from_value` and `to_value` are JSON text. Labels are a JSON array of label IDs (rule 7).
  - `actor` is the `Actor` JSON `{ userId, via }` (Task 2.6's `formatActor`).
  - The seed follows this format: today `tools/seed/src/generate.ts` uses column names in `ActivityField` and writes a bare user id as the actor.
- **Permissions** (`roles.ts`): `label.create` needs `issue.write`, so a member can create a label inline from the picker; `label.update` needs `project.manage`; `comment.*` needs `issue.write`, and only the author edits a comment.
- **Validation** (`validate.ts`): `commentBody` is 1–100,000 characters. A label name is 1–50 characters and unique case-insensitively (Task 3.2 resolves labels by name).
- **`labels.color`** is a palette **key** validated against `LABEL_COLORS` in `@filigree/domain`, never free hex, so chips follow the theme. Task 2.0's `DESIGN.md` gives each key its light and dark values. If this task lands before 2.0, it ships the key list and 2.0 fills in the values.
- **Activity reaches the client as a snapshot-only entity** (pre-flight B2):
  - `activity` is a project entity in the snapshot. It is paged by its primary key `(issue_id, created_at, id)`, has its own `SCANS` entry appended after `comment`, and is filtered by `project_id` like the other entities. It is still not logged (decision 0003, rule 9).
  - The client store **derives** activity lines for the changes it applies after the snapshot. Each `issue` `update` change gives one line per field in `data` except `updatedAt`: the old value comes from the confirmed row before the change, the actor from `change.actor`, the time from `data.updatedAt`. Each `issue_label` insert or delete gives a `labels` line. A resnapshot (`clearObject`) drops the derived lines along with the rows.
  - Cost: about 12 MB of activity per 10,000 issues in the snapshot (decision 0004) until Task 4.1 trims the snapshot to recent activity and adds the history endpoint. That is acceptable for Gate 2's own-team workspace.
  - Rejected: logging `activity` (+1 row per changed field breaks every decision 0003 budget); an unlogged `activity` change in fan-out (catch-up reads only `sync_log`, so a reconnecting client would miss it); a fetch on page open (breaks Task 2.8).
- **Label index.** The store keeps a per-issue `labelIds` index (a `Set` per issue, built from `issue_label` rows). Task 3.3's `compileToPredicate` takes `IssueView & { labelIds }`, and Task 2.5 groups by label from it.
- **A transaction with no changes** (for example removing a label that is not on the issue) is acked with `syncId` = the object's current `max(sync_id)`. It still writes its `applied_tx` row (1 row). Today `apply.ts` reads `changes[changes.length - 1]!.syncId`, which throws, and `hub.commit` turns that into a permanent `internal` reject.
- **Shape change:** bump `PROTOCOL_VERSION`. Add the client store schema version (in `persist.ts`): when it differs from the stored one, clear `entities` and the cursors, keep the outbox, and resnapshot on the next start (see the Phase 2 rules above).
- **Version skew** (final review A-M3; this task makes it reachable): a frame that is JSON with `t: "tx"` and a string `tx.id` but fails the schema gets `reject { code: "invalid" }`. A frame that is not JSON or has no id still closes with 1007. A reject message carries the zod path.
- **Snapshot answers other than 401/403** (B-M5): 400 → restart the snapshot from page 1 (`clearObject`); 404 → treat the object as removed; a body that does not parse → the update-required path.
- **Liveness** (offline-fix m5, m6): arm the liveness deadline on socket open too, so a new socket on a dead link is caught. Clear a tx deadline only on that tx's `ack` or `reject`, or after `KEEPALIVE_MS + LIVENESS_TIMEOUT_MS`, not on any frame.
- **Seed and the staging `loadtest` workspace** (C-M6, seed minors):
  - `generate.ts`: a comment's `updated_at` is at most its issue's `updated_at`; activity `from`/`to` follow the format above; ids are unique (add a test).
  - Top up `loadtest` with **comments only**: 2 per issue, about 20,000 rows, one quiet day, through `load.ts --tables comments` against the existing workspace, at most 100 rows per request. Full comments plus activity would be over 100,000 rows a day. Spread any activity over several days, or keep it small.
- [ ] Tests:
  - `update writes one activity row per changed field`; `only the comment author can edit a comment`; `removing a label that is not on the issue is a no-op, not an error`;
  - `a no-op transaction is acked and replays`;
  - `rows written stay in budget` (every op kind above, plus a one-field `priority` patch and the all-fields patch);
  - `a workspace-scope op in a project-scope transaction is invalid` (moved here from Task 1.2: `label.create` is the first workspace-scope op kind; checked by `parseClientMessage` and by apply);
  - `the snapshot carries activity, and the store derives lines for later field and label changes`;
  - `a store written by the previous schema resnapshots and keeps its outbox`;
  - `a tx frame that fails the schema gets reject invalid`; `a reject message carries the zod path`;
  - snapshot answers: `400 restarts from page 1`, `404 drops the object`, `an unparseable body goes to update-required`;
  - Task 1.6's `replaying sync_log rebuilds issues` is extended to comments and label links (rule 9);
  - carried from Phase 1: `migrate` asserts strictly ascending versions; rename the stale `user_version` test (`apps/worker/test/workspace-migrate.test.ts`); an unknown `projectId`; a replay with `rowsWritten` 0;
  - seed: `generated ids are unique`.
- [ ] Implement → tests pass → commit `feat: labels, priorities, comments and activity`.

### Task 2.2: Members, roles and invite links

**Files:**
- Worker: Create `apps/worker/src/routes/{invites.ts,members.ts}`; Modify `apps/worker/src/db/schema.ts` (D1: `invites`, below; a `workspace_memberships(user_id)` index), `apps/worker/package.json` (`db:generate` hard-codes `--name init`: fix it **before** generating `0001_*`, the first D1 migration after init), `apps/worker/src/workspace/{apply.ts,object.ts,hub.ts}`, `apps/worker/src/auth/oauth.ts` (invite bypass), `apps/worker/src/routes/{workspaces.ts,me.ts}` (`createWorkspace` rollback, `/api/me` paging), `apps/worker/src/routes/{sync.ts,snapshot.ts}` (401 on a user-id mismatch), `apps/worker/src/app.ts` (mount `invites` and `members`), `packages/sync/src/{protocol.ts,objects.ts,budgets.ts,constants.ts}`.
- Web: Create `apps/web/src/routes/invite.$token.tsx` (the invite page), `apps/web/src/routes/{settings.tsx,settings.members.tsx,settings.projects.tsx}`, `apps/web/src/components/shell/project-dialog.tsx`; Modify `apps/web/src/components/shell/sidebar.tsx` (Projects "+", Settings), `apps/web/src/router.tsx`, `apps/web/src/lib/session.ts`, `apps/web/src/sync/sync-client.ts` (`projectOf` for the new kinds), `apps/web/src/store/workspace-store.ts` (`targetsOf` and `applyOp` for the new kinds).
- Test: `apps/worker/test/invites.test.ts`, `apps/worker/test/members.test.ts`, `apps/web/e2e/invite.spec.ts`.

**Interfaces:**
- **D1 `invites`:** `invites(id, workspace_id, token_hash UNIQUE, role, created_by, created_at, expires_at, used_count, max_uses, signups INTEGER NOT NULL DEFAULT 0, CONSTRAINT invites_signups_max CHECK (max_uses IS NULL OR signups <= max_uses))`. The `CHECK` is named in the Drizzle schema, so "only that `CHECK` failure maps to `signup_not_allowed`" is an exact match on `invites_signups_max`, not `/CHECK/`.
- **Invite routes:**
  - `POST /api/w/:id/invites` `{ role: Exclude<Role,"owner">; maxUses?: number }` → `{ url }`: `<origin>/invite/<token>`. The token is 32 random bytes, base64url without padding (always 43 characters of `[A-Za-z0-9_-]`), stored as its SHA-256 hash; it expires in 7 days. No `maxUses` means no limit (`max_uses` null). Only admins and owners create invites. The caller's role lives only in the workspace object, so the route asks the object (one RPC); D1 keeps no role.
  - `GET /api/invites/:token` → `{ workspaceName, inviterName, role, status: "valid" | "expired" | "used_up" }`. It needs no session, so the signed-out page can render, and it reads only D1.
  - `POST /api/invites/:token/accept` (signed in) → `{ workspaceId, slug }`. It adds the member in the object **first**, through the RPC `addMember({ userId, name, image, role })`, then the D1 membership (retry-safe: both idempotent). `addMember` inserts and **logs** the member (so other clients see them) and calls `onMirrorChanged`. It cannot be a client op, because the actor is not yet a member and apply rejects non-members. It shares the member upsert with `devAddMember`, which stays unlogged by design.
- **Invite page** (§7, `invite.$token.tsx`): shows the workspace name, the inviter and the role from `GET /api/invites/:token`. Signed out, it shows a sign-in button per provider that starts at `GET /api/auth/:provider?invite=<token>`. Signed in, it shows **Join workspace**; the app accepts only on that click, never on page load, so a link cannot make a signed-in user join silently. After accepting, the app refreshes `/api/me` and navigates to `/w/<slug>`.
- **Ops and payloads** (all workspace scope):
  - `member.setRole { userId, role }`. Only an owner may grant or take `owner`. The last owner cannot be removed or downgraded.
  - `member.remove { userId }`. It also deletes that user's `project_members` rows; otherwise a later re-invite silently restores private-project access.
  - `project.create { projectId: uuid, key, name, visibility }`. It inserts the project's `counters` row and its `workflow_states` through one `createProject(db, …)` function that `WorkspaceObject.init` also uses; there is no second copy. `createProject` gives the default states their ids and positions.
  - `project.update { projectId, patch: { key?, name?, visibility? } }`.
  - `project.setMembers { projectId, userIds }` (replaces the whole set). A call that changes nothing is a no-op transaction (Task 2.1's rule).
  - Task 3.10's `create_project` and `update_project` use these payloads.
  - Bump `PROTOCOL_VERSION` (new op kinds).
- **Member removal runs through HTTP, not the socket.** `DELETE /api/w/:id/members/:userId`: the Worker asks the object for a dry-run verdict (`checkRemoval` RPC: permission and last owner), deletes the D1 membership row, then calls `submit` with the `member.remove` op. If that submit is rejected, the Worker re-inserts the D1 row. The D1 row goes first, the reverse of an invite's order, so removal fails closed at the Worker for new connections (decision 0004). The socket path never accepts `member.remove` (`parseClientMessage` rejects it there). Reason: apply runs synchronously inside `transactionSync` and the hub's commit path has no `await`, so a socket op cannot delete in D1 first, and a D1 delete before a failed validation would lock out a user who stays a member.
- Every op that writes `members`, `projects` or `project_members` calls `onMirrorChanged` (rule 6), which runs `refreshVisibility` (1.7): adding a member (invite accept), `member.remove`, `member.setRole` (upgrades as well as downgrades), `project.create`, `project.update` and `project.setMembers`, including visibility changes. After a split (4.3) the same hook pushes to the hosts before the `ack`.
- The new-member gap is settled (option B, user 2026-12-12; Tasks 1.2, 1.7, 1.8, 1.10, 1.11, e2e in 1.12): invite accept, `member.setRole`, `member.remove`, `project.update` and `project.setMembers` reach a user's open sockets as a `visibility` message through `onMirrorChanged` → `refreshVisibility`, and the client backfills gained projects (`snapshot?projects=`) and drops lost ones. Nothing new to build here beyond calling the hook.
- **Socket attachment cap** (this task makes it reachable: `project.create`). Owner and admin sockets store every visible project id, and workerd refuses an attachment over 16,384 bytes (about 420 UUIDs). Store `visibleProjectIds: null` (meaning "all") for owners and admins; fan-out and `visibility` messages read the project list when they need it. In `hub.commit`, catch and log errors that happen **after** the commit (for example in `refreshVisibility`), so that the `ack` and the broadcast still go out (final review A-M1/F4).
- **Settings UI** (§7; Gate 2 needs it, since nothing else creates invites, projects or labels):
  - `settings.tsx`: the settings sub-nav (§7), linked from the sidebar.
  - `settings.members.tsx` (admins and owners only): create an invite link with a role and a max-uses value, then copy it; list the members; change a role; remove a member (through the `DELETE` route above).
  - The sidebar's Projects "+" opens `project-dialog.tsx`: create a project with key, name and visibility.
  - `settings.projects.tsx`: rename, re-key, visibility, members.
  - Router entries go in `router.tsx`.
- **Session hardening** (carried from 1.7 and 1.12):
  - The client sends its expected user id on the socket upgrade and on the snapshot request (a header). The Worker answers 401 when it does not match the session's user, and the client treats that as 4401.
  - Sign-out also asks each object of the user's workspaces to close that user's sockets.
  - B-M2: before wiping the store at session end, count `store.pendingTransactions()`; after the next sign-in, show "n unsent changes were discarded" when n > 0.
- **D1 carries:** catch and log errors in the `createWorkspace` rollback; page `GET /api/me` or cap its list.
- **Budgets** (decision 0003's counting rules; Phase 2 rules above): `member.setRole` 3; `member.remove` 3 plus 2 per `project_members` row deleted (the delete and its change); `project.create` about 21 (project 3 for the row and its `id` and `key` autoindexes, counter 1, 5 states × 2, 6 changes, `applied_tx` 1; measure it, it is admin-rare); `project.update` and `project.setMembers` derived the same way.
- **Invite bypass of the sign-up allowlist** (user ruling 2026-12-12; the allowlist is Task 1.4's):
  - Opening an invite link while signed out starts sign-in with the invite token: `GET /api/auth/:provider?invite=<token>` stores it in the short-lived state cookie next to the state and PKCE verifier, as a fourth `.`-separated part (`provider.state.verifier.token`; the token contains no `.`). **The start route accepts `invite` only if it matches `^[A-Za-z0-9_-]{43}$`** (the token encoding above); anything else is ignored, and sign-in goes on without an invite.
  - In the callback, the invite lookup (`invites` by `token_hash`) is a second SELECT in the same `DB.batch` as the account/user lookup, so the callback stays at one D1 read and one batched write (decision 0005). Today that lookup is a single `.first()`; it becomes a `DB.batch` of two statements.
  - At rule 3 only, a new user whose verified email is outside the allowlist is admitted if that invite is valid: not expired and, when `max_uses` is set, both `used_count` and `signups` below it. Rule 3's verified-email check still comes first.
  - **A bypass sign-up is counted.** When the invite is what admits the user, the callback's existing write batch also runs `UPDATE invites SET signups = signups + 1 WHERE id = ?`. If the `CHECK` fails (the last sign-up slot was taken in the meantime), D1 rolls the whole batch back, so no user or session is created, and the request gets `signup_not_allowed`. **Only that `CHECK` failure maps to `signup_not_allowed`**; any other batch failure (for example a unique-email race) gets Task 1.4's generic `sign_in_failed`. Without the count, a leaked invite would admit any number of sign-ups until it expires. A race on `used_count` at accept is acceptable: it admits at most one extra member.
  - **Redirect.** When the invite row was found, the callback redirects to `/invite/${token}?signed-in=1`, built on the server from the validated token; otherwise to `/?signed-in=1`. The `signed-in` marker is what makes the app wipe the previous user's cached data before anything reads it (Task 1.12); `session.ts` handles it on any path. It never redirects to a URL taken from the query or the cookie. Accepting the invite (`POST /api/invites/:token/accept`) then consumes a use, as above.
- [ ] Tests: `accepting an invite adds the member with its role`; `accept is idempotent`; `expired or used-up invite → 410`; `GET /api/invites/:token reports valid, expired and used_up without a session`; `member cannot create invites (403)`; `the last owner cannot be removed or downgraded`; `only an owner can grant owner`; `removing a member deletes their project_members rows`; `a rejected removal re-inserts the D1 row`; `member.remove over the socket is invalid`; `removed member's socket closes 4403` (a regression guard: Task 1.7 already makes it pass); `project.create and init share createProject`; `an owner with 500 projects can connect`; `an error after the commit still sends the ack and the broadcast`; `a socket or snapshot with another user's id gets 401`; `sign-out closes the user's sockets`; `rows written stay in budget` (the kinds above); D1: `token_hash` and email uniqueness, and membership cascades.
- [ ] Tests, invite bypass (allowlist set, provider mocked as in 1.4):
  - `invite link lets an outsider sign up past the allowlist` — an email outside the list with a valid invite gets a user and a session, and lands on the invite link;
  - `an invite sign-in lands on the invite page with the marker` — the redirect is `/invite/<token>?signed-in=1`;
  - `expired or used-up invite does not bypass the allowlist` — `signup_not_allowed`, no `user` row;
  - `a bypass sign-up still requires a verified email` — an unverified GitHub email with a valid invite → `email_not_verified`, no `user` row;
  - `a single-use invite admits only one bypass sign-up` — with `max_uses = 1`, the first outsider signs up and `signups` becomes 1; a second outsider with the same invite → `signup_not_allowed`, no `user` row. And for two sign-ups whose reads both ran first: a batch with the `signups` update past `max_uses` fails the `CHECK` and leaves no `user` or `session` row;
  - `a malformed invite parameter is ignored` — `invite=https://evil.example`, `invite=../x` and a 42-character token: no invite in the state cookie, and a listed user's callback redirects to `/?signed-in=1`;
  - Task 1.4's `callback does one D1 read and one batched write` gains the invite case: a sign-up with an invite makes 1 read (one `batch` of SELECTs) and 1 write `batch`.
- [ ] e2e: `an owner invites a second user who joins and sees the project` (the owner creates the link in Settings → Members; the second user opens it, joins, and sees the project's issues).
- [ ] Implement → pass → commit `feat: members, roles and invite links`.

### Task 2.3: Attachments and avatars through the R2 binding (optional)

*Rewritten 2026-12-13 (user ruling): R2 stays optional, but it is reached only through the Workers binding, so every R2 operation passes Filigree's own guards. Why: R2 has no blocking spend limit (Cloudflare's spend limits cover Workers and Durable Objects, not R2) and budget alerts only send email, so the hard stop has to live in our code. Decision 0006 records it.*

**Files:**
- Worker: Create `apps/worker/src/routes/{attachments.ts,avatars.ts}`, `apps/worker/src/attachments/{sniff.ts,body.ts,headers.ts}` (the type allowlist, the counted body, the download headers), `apps/worker/src/quota/{object.ts,stub.ts}` (`QuotaObject` and its one stub accessor), `apps/worker/src/config/attachments.ts` (the limits); schema v5 `attachments(id, issue_id, project_id TEXT NOT NULL, name, content_type, size, uploader_id, created_at, removed_at)` (`TABLE_PLACEMENT` `"project"`: attachments live in the project's host; the R2 key prefix stays per workspace, so a split never copies R2 objects); ops `attachment.add`, `attachment.remove` (project scope); the next D1 migration adds `user.avatar_version INTEGER` and `user.avatar_size INTEGER`. Modify `apps/worker/src/{env.ts,index.ts,app.ts}` (`QUOTA` binding, export `QuotaObject`, mount the routes), `apps/worker/src/routes/me.ts` (`features.attachments`, the avatar URL), `apps/worker/src/db/schema.ts`, `apps/worker/src/workspace/{schema.ts,apply.ts,object.ts,hub.ts,cross-project.ts}` (`hub.ts`: the after-commit delete of a removed attachment), the entity lists Task 2.1 extended (`rows.ts`, `SCANS`, the store), `apps/worker/wrangler.jsonc`, `apps/worker/package.json` (`dev` runs `wrangler dev --env local`), `apps/worker/vitest.config.ts`, `eslint.config.js` (the quota stub module), `packages/domain/src/{entities.ts,roles.ts,validate.ts}` (the attachment entity, who may add and remove, file-name validation), `packages/sync/src/{protocol.ts,objects.ts,budgets.ts,constants.ts}`, `scripts/load-staging.ts` (the attachment load), `docs/decisions/0003-write-cost.md` (the quota rows in the reserve).
- Web: Create `apps/web/src/lib/upload.ts`, `apps/web/src/routes/settings.profile.tsx`; Modify `apps/web/src/routes/settings.tsx` (Profile entry), `apps/web/src/router.tsx`, `apps/web/src/store/workspace-store.ts` (the attachment entity; rows with `removed_at` are hidden), `apps/web/src/sync/sync-client.ts` (`projectOf` for `attachment.remove`, Task 2.1's rule), `apps/web/playwright.config.ts` (`wrangler dev --env local`, and `d1 migrations apply` with the same `--env`).
- Docs: Create `docs/decisions/0006-attachments.md`.
- Test: `apps/worker/test/{attachments,avatars,quota}.test.ts`, `apps/web/e2e/avatar.spec.ts`.

**Interfaces:**
- **Binding only.** `env.FILES?: R2Bucket` is the only way to R2. There are no `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_ACCOUNT_ID` or `R2_BUCKET` settings, no S3 endpoint and no `aws4fetch`. The bucket is private: no `r2.dev` public URL and no custom domain (the setup guide says so, Task 4.7).
- **Wrangler.**
  - Remove the top-level `r2_buckets` from `apps/worker/wrangler.jsonc`, so the default config declares no R2 (Global Constraints).
  - **`env.staging` declares `FILES` → bucket `filigree-staging-files`** (user ruling 2026-12-13; bindings are not inherited, so it sits under `env.staging` only).
  - **`env.local`** (never deployed) declares `FILES` → a local bucket `filigree-local-files` and repeats the other bindings and vars. `wrangler dev --env local` serves it on Miniflare's local R2: `pnpm dev` and Playwright's web server use it, so local work and the e2e tests have attachments on. A plain `wrangler dev` stays the R2-off case.
  - Add the `QUOTA` Durable Object binding (`class_name: "QuotaObject"`) at the top level, and repeat the binding under `env.staging` and `env.local`. Add the migration tag with `new_sqlite_classes: ["QuotaObject"]` **at the top level only**: Durable Object migrations are inherited (the config's own comment), and a staging list with only the new tag would not match the deployed `v1`.
  - Update the config comment and `env.ts` that say staging has no R2.
  - **Order:** the user enables R2 on the account and the controller creates `filigree-staging-files` (`wrangler r2 bucket create`) **before this task's commit is pushed** to `main`; otherwise `deploy-staging` fails on the missing bucket. Check once that CI's `CLOUDFLARE_API_TOKEN` can deploy a Worker with an R2 binding (it is a Cloudflare API token for deploys, not an R2 S3 token, so Task 4.7's rule against R2 API tokens does not apply to it).
- **Upload.** `POST /api/w/:id/issues/:issueId/attachments`. The body is the raw file. Headers: `Content-Length` (required), `Content-Type` (advisory: the stored type is the sniffed one), `X-Filename` (the file name, URL-encoded). Checks, in this order:
  1. the session; workspace membership with a role that may edit the issue; the issue visible to the caller (through `cross-project.ts`; an issue the caller cannot see is 404);
  2. before any body read: `X-Filename` valid (decoded, 1–255 characters with no control characters or path separators, else 400); `Content-Length` present (missing → 411) and ≤ `MAX_FILE_BYTES` (else 413);
  3. the first bytes, sniffed against an allowlist: PNG, JPEG, GIF, WebP, MP4, WebM, PDF. Never SVG, HTML or anything else, whatever the declared type (else 415). The sniffed type becomes `content_type`;
  4. a reservation in the quota object (below): over a cap → 429 `{ error: "attachments_limit", limit: <name> }`, or 507 `{ error: "attachments_limit", limit: "storage" }` for stored bytes.

  Then:
  - `FILES.put(key, body)` with a known length: the sniffed first chunk and the rest of the request body are piped into a `FixedLengthStream(contentLength)`, so R2 gets a stream of known length and the bytes are counted again on the way. A body longer (or shorter) than declared errors the stream and aborts the put.
  - Then the Worker submits `attachment.add` to the workspace object through `submit`, as a server-built transaction with the caller as actor. **The client never sends `attachment.add`**: `parseClientMessage` rejects it on the socket, as it rejects `member.remove` (Task 2.2).
  - **Failures.** On a put failure, `FILES.delete(key)` (free; R2 may have stored the object before the Worker saw the error), then release the reservation. On an add failure, delete the object and release. If `reserve` itself fails or its answer is lost, nothing is released (fail closed; Task 4.2's reconcile corrects the bytes).
  - The response is the new attachment row (other clients get it by fan-out).
- **Key.** `<workspaceId>/att/<attachmentId>`, with `attachmentId` a random UUID made by the Worker; `attachmentKey(workspaceId, attachmentId)` derives it, so the row stores no key. Not a content hash: hashing 10 MB would exceed 10 ms of CPU.
- **Download.** `GET /api/w/:id/files/:attachmentId`: the session and the visibility of the attachment's issue (looked up through `cross-project.ts`; after a split, Task 4.3 routes the lookup to the host). A removed or invisible attachment is 404. Then one Class B operation is counted in the quota object; over the monthly cap → 503 `{ error: "attachments_limit", limit: "monthly_downloads" }`. Then `FILES.get` is streamed back with the stored `content_type`, `Content-Length` and these headers:
  - `X-Content-Type-Options: nosniff`;
  - `Content-Security-Policy: sandbox; default-src 'none'`;
  - `Content-Disposition`: `inline` for images, `attachment` otherwise, with `filename*=UTF-8''…`;
  - `Cache-Control: private, max-age=31536000, immutable` (an attachment never changes).

  A single `Range` header is honoured (`FILES.get(key, { range })`, 206) so video can seek; each ranged read counts as one Class B operation.
- **Avatars.** `PUT /api/me/avatar` takes the same path: the same headers without `X-Filename`, images only (PNG, JPEG, GIF, WebP), the same caps, key `avatars/<userId>` (overwritten). It sets `user.avatar_version` (the upload time) and `user.avatar_size` in D1; the stored-bytes counter moves by the new size minus the old `avatar_size`. `GET /api/avatars/:userId?v=<avatar_version>` serves it with the download headers above (inline, immutable: a new avatar has a new `v`) to signed-in users who share a workspace with that user (one D1 read on `workspace_memberships`; anyone else gets 404). **Each avatar read counts one Class B operation in the quota object**; at the cap it answers 503 and the client falls back to the provider image. `GET /api/me` reports the avatar URL as the user's image when it is set and R2 is on, otherwise the provider's `image`, which is never overwritten. `members.image` is still a copy made at join time, so a new avatar does not reach workspaces the user already belongs to. Say so in the UI next to the avatar upload; refreshing the copies is not in this task.
- **Quota object.** One `QuotaObject` per deployment, named `quota`. Its stub comes only from `quotaStub(env)` in `apps/worker/src/quota/stub.ts`; `eslint.config.js` adds that file to the DO-stub rule's ignores (the one exception to split rule 3, Global Constraints). It holds exact counters in two tables:
  - `usage` (one row): `stored_bytes` (+ on add, − on remove), `month` with `class_a_month` (uploads and lists this calendar month, UTC) and `class_b_month` (downloads and heads), `day` with `uploads_day` (uploads in the deployment today, UTC);
  - `user_uploads(user_id PRIMARY KEY, hour, count) WITHOUT ROWID` (no autoindex, so a first upload writes 1 row here, not 2): uploads per user in the current hour. A row is reset in place when its hour changes, so the table never grows past the number of uploaders.

  A counter whose period has passed reads as 0 and is reset by the next write. RPCs: `reserve(userId, bytes)` → `ok` or the limit hit; `release(bytes)`; `removed(bytes)`; `countRead()` → `ok` or the limit hit; the sweep and `reconcile` for Task 4.2.
  - **Upload reservations are written at once**, so the upload caps are exact. A release returns the bytes only: the upload still counts against the rate limits (a failed put may still have been a Class A operation, and failing cannot be used to dodge a limit).
  - **Download counts are kept in memory** and flushed by an alarm 5 minutes after the first unflushed count (the alarm is armed only while there are unflushed counts), so they do not spend a row each; the in-memory count still enforces the cap between flushes.
  - **What a download count can lose.** An idle object is evicted from memory within seconds to a couple of minutes, and a pending alarm does not keep it there, so in a quiet deployment most unflushed counts are dropped. The bound: a reader who keeps the object awake is counted and flushed; reads spaced more than about 10 s apart can go uncounted, at most about 8,600 a day (about 270,000 a month, about 5 % of `MONTHLY_DOWNLOADS`). The worst case stays under the free 10M Class B operations, and on the Free plan the Workers limit of 100,000 requests a day (about 3.1M a month) keeps downloads under the cap anyway. Accepted, and stated in decision 0006.
- **Limits** are constants in `apps/worker/src/config/attachments.ts`:
  - `MAX_FILE_BYTES` = 10 MB;
  - `STORAGE_CAP_BYTES` = 8 GB (free tier: 10 GB-month, the average of each day's peak);
  - `MONTHLY_UPLOADS` = 500,000 (half of the free 1M Class A operations a month);
  - `MONTHLY_DOWNLOADS` = 5,000,000 (half of the free 10M Class B operations a month);
  - `USER_UPLOADS_PER_HOUR` = 30;
  - `DEPLOYMENT_UPLOADS_PER_DAY` = 300 (controller ruling 2026-12-13: a day at the cap writes 1,800 rows for uploads, 18 % of decision 0003's 10,000-row reserve; about 21 % with the download flushes, below).

  `attachmentLimits(env)` reads vars of the same names: a deployer may lower any limit, never raise it (each value is `min(constant, var)`). A var is valid when it is a whole number ≥ 0; 0 switches that path off; a missing or invalid var means the constant. The Workers request limit (100,000 a day) is reached before `MONTHLY_DOWNLOADS`; the cap is still enforced.
- **Remove.** `attachment.remove { attachmentId }` (project scope; the uploader or a role that may edit the issue). It is soft, per the Global Constraints: the row gets `removed_at` and the logged update makes clients hide it; the snapshot leaves removed rows out. Apply is synchronous and cannot await `FILES.delete`, so **after the commit the committing object** (`hub.commit`'s after-commit step, on both the socket and `submit` paths, like Task 2.4's notification write) runs `FILES.delete` and calls `quotaStub(env).removed(bytes)`, both best effort. After a split the committing object is a `ProjectObject` (Task 4.3 carries this). A failed delete is left to Task 4.2's cleanup, which also reconciles stored bytes against `FILES.list` once a day.
- **Off switch.** Without `FILES`:
  - `GET /api/me` reports `features.attachments: false`;
  - the upload, download and avatar routes answer 501 `{ error: "attachments_disabled" }`;
  - `attachment.add` is `invalid` in apply (not only hidden in the UI);
  - the UI hides the attach and avatar controls;
  - avatars fall back to the provider image (an `/api/avatars/` URL is ignored while `features.attachments` is false).
- **Shape change:** a new entity and new op kinds, so bump `PROTOCOL_VERSION` and the store schema version (Phase 2 rules).
- **Budgets:** `attachment.add` 4, `attachment.remove` 3 (Phase 2 rules; re-measure).
  - **Quota object rows written:** 2 per upload (`usage` and the user's `user_uploads` row, one `transactionSync`), 1 per release, 1 per remove, 1 per download flush (at most 288 a day), 1 per daily reconcile, plus Task 4.2's sweep state (1 per list page). One upload therefore writes 6 rows (4 in the host, 2 in the quota object).
  - Add them to decision 0003's 10,000-row reserve: a typical day (tens of uploads) costs a few hundred rows, and a day at `DEPLOYMENT_UPLOADS_PER_DAY` (300) costs 300 × 6 = 1,800 rows (18 % of the reserve), plus at most 288 download-flush rows (2,088, about 21 %).
  - **Requests** (each RPC on a stub is one billed object request, decision 0004): an upload is 1 Worker request plus 3 object requests (the visibility lookup, `reserve`, `submit`; +1 for `release` on a failure); a download is 1 Worker request plus 2 object requests (the attachment and visibility lookup, `countRead`); an avatar read is 1 Worker request, 1 D1 read and 1 object request; a remove adds 1 object request (`removed`). Downloads spend the same 100,000 object requests a day that sync uses.
  - Decision 0006 states these; Task 4.10's simulated day includes uploads and downloads.
- **Client.** `apps/web/src/lib/upload.ts`: `uploadAttachment(workspaceId, issueId, file, signal)` and `uploadAvatar(file, signal)`. They send the `File` itself as the `fetch` body: the browser streams it from disk and sets `Content-Length` (a `ReadableStream` body would go out chunked, without a length, and get 411). They refuse a file over 10 MB or of a type outside the allowlist before sending (the server still decides) and map 400/411/413/415/429/501/503/507 to messages. `fetch` has no upload progress, so an upload shows an indeterminate state in its own UI (its row or the avatar control), never a navigation spinner. Settings → Profile (`settings.profile.tsx`) holds the avatar upload. The issue page's attach control belongs to Task 2.6.
- [ ] The Vitest pool config (`apps/worker/vitest.config.ts`) gets a Miniflare `r2Buckets` binding for `FILES` and the `QUOTA` Durable Object. There is one pool: a test for a missing binding calls `app.fetch(req, { ...env, FILES: undefined })` instead of using a second pool. Cap tests lower the limits through vars rather than uploading gigabytes.
- [ ] Tests (local and CI, on the Miniflare R2 binding):
  - `upload then download round-trips the bytes`;
  - each guard refuses: `invalid X-Filename → 400`; `missing Content-Length → 411`; `over MAX_FILE_BYTES → 413`; `SVG, HTML and a renamed executable → 415` (whatever the declared type); `each upload rate and monthly cap → 429 with its limit name`; `MONTHLY_DOWNLOADS → 503 monthly_downloads`; `over STORAGE_CAP_BYTES → 507`;
  - `a body longer than Content-Length aborts the put` (no object, reservation released);
  - `a failed put deletes the key and releases`; `a failed reserve releases nothing`;
  - `upload and download refuse an issue the caller cannot see`; `a viewer cannot upload`;
  - `download sends nosniff, the sandbox CSP, the right Content-Disposition and immutable caching`; `a Range request gets 206`;
  - `without the FILES binding, upload, download and avatar routes return 501 attachments_disabled`; `without the FILES binding, attachment.add is invalid`;
  - `attachment.add over the socket is invalid`;
  - `a failed add deletes the object and releases the reservation`;
  - `attachment.remove deletes the object and subtracts its bytes`, on the socket path and the `submit` path;
  - `a var lowers a cap but cannot raise it`; `a var of 0 switches that path off`;
  - `the monthly counters reset at the month boundary` (and the hourly and daily ones at theirs);
  - `download counts flush and survive an object restart up to the last flush`; `an idle gap loses only the unflushed count`;
  - `an avatar is served only to users who share a workspace`; `a new avatar changes the URL`; `avatar reads are counted, and at the cap answer 503`;
  - `rows written stay in budget` (both ops, and the quota object's rows per upload and per flush);
  - `a store written by the previous schema resnapshots and keeps its outbox`.
- [ ] e2e (`apps/web/e2e/avatar.spec.ts`, on `env.local`): upload an image as the avatar in Settings → Profile and see it render. (The attach-an-image e2e is Task 2.6's, with the attach control.)
- [ ] **Staging attachment load** (`scripts/load-staging.ts`, runs in `deploy-staging` on every push once staging has `FILES`): after the warm-ups, 3 uploads of 100 KB by the owner, 20 downloads, then `attachment.remove` of the 3, so staging storage does not grow. The upload and download routes are gated by the 10 ms rule (they stay under 100 invocations, so no p99 rule). 3 per push leaves room for 10 pushes an hour under `USER_UPLOADS_PER_HOUR` and 100 a day under `DEPLOYMENT_UPLOADS_PER_DAY`; a 429 `user_uploads_per_hour` or `deployment_uploads_per_day` skips the attachment load for that run with a printed warning, and any other failure fails the run. Rows per push: 3 × 6 + 3 × 4 + 1 ≈ 31.
- [ ] **Staging (controller and user steps, before and after the push):**
  - before the push: the user enables R2 on the account and sets a budget alert (e.g. $1); the controller creates `filigree-staging-files` (see Wrangler above);
  - after the push: the controller checks the deploy;
  - a short manual check: an upload and a download; the 413 guard; a cap hit, by temporarily setting `USER_UPLOADS_PER_HOUR = 1` as a dashboard var (remove it afterwards, or the CI load gets 429s); one 10 MB upload and download, with their CPU time read from the SQL API's `events.workersInvocations` (`cpuTimeUs`; the Tail Worker was retired). The CPU cost of streaming through the Worker is not documented, so it is measured here; a warm 10 MB upload or download over 10 ms is a finding that blocks the task. *Done 2026-12-14 (decision 0006, "Staging"): warm 10 MiB upload 5.3–5.6 ms, download 3.6 ms; the cap hit is left to the unit tests, and the budget alert is confirmed at Gate 2.*
  - Record the results in decision 0006.
- [ ] **Decision record** `docs/decisions/0006-attachments.md`:
  - the binding-only rule;
  - the limits and why each sits below the free tier. Calendar months (UTC) need not line up with R2's billing period; halving the monthly caps keeps any billing period at or under the free tier, since two half-months add up to at most one. With 300 uploads a day, `MONTHLY_UPLOADS` (500,000) cannot be reached: the daily cap is the upload guard that binds;
  - the threat model, and what each guard stops: a member filling the bucket or the monthly operations; a hostile file served from our origin; a leaked URL; **open sign-up** (with no allowlist, anyone with a Google or GitHub account can create a workspace and use the deployment-wide caps, 300 uploads a day and 8 GB; the deployer's levers are the sign-up allowlist and lowering the caps through vars); **download floods** (no per-user download limit: one member looping downloads is bounded only by the account's daily request limits, the same as any other route);
  - the exception to split rule 3 (decision 0004): `apps/worker/src/quota/stub.ts` is the one module outside `cross-project.ts` that gets a Durable Object stub;
  - what remains: bugs in the counters; download counts dropped when the idle object is evicted (the bound above); uploads made by hand in the dashboard; with the budget alert as the backstop;
  - the rows written per upload (6) and at the daily cap (300 uploads: 1,800 rows, 18 % of decision 0003's 10,000-row reserve, plus at most 288 download-flush rows, about 21 % in all), the object requests per upload and per download, and why the daily cap is 300 (controller ruling 2026-12-13).
- [ ] Implement → pass → commit `feat: attachments and avatars through the R2 binding`.

### Task 2.4: In-app notifications

**Files:** Create `apps/worker/src/workspace/notify.ts` (recipients and the write), `apps/worker/src/routes/notifications.ts`, `apps/web/src/routes/inbox.tsx`; schema v4 `notifications(id, user_id, project_id, issue_id, kind, actor, created_at, read_at, PRIMARY KEY (user_id, created_at, id)) WITHOUT ROWID` (clustered, 1 row written per recipient, decision 0003; `project_id` lets the inbox hide a project the user can no longer see, decision 0004; `TABLE_PLACEMENT` `"workspace"`); Modify `apply.ts` (`notification.markRead`), `hub.ts` and `object.ts` (the write after the commit, on the socket path and the `submit` RPC path; `listNotifications` RPC), `packages/sync/src/{protocol.ts,objects.ts,budgets.ts,constants.ts}`, `apps/web/src/sync/sync-client.ts` (the push), `apps/web/src/components/shell/sidebar.tsx` (Inbox row), `apps/web/src/router.tsx`, `apps/web/src/store/workspace-store.ts` (`notification.markRead` in `targetsOf` and `applyOp`), `apps/worker/src/app.ts` (mount `notifications`), `apps/worker/wrangler.jsonc` and `apps/worker/src/{index.ts,env.ts}` (remove the Queue), `eslint.config.js`, `spikes/write-cost/scripts/run.ts`, `docs/decisions/0003-write-cost.md`. Test: `apps/worker/test/notifications.test.ts`, `apps/web/e2e/inbox.spec.ts`.

**Interfaces:**
- **First, before any other code:** ESLint rule 3 (Global Constraints) also catches `idFromString`, `newUniqueId` and computed access (`ns["getByName"]`) (final review C-M5).
- **No Queue (user ruling 2026-12-13).** The object that committed the transaction writes the notification rows itself, after the commit and the broadcast, in its own `transactionSync`. Notifications never need to be atomic with a project transaction (decision 0004). It then pushes `{ t: "notifications", unread: number }` to each recipient's sockets (`getWebSockets(userId)`). There is no Queue message and no consumer.
  - Why: at one message per transaction and 3 Queue operations per message, the 10,000 operations a day allow about 3,333 notifying transactions a day for the whole account, below the planned edit rate (5,000 a day then, 4,900 after this task's measurement).
  - In Phases 2–3 the committing object is the workspace object, which owns `notifications`. After a split, Task 4.3 adds the path from a project host.
  - **Remove the Queue** (controller ruling 2026-12-13; nothing else plans to use it): delete the `NOTIFY` producer and consumer from `apps/worker/wrangler.jsonc`, at the top level and in `env.staging`; delete the `queue()` stub from `apps/worker/src/index.ts` and `NOTIFY` from `Env` (`env.ts`). A deploy then creates no Queue.
- **Recipients:** assignee, creator, earlier commenters and `@mentions`; never the actor; only users who can see the project when the row is written. A recipient gets at most one row per issue per transaction (a bulk transaction notifies once per issue). Kinds:
  - `assigned`: the new assignee, on an `assigneeId` change, including `issue.create` with an assignee;
  - `state_changed`: the assignee and the creator, on a `stateId` change;
  - `commented`: the assignee, the creator and earlier commenters, on `comment.create`;
  - `mentioned`: each member mentioned in a new comment. A mention is the token `@[Name](userId)`, which Task 2.6's composer inserts.
  - When several kinds apply to one recipient, the row takes the first of `mentioned`, `assigned`, `commented`, `state_changed`.
- A replayed transaction (an `applied_tx` hit) writes no notifications. `created_at` is the transaction's `now`; `id` is a new UUID.
- **Read path.** Notifications are per-user rows, so they do not go through the shared snapshot (`SCANS` filter only by project). `GET /api/w/:id/notifications?cursor=` → `{ items, nextCursor, unread }`, 50 per page (Global Constraints), newest first, without projects the user can no longer see. The client GETs only the first page at start and older pages on scroll, never during a navigation (Task 2.8 counts every request between a click and the new page). New rows arrive in the push itself, so a notification costs no request (Worker and Durable Object requests are 100,000 a day each). Opening the Inbox shows what is already in memory.
- **Inbox** (§7): `inbox.tsx`, and a sidebar Inbox row with the unread count (the Phase 1 sidebar left it out until this task). `E` marks the focused item read (Task 2.7).
- **`notification.markRead { createdAt, id }`** (workspace scope) sets `read_at` on the caller's own row only (`user_id` = the actor). It writes **no** `sync_log` change: a workspace-scope change has `projectId: null` and fans out to every socket, which would leak who read what. With no change, the `ack` follows Task 2.1's no-op rule. Budget 2 (the row and `applied_tx`). After a `markRead`, the object pushes `{ t: "notifications", unread, read: [{ createdAt, id }] }` to the caller's own sockets, so the user's other tabs update their count and list.
- **Protocol:** `serverMessage` gains `{ t: "notifications", unread: number, items?: Notification[], read?: { createdAt: number, id: string }[] }`; the client merges `items` and `read` into its list without a request. Bump `PROTOCOL_VERSION`.
- **Rows written (decision 0003):** notifications are written outside `applyTransaction`, on top of every notifying edit, and were not measured in Spike 0.8 (estimate: 2–3 rows per edit with one `markRead` per notification). In this task: measure the rows per notifying edit and add them to the budgets; set `NOTIFY_ROWS` in `spikes/write-cost/scripts/run.ts` to the measured value and rerun `pnpm measure`; update the edits-a-day range and the planning value in decision 0003 (Task 4.10 simulates the updated value).
- [ ] Tests: `assigning B notifies B, not the actor`; `a notifying edit writes its rows after the commit and pushes them to the recipient's sockets` (the push carries the new rows; no GET follows); `a bulk assign of 3 issues gives the assignee 3 rows`; `an issue created with an assignee notifies the assignee`; `markRead updates the count in the caller's other tab`; `a user who cannot see the project is not notified`; `a replayed transaction does not notify again`; `a mention in a comment notifies the mentioned member`; `markRead only affects the caller's notifications`; `markRead writes no sync_log change and is acked`; `the notifications list pages 50 and hides projects the user cannot see`; `rows written stay in budget` (`notification.markRead`); e2e `after A assigns B, B's Inbox row shows 1 unread, and E marks it read`.
- [ ] Implement → pass → commit `feat: in-app notifications`.

### Task 2.5: List and board views (layout §2–§4)

**Files:** Create `apps/web/src/components/issues/{virtual-issue-list.tsx,board.tsx,board-card.tsx,pickers.tsx,display-menu.tsx,filter-menu.tsx,bulk-bar.tsx}`, `apps/web/src/lib/display.ts`, `apps/web/src/routes/settings.labels.tsx`; Modify `issues.tsx`, `issue-row.tsx`, `page-header.tsx`, `sidebar.tsx` (My issues), `app-shell.tsx`, `router.tsx`, `apps/web/src/store/{persist.ts,workspace-store.ts}`, `apps/web/src/lib/session.ts` (retry `/api/me` on `online`), `apps/web/src/routes/settings.tsx` (Labels in the sub-nav), `apps/web/package.json`, `tools/seed/src/generate.ts` (`perf` preset), `scripts/load-staging.ts`, `.github/workflows/ci.yml` (e2e loads `perf`); schema v6 adds `issues.sort_order REAL`, and `IssuePatch` gains `sortOrder` (`apps/worker/src/workspace/{schema.ts,apply.ts,rows.ts}`, `packages/domain/src/entities.ts` (`Issue.sortOrder`), `protocol.ts`, `budgets.ts`, `constants.ts`). Test: `apps/web/e2e/{virtual,board,display}.spec.ts`, `apps/web/src/lib/display.test.ts`, `apps/worker/test/sort-order.test.ts`.

**Interfaces:**
- **Dependencies:** add `@tanstack/react-virtual` and `@dnd-kit/core` at versions that pass the 1,440-minute release-age gate. Relax the exact `wrangler` pin to `^4.172` if the gate allows.
- **`perf` seed preset:** 10,000 issues in one project, a few labels, no comments and no activity. This task's and Task 2.8's e2e tests run on it; the CI e2e job loads it instead of `large` (40,000 issues, and far more rows after Task 2.1).
- `type IssueDisplay = { layout: "list" | "board"; groupBy: "state" | "assignee" | "priority" | "label" | "none"; orderBy: "priority" | "updated" | "created" | "manual"; properties: ("key" | "priority" | "labels" | "assignee" | "created" | "updated")[] }`; `DEFAULT_DISPLAY`; `groupIssues(issues: IssueView[], d: IssueDisplay, ctx): { groupId: string; label: string; issueIds: string[] }[]`. Grouping returns **ids**; each row reads its issue from the store, so a MobX row observes only its own issue and one edit does not re-render the whole list. Group by label reads Task 2.1's `labelIds` index; an issue with two labels appears in both groups.
- Port bolt-issues' grouping, filter and sort cases (`issue-rows.ts`, `views.test.ts`) with its MIT notice when code is ported.
- **Display settings** are saved per page in the local store: a new `display` `MetaKind`, keyed by page (`display:/w/<slug>/issues?project=KEY`), read and written through `loadDisplay` and `saveDisplay`, outside `StoreState`. A database that holds only display meta still counts as empty for `load()`.
- **Persistence fixes** (carried from 1.10): retry a failed debounced flush with backoff; `close()` flushes pending writes, then clears the timer.
- `VirtualIssueList({ groups, display, selection })`: TanStack Virtual, **40px rows** (§3), sticky group headers, overscan 10. Board (§4): 320px columns, each virtualized; `@dnd-kit/core` drag between columns → `issue.update { stateId }`, within a column → `sortOrder` (midpoint between neighbours).
- **`sort_order`:**
  - The migration only adds the column. **No backfill:** the staging `loadtest` object holds 5,000 issues, and an `UPDATE` of every row in the constructor's `blockConcurrencyWhile` would write 5,000 rows and far exceed 10 ms. `NULL` sorts after numbered rows, by `number`.
  - A `sortOrder`-only patch writes **no** `activity` row and does **not** bump `updated_at`. Otherwise every drag reorders "updated" lists and fills the activity feed. `sortOrder` never writes an activity row, alone or in a mixed patch (so the all-fields patch stays at `ISSUE_UPDATE_ALL_FIELDS_BUDGET`). The store derives no activity line for it, and its optimistic `issue.update` does not bump `updatedAt` on a sortOrder-only patch.
  - Budget: `ISSUE_UPDATE_SORT_ORDER_BUDGET` 3 (the row 1, `sync_log` 1, `applied_tx` 1).
  - Midpoints between REAL neighbours run out of precision after about 50 bisections: when the gap falls under 1e-9, rebalance only the neighbours around the drop (at most 50 issues, one transaction).
  - Shape change: bump `PROTOCOL_VERSION` and the store schema version (Phase 2 rules).
- Pickers (status, priority, assignee, labels) open in place on rows, cards and the issue page. The label picker offers **Create label "…"** (`label.create`) when no label matches. `settings.labels.tsx` renames labels and changes their colour (a `LABEL_COLORS` key).
- **Selection + bulk bar** (§3): changes to ≤ 50 selected issues are sent from the browser, grouped by project (one scope per transaction, decision 0004), in transactions of at most `BULK_TX_MAX_ISSUES` (20) issues each (ruling 2026-12-14, below); each is atomic within its project, together they are not. The bar groups the selection by project and calls `mutate` once per transaction (`mutate` throws on mixed scopes). Above 50 the bar offers the bulk-edit job (enabled in Task 4.6). The bar never offers delete (Global Constraints: no bulk-delete; Task 3.8), although §3 lists it. The selection API (`J`/`K` focus, `X` select) is what Task 2.7's keymap drives.
- **Bulk CPU.** Measure the CPU of the whole event for a bulk assign in the workers pool (`ctx.storage.sql` timing; the event is apply, broadcast, and Task 2.4's notification write and pushes), and add one bulk edit to `scripts/load-staging.ts` so the staging CPU gate covers it. If it exceeds about 7 ms, cap a bulk transaction at the size that fits and send several. **Measured and ruled (2026-12-14):** a 50-issue assign took 7–10 ms on a desktop (median 8), 20 issues 3–4 ms, so a bulk transaction holds at most `BULK_TX_MAX_ISSUES` = 20 issues (`packages/sync/src/budgets.ts`). The server enforces it for every sender: a transaction with more than `TX_MAX_OPS` (20) ops, not counting `sortOrder`-only `issue.update`s (the board's 50-card rebalance, measured and within budget), is refused with `invalid` (final review fix wave, 2026-12-14). The protocol's own limit stays 50 ops.
- **My issues** (§1, §7): a sidebar row that opens the list filtered to `assigneeId === me` across the visible projects, from the local store. Task 4.4 adds the server merge for split workspaces only.
- **Loading states** (carried B-M1, B-M4): derive "loaded" from `store.lastSyncIds[object] !== undefined`, not `client.loadProgress.done` (`issues.tsx`); retry `/api/me` on `online`; render the skeleton, not "Workspace not found", while `/api/me` is unconfirmed (`app-shell.tsx`).
- [ ] Tests (e2e on the `perf` seed): `10,000-row list renders fewer than 100 row elements`; `scrolling to the end shows the last issue`; `board column for Done is virtualized`; `dragging a card to In Progress changes its state in a second browser`; `display settings survive a reload`; `bulk set priority on 3 selected issues sends one transaction`; `the bulk bar offers no delete`; `a label created from the picker is applied and appears in a second browser`; `My issues lists only issues assigned to me`; `an offline reload shows the skeleton, not "Workspace not found"`.
- [ ] Tests (unit, `display.test.ts`): `group by assignee puts unassigned last`; `group by label puts an issue with two labels in both groups`; `grouping returns ids`; the ported bolt-issues cases.
- [ ] Tests (store and worker): `a database with only display meta counts as empty`; `a failed flush is retried`; `close() flushes pending writes`; `a sortOrder-only update writes 3 rows, no activity and keeps updated_at`; `a mixed patch with sortOrder writes no sortOrder activity`; `the store derives no line and keeps updatedAt for a sortOrder-only patch`; `a bulk transaction at the cap stays under 7 ms CPU` (the whole event, notifications included); `a store written by the previous schema resnapshots and keeps its outbox`.
- [ ] Implement → pass → commit `feat(web): list and board views with display menu, pickers and bulk bar`.

### Task 2.6: Issue page (layout §5)

**Files:** Create `apps/web/src/components/issues/{issue-header.tsx,issue-description.tsx,issue-activity.tsx,comment-composer.tsx,properties-panel.tsx,markdown.tsx,attachments.tsx}`, `apps/web/src/lib/actor.ts`; Modify `issue.$key.tsx`, `apps/web/src/sync/sync-client.ts` (send deadline), `apps/web/package.json` (markdown renderer). Test: `apps/web/e2e/issue-page.spec.ts`, `apps/web/src/lib/actor.test.ts`, `apps/web/src/components/issues/{markdown,attachments}.test.tsx`.

**Interfaces:** consumes `comments` and `activity` from Task 2.1 and attachments from 2.3 (`attachment.remove` and `uploadAttachment` in `apps/web/src/lib/upload.ts`). Activity comes from the snapshot rows plus the lines the store derives (Task 2.1); the page makes no request. Title and description edit in place; activity interleaves field changes and comments by time; actor label `formatActor(actor: Actor, members): string` → `"Ana Ruiz"` or `"Ana Ruiz (via Claude Code)"` (in `apps/web/src/lib/actor.ts`, unit-tested). Comments pass `{ userId: authorId, via }`. Properties panel 288px at ≥ 1024px, two-column grid above the activity below that.
- **Reuse the Phase 1 parts.** Move `TitleEditor`, `DescriptionEditor` and `Properties` from `issue.$key.tsx` into the new files; do not keep both copies.
- **Markdown** (descriptions and comments; other users and, from Phase 3, agents write it): render with raw HTML disabled (for example `react-markdown` without `rehype-raw`), and allow only `http`, `https` and `mailto` link targets.
- **Mentions:** typing `@` in the composer opens a member picker that inserts `@[Name](userId)` (Task 2.4 notifies from it); markdown renders it as `@Name`. The renderer parses mention tokens before links, so the token never reaches the link allowlist.
- §5's **Subscribe** is omitted: Task 2.4's recipients are fixed.
- **Loading state** (B-M1): derive "loaded" from `store.lastSyncIds[object] !== undefined` here too, as in Task 2.5.
- **Large sends** (offline-fix m3): long descriptions make tx frames of several hundred KB normal, and a send taking over 10 s restarts forever today. Re-arm the tx deadline while the socket's `bufferedAmount` keeps falling.
- **Attachments** (`attachments.tsx`; R2 through the binding, Task 2.3): an attach button, drop onto the issue and paste upload through `uploadAttachment`; each upload shows an indeterminate state in its own row, never a navigation spinner, and an error from the route (413, 415, 429, 507) becomes a toast. The list under the description shows name, size and uploader; images (PNG, JPEG, GIF, WebP) render inline at `/api/w/:id/files/:attachmentId` (the browser caches them, immutable), video plays in a `<video>` element, other files are a download link. Remove sends `attachment.remove`. Rows with `removed_at` are hidden. When `features.attachments` is false the whole section and the drop and paste handlers are absent.
- [ ] Tests: `editing the title in place syncs to a second browser`; `Esc cancels a title edit`; `Ctrl+Enter posts a comment`; `field change appears in activity`; `rejected change reverts with a toast`; `properties panel moves above activity at 800px wide`; `formatActor shows the agent`; `an agent's comment shows "(via …)"`; `markdown renders <script>, <img onerror> and javascript: links inert`; `a send whose buffer keeps draining is not restarted`; `attach an image and see it render, also in a second browser` (the e2e Task 2.3 leaves to this task); `a file over 10 MB is refused before sending`; `removing an attachment hides it in both browsers`; `without attachments the attach control is absent` (a component test in `attachments.test.tsx` with `features.attachments: false`; the e2e server runs `env.local`, which has R2 on).
- [ ] Implement → pass → commit `feat(web): issue page with properties panel and activity`.

### Task 2.7: Command palette and keyboard shortcuts

**Files:** Create `apps/web/src/components/{command-palette.tsx,shortcuts.ts,shortcut-help.tsx}`; Modify `apps/web/src/components/shell/app-shell.tsx` (its keydown hook, `isTyping` and `C` move into `shortcuts.ts`; no second handler), `apps/web/package.json` (`cmdk`, at a version that passes the release-age gate). Layout §6. Test: `apps/web/e2e/keyboard.spec.ts`.

**Interfaces:** Radix Dialog + `cmdk`, Tailwind. Shortcuts: `Mod+K` palette, `C` create issue, `/` focus search, `J`/`K` move selection, `X` select, `Enter` open, `Esc` back, `A` assign, `S` change state, `L` labels, `P` priority, `E` mark read (Inbox, §7), `?` shortcut list (§6). One keymap in `shortcuts.ts` owns `J`/`K`/`X`/`Enter`/`Esc` and drives Task 2.5's selection API. `/` does nothing on the issue page, which has no search box. Shortcuts are ignored while focus is in a text field and while a dialog or menu is open.
- [ ] Tests: each shortcut does its action; typing `c` inside the title field types a "c"; `keys are ignored while a menu is open`; `? opens the shortcut list`; `E marks the focused inbox item read`.
- [ ] Implement → pass → commit `feat(web): command palette and keyboard shortcuts`.

### Task 2.8: Zero-network navigation and the click-to-page budget

**Budget (user ruling 2026-12-14; replaces the single 16 ms p95).** Navigations to issue pages and the Inbox are painted in the first frame after the input, with no screen refresh missed (frame interval ≤ 1.5× the measured refresh period); the CI gate allows ≥ 95 % per run (57 of 60). Navigations to list pages, and from the palette to an issue, on the 10,000-issue `perf` seed have a 33 ms p95 (two frames). No network request may happen between an input and the new page; a page may fetch after it is shown (Settings → Members fetches its invites). Measured from the input event's time to after the destination frame's paint, 60 navigations per kind. Honest limit: issue pages take 11–15 ms of work, so a real user's input that lands late in a refresh can still paint one refresh later; cutting issue pages to about 5 ms would be a later optimisation (user ruling 2026-12-14).

**Files:** Create `apps/web/src/perf/nav-timing.ts`, `apps/web/e2e/perf.spec.ts`; Modify `apps/web/src/router.tsx`, `.github/workflows/ci.yml`.

**Interfaces:** `markNavStart()` on `pointerdown` of any link or row, and on the `keydown` that navigates (`Enter`, `J`/`K` then `Enter`); `markNavEnd()` after the destination frame's paint: at the first `requestAnimationFrame` after the route's commit (scheduled from its `useLayoutEffect`), then the next task, so the measure covers the frame's style, layout and paint, not only React's commit (ruling 2026-12-14); `performance.measure("nav", "nav-start", "nav-end")`. Workspace details (name, slug, role) come from the cached `/api/me` (`lib/session.ts`) and the store's `members`, both local; all route code is in the main bundle.
- [ ] Tests (on the `perf` seed, CI machine): discard the first 3 navigations as warm-up, then measure 60 per kind. `no HTTP request between click and new page` (Playwright `page.on("request")` counts 0 non-WebSocket requests across the measured navigations, Inbox included); `issue and Inbox navigations paint in the first frame` (≥ 57 of 60 per run, a frame interval ≤ 1.5× the measured refresh period; build fails otherwise); `list and palette→issue navigations ≤ 33 ms p95` (60 per kind, on the 10,000-issue `perf` seed). Measured as above, 60 per kind after 3 warm-ups.
- [ ] Before the job gates merges, run it 10 times on CI and record its spread. If the spread crosses the budget (57 of 60, or 33 ms) with no regression, bring the data to the user; do not widen the gate silently.
- [ ] Implement → pass → commit `feat(web): zero-network navigation with a CI budget`.

### Task 2.9: Observability

**Files:** Create `apps/worker/src/routes/client-errors.ts`, `apps/web/src/perf/report-errors.ts`, `scripts/trace-tx.ts`; Modify `apps/worker/src/app.ts` (mount the route), the sync log lines in `apps/worker/src/workspace/{hub.ts,object.ts}` (there is no Hono logger), `apps/web/src/store/persist.ts` and `apps/web/src/components/shell/sync-status.tsx` (store write failures).

**Interfaces:** `POST /api/client-errors` `{ message, stack?, route, release }` (≤ 8 KB, max 10 per session per minute) → Analytics Engine point on the `METRICS` binding (not the CPU gate's dataset) `blobs: ["client-error", route, release, message.slice(0,200)]`. The per-session limit is a best-effort isolate-local map, plus a daily cap on client-error points well under Analytics Engine's 100,000 a day, also per isolate and best effort; neither uses KV (1,000 writes a day) or D1 (rows written). Every log line the Worker or object writes for a sync transaction includes `txId`; the route marks of `ws tx` and `rpc submit` and the apply-failure log already carry it. `scripts/trace-tx.ts <txId>` queries Workers Logs + Analytics Engine for that ID; it needs an API token with Workers Observability read.
- **Store write failures** (carried from 1.10, 1.11): report them to `/api/client-errors`, and the sync status shows "Changes could not be saved on this device" while any exist.
- [ ] Tests: `client error is recorded`; `oversized payload → 413`; `the 11th error in a minute is dropped`; `sync log lines carry txId` (captured `console.log` in a worker test); `a store write failure is reported and shown in the sync status`.
- [ ] Implement → pass → commit `feat: browser error reporting and per-transaction tracing`. **Gate 2 check.**

### Task 2.10 (unplanned): CPU gate on Workers Logs

Added 2026-12-14. Tail Workers are Workers Paid only; Cloudflare refused the staging deploy with code 100150 on 2026-12-13, and `tail_consumers` was removed from `env.staging` (commit fe96d1d), so the CPU gate has no data.

- **Interim gate, in CI now (Phase 2 fix wave, 2026-12-14).** The fallback is no longer a last resort: `scripts/check-cpu-budget.ts` runs on the SQL API `events.workersInvocations` (`cpuTimeUs` in µs; `startupCpuTimeUs > 0` as the cold flag) and `events.durableObjectsInvocations` (objects; no cold flag, all held to the warm rules). Its rules: any warm invocation over 20 ms fails; more than 1 % of the window's warm invocations over 10 ms fails, counted by `sampleInterval` (so a share of the invocations the rows stand for, not of stored rows), which lets a rare garbage-collection spike pass while a route that is over 10 ms as a rule fails (controller ruling 2026-12-14; Task 2.11 cuts the spikes); a cold Worker invocation over 50 ms fails. It does not have the per-route 1 % rule (no route label), and both datasets are sampled. Task 1.9 has the details.
- Move the source of `scripts/check-cpu-budget.ts` to Workers Logs (`$workers.cpuTimeMs`, `wallTimeMs`, path). **Pending a user step:** the API token needs Workers Observability Read (account); the spike got 403 without it. This brings back the per-route rule and sees every invocation; keep the interim rules and its `load-staging.ts` window (`since`, `until`, the Worker and object counts). `routeCounts` is still printed for it.
- Rounding: Workers Logs `cpuTimeMs` is floored, so compare with `>=` (10 ms or more fails; 7 ms or more counts toward the 1 % line). Prefer a µs source where one exists.
- Port the per-route decision (the old Analytics Engine gate, removed in the fix wave; see git history before it for `evaluateGate` and its tests); warm and cold marks come from log lines (`apps/worker/src/route-mark.ts`). Already done in the fix wave: the CI tail step, `apps/worker/src/tail/`, `wrangler.tail.jsonc` and the AE gate code are removed. Still to do (controller or user, by hand): delete the deployed `filigree-staging-tail` Worker. Nothing writes to the `filigree_staging_cpu` dataset any more; its points age out on their own.
- Commit `ci: CPU gate on Workers Logs`.

### Task 2.11 (follow-up): cut garbage-collection spikes on snapshot pages and downloads

Added 2026-12-14 (controller ruling, Phase 2 final review fix wave). The interim CPU gate lets at most 1 % of warm invocations go over 10 ms, because single requests go over on garbage collection, not on their own work.

- **Evidence (staging, `events.workersInvocations`, 2026-12-14):**
  - a warm snapshot page (a 97 KB body) at 10.9 ms, of which 3.3 ms was GC;
  - a warm 100 KB attachment download at 13.1 ms, of which 3.5 ms was GC;
  - in CI's own load, warm requests at 13.95 ms (an upload) and 15.6 ms.
- **Scope:**
  - Profile the allocations of a snapshot page (`apps/worker/src/workspace/snapshot.ts`, both the object's page build and the Worker's pass-through) and of the download route (`apps/worker/src/routes/attachments.ts`, `GET …/files/:attachmentId`).
  - Reduce them: fewer intermediate arrays and strings, no buffering of a body that can stream, serialising rows once.
  - The goal: warm invocations stay well under 10 ms.
- **Done when:**
  - a staging run of `load-staging.ts` shows no warm invocation over 10 ms on these routes across several runs;
  - the gate's share rule can then be tightened back toward "none over 10 ms" (bring the numbers to the controller).
- Commit `perf(worker): fewer allocations on snapshot pages and downloads`.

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

**Interfaces:** `resolveQuery(ast: QueryNode, ctx: ResolveContext): ResolvedQuery` where `ResolveContext = { me: string; now: number; projectsByKey: Map<string,string>; membersByHandle: Map<string,string>; statesByName: Map<string,string[]>; labelsByName: Map<string,string> }` (name matching case-insensitive; label names are normalised with NFC through `labelNameKey`, as label creation does since Task 2.5, so a composed and a decomposed name resolve to the same label). `ResolvedQuery` mirrors `QueryNode` with IDs and epoch-ms timestamps; unknown names resolve to an impossible ID so the query returns nothing rather than everything.
- [ ] Tests: `me` → ctx.me; `now-7d` with fixed `now`; state names map to all matching state IDs across projects; unknown label → no results.
- [ ] Implement → pass → commit `feat(query): resolve names and relative dates`.

### Task 3.3: Client compiler

**Files:** Create `packages/query/src/{compile-client.ts,tokenize.ts}`. Test: `compile-client.test.ts`.

**Interfaces:** `compileToPredicate(q: ResolvedQuery): (issue: IssueView & { labelIds: ReadonlySet<string> }) => boolean`. `tokenize(text: string): string[]` mirrors FTS5 `unicode61 remove_diacritics 2` (lowercase, diacritics stripped, split on non-alphanumerics); free text matches when every term is a token of title + description, and a term ending in `*` matches as a prefix.
- [ ] Tests: each field/operator; negation; `empty`; `tokenize("Café-Login") === ["cafe","login"]`; 10,000-issue filter runs in < 8 ms in the test (time-boxed assertion).
- [ ] Implement → pass → commit `feat(query): client compiler over the local store`.

### Task 3.4: Server compiler and FTS5

**Files:** Create `packages/query/src/compile-sql.ts`; schema v7 in the object (v6 is Task 2.5's `sort_order`; numbers renumbered 2026-12-14): `issues_fts` (FTS5, `content='issues'`, `content_rowid='rowid'`, columns `title, description`, tokenizer `unicode61 remove_diacritics 2`, default `detail=full` and `columnsize`) with insert and delete triggers and an update trigger **restricted to `AFTER UPDATE OF title, description`** (decision 0003: without the column list every state, assignee, priority, comment and label change rewrites the FTS document, +2 counted rows per edit and 3–4× as many merges), and no `'rebuild'` in the migration (Phase 2 rule: a migration never backfills rows; about 5,000 staging issues would far exceed 10 ms in the constructor). Index existing issues in batches of at most 10 ms from the alarm; until that is done, search falls back to the client compiler. Raise `budgets.ts` to the Task 3.4 column of decision 0003: `issue.create` 10, `ISSUE_UPDATE_ALL_FIELDS_BUDGET` 13 (one-field updates stay 7). `issues_fts` is placed as `"project"` (it lives and moves with `issues`). Rule 1's placement test exempts FTS5 virtual tables from the `project_id` column check: an external-content index holds no row data of its own, and every hit is joined back to `issues`, which carries `project_id` (ruling 2026-12-12). External content is keyed by `issues.rowid`, so that rowid must stay stable: no `VACUUM` and no `INSERT OR REPLACE` on `issues` (Spike 0.8 note). Test: `compile-sql.test.ts`.

**Interfaces:** `compileToSql(q: ResolvedQuery, opts: { limit: number; after?: { updatedAt: number; id: string } }): { sql: string; params: unknown[] }` — selects `i.*`, joins `issues_fts f ON f.rowid = i.rowid` only when there is free text, `ORDER BY f.rank` with free text else `i.updated_at DESC, i.id`, keyset pagination. Free-text terms become an FTS5 string of double-quoted phrases (`"` doubled); trailing `*` kept outside the quotes. `compileFacetSql(q, field: "state" | "assignee" | "priority" | "label"): { sql; params }` — `GROUP BY` over the same `WHERE`.
- [ ] Tests: the spec's example compiles to the spec's SQL shape (same clauses, `LIMIT 50`) with params `[projectId, me, stateId1, stateId2, wontfixId, now-7d, '"login" "bug"']`; `user text never appears in sql` (fuzz 200 random strings, assert `sql` contains none); `FTS5 operators in free text are matched literally` (`NEAR`, `"`, `^`, `:` run without error against a real FTS5 table).
- [ ] Implement → pass → commit `feat(query): SQL + FTS5 compiler`.

### Task 3.5: Compiler parity

**Files:** Create `apps/worker/test/query-parity.test.ts`, `packages/query/test/parity-cases.ts`.

- [ ] Test: a table of ≥ 40 queries (every field, negation, `or`, ranges, `empty`, `me`, free text, prefix) run against one fixture workspace through `compileToPredicate` (in memory) and `compileToSql` (in a real object's SQLite) must return the same issue ID sets.
- [ ] Fix any divergence in the compiler at fault → pass → commit `test(query): client and server compilers return the same issues`.

### Task 3.6: Search API and facets

**Files:** Create `apps/worker/src/routes/search.ts`; Modify `object.ts` (`search(actor, q, projectIds, cursor)`, `facets(actor, q, projectIds, field)` RPCs: each covers the project IDs it is given), `cross-project.ts` (`searchAcrossProjects`, `facetsAcrossProjects`: one RPC per host through `forEachHost`, merged — search by merge sort of each host's top 50, facets by adding counts; with one host they pass through). Test: `apps/worker/test/search.test.ts`.

**Interfaces:** `GET /api/w/:id/search?q=&cursor=` → `{ issues: Issue[]; nextCursor: string | null }` (50 per page; only visible projects; includes archived issues). `GET /api/w/:id/facets?q=&field=` → `{ counts: { id: string; count: number }[] }`. Both routes go through `cross-project.ts`. Parse errors → 400 `{ error: { message, offset } }`.
- [ ] Tests: paging; visibility; 400 with offset; `search and facets are split-equivalent` — results for projects {A, B} equal the merge of the results for {A} and for {B} (rule 2); CPU budget — the Task 1.9 load script now also runs 20 search queries on the `loadtest` workspace.
- [ ] Implement → pass → commit `feat: search API with facets`.

### Task 3.7: Search bar, saved searches

**Files:** Create `packages/query/src/lezer/query.grammar`, `apps/web/src/components/search-bar.tsx`; schema v8 `saved_searches(id, owner_id, name, query, shared, created_at)` (`TABLE_PLACEMENT` `"workspace"`), ops `savedSearch.create/update/delete` (workspace scope). Test: `packages/query/src/lezer/lezer.test.ts`, `apps/web/e2e/search.spec.ts`.

**Interfaces:** CodeMirror 6 editor; Lezer grammar mirrors the Peggy grammar for highlighting; autocomplete sources from the store (`assignee:` → members, `state:` → workflow states, `label:` → labels, `project:` → project keys). Results: client compiler over the store each keystroke; server search only for "Include archived".
- [ ] Tests: `every parity-case query parses without Lezer error nodes`; e2e `typing a filter updates the list in the same frame` (≤ 16 ms from input event to list commit); `assignee: suggests members`; `saved search reloads its raw query string`.
- [ ] Implement → pass → commit `feat(web): search bar with highlighting, autocomplete and saved searches`.

### Task 3.8: Soft delete, trash and restore

**Files:** schema v9 `issues.deleted_at INTEGER, issues.deleted_by TEXT`; ops `issue.delete`, `issue.restore`, `issue.archive`, `project.archive`, `label.archive`; `apps/web/src/routes/trash.tsx`. Test: `apps/worker/test/trash.test.ts`.

**Interfaces:** deleted issues are excluded from snapshot, search and views; trash lists them; anyone with `issue.write` can restore. No op deletes more than one issue. `issue.*` ops are project scope; `project.archive` and `label.archive` are workspace scope and write mirrored tables, so they call `onMirrorChanged` (rule 6). `budgets.ts`: `issue.delete` (soft: sets `deleted_at`, `deleted_by`, `updated_at`, writes one `activity` row) 5 (decision 0003).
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
- Each write/delete tool calls `workspaceStub(env, props.workspaceId).submit({ userId: props.userId, via: props.clientName }, tx)` (rule 3); after a split (4.3) the workspace object forwards the transaction to the project's host. The UI shows the actor as "<name> (via <clientName>)".
- **Moving an issue between projects** (decision 0004): `IssuePatch` never contains `projectId`. `update_issue({ project })` becomes a separate op `issue.move { issueId, toProjectId, stateId }`, alone in a workspace-scope transaction, applied through `moveIssue` in `cross-project.ts` (with one host, a single atomic RPC). In one object it updates the issue's `project_id`, takes a new `number` from the target's `counters` row, maps the state, and moves comments, label links and attachments by updating their `project_id`; `sync_log` gets an `insert` under the target `projectId` and a scoped `delete` under the source `projectId` for the issue and each logged child; `activity` rows just change `project_id`; the issue keeps its `id`. From this task on, 1.6's `replaying sync_log rebuilds issues` includes `issue.move`.
- Rate limits, kept in the workspace object per `(userId, clientName)`: 60 write and 10 delete tool calls per minute → `rate_limited` (decision recorded in `docs/decisions/0008-agent-rate-limits.md`).
- **Carried into this task** (Phase 2 pre-flight, 2026-12-13): tag each op kind read, write or destructive, and derive the MCP tool list and each tool's scope check from the tags; write tool descriptions for agents (bolt-issues research). `submit` enforces `TX_MAX_BYTES`, as the socket path does (the submit RPC lacks it today; Task 1.7 review, 2026-12-13). `member.remove` must go through the HTTP route's order, D1 first (Task 2.2 ruling): the object's `submit` must refuse `member.remove`, or the MCP path must call the route. Type `Change.data` as JSON for the RPC instead of casting. Replay is keyed on `txId` alone, so a reused `txId` with a different actor or body drops the new ops silently today: decide how `submit` answers it.
- **Transaction size** (ruling 2026-12-14): the protocol still accepts 50 ops in one transaction, but the server refuses one with more than `TX_MAX_OPS` (20) ops, `sortOrder`-only updates aside, with `invalid`. A tool that changes many issues sends several transactions of at most 20 ops, one scope each.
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

**Gate 4:** a fresh Free plan account deploys it with R2 off, the deploy also works with R2 on (Task 4.7), and a 1 GB test workspace stays inside the daily limits.

*Before starting: re-read decision 0004.*

### Task 4.1: Partial sync

**Files:** Modify `snapshot.ts`, `hub.ts`, `sync-client.ts`; create `GET /api/w/:id/issues/:key/history`. Test: `apps/worker/test/partial-sync.test.ts`, `apps/web/e2e/partial.spec.ts`.

**Interfaces:** snapshot and fan-out send only **active** issues (not archived, not deleted, `updated_at` within 180 days or not in a `completed`/`canceled` state) of projects the user can see, plus their latest 20 comments; history endpoint pages older comments and activity (50 per page). Archived issues come from server search (3.6). Fan-out decides what to remove from a client; it never logs a synthetic delete in `sync_log` (rule 9).
- [ ] Tests: `snapshot omits archived issues`; `opening an old issue loads its history on demand`; `an issue becoming archived is removed from clients' stores`.
- [ ] Implement → pass → commit `feat: partial sync with on-demand history`.

### Task 4.2: Housekeeping on one Cron Trigger

**Files:** Create `apps/worker/src/jobs/housekeeping.ts`; `wrangler.jsonc` `triggers.crons: ["17 3 * * *"]`. Test: `apps/worker/test/housekeeping.test.ts`.

**Interfaces:** `scheduled()` lists workspaces from D1 and, for each, calls `housekeep({ now })` on every object through `forEachHost` (each object prunes its own log): prune `sync_log` and `applied_tx` older than 30 days in batches that fit 10 ms each, set `meta.pruned_floor` to the smallest remaining `sync_id`; purge trash older than 30 days; delete notifications older than `NOTIFICATION_RETENTION_DAYS` (90), read or unread (Task 2.4 ruling; they grow forever in the workspace object otherwise); prune used invite rows after their expiry. Once per run, before the workspaces, delete expired sign-in sessions from D1 (`DELETE FROM session WHERE expires_at < ?`, in batches that fit 10 ms; Task 1.4 never deletes them on read). **SLA checks** named in the spec need an SLA feature no phase defines; they are left out until one is specified.
- **Never delete the newest `sync_log` row** (decision 0003), e.g. `… WHERE created_at < ? AND sync_id < (SELECT max(sync_id) FROM sync_log)`. `sync_log` has no `AUTOINCREMENT`, so emptying the log would restart `sync_id` at 1 and clients would sit "ahead" of the server and miss changes without any error.
- **Prune `applied_tx` by its `created_at`**, not in `tx_id` order: `tx_id` is a client UUIDv7, and a client with a skewed clock breaks that order, so a batch must not stop early at the first recent `tx_id` (Spike 0.8 note, carried 2026-12-13).
- **Orphaned objects and stored bytes** (only when `FILES` is present; Task 2.3, decision 0006). Uploads go through the Worker and `attachment.add` is server-built, so an orphan exists only when a best-effort delete failed (after a failed add, or after `attachment.remove`). The daily cron starts the sweep with one call to `quotaStub(env)` and the quota object's `startSweep()` (the R2 reconcile is lazy, with no standing alarm, until then; Task 2.3 ruling); the `QuotaObject` then lists **one page of `FILES.list` (1,000 keys) per alarm**, re-arming its alarm until the listing ends, so no single invocation parses more than one page within 10 ms of CPU (the same alarm also serves the download flush). It keeps its cursor and running sum in one row (1 row written per page). For each `<workspaceId>/att/` page, ask that workspace's hosts (through a `cross-project.ts` function using `forEachHost`) which IDs have a live `attachments` row, and delete objects older than a day with none (or with `removed_at` set); delete `avatars/<userId>` objects whose user has no `avatar_version`. At the end, the sum of the listed sizes replaces `stored_bytes` (`reconcile`). This is not exact: a file uploaded or removed while the listing ran may be counted wrongly, an error of a few files of at most 10 MB each, which the 2 GB margin between `STORAGE_CAP_BYTES` and the free 10 GB absorbs; the next day's sweep corrects it. Each list call is a Class A operation and is counted in `class_a_month`; the sweep stops for the day when that counter is within 1 % of `MONTHLY_UPLOADS` (unreachable at 300 uploads a day, kept as a guard). One `reconcile` writes 1 row.
- **The trash purge also removes attachments:** a purged issue's `attachments` rows are deleted with it, and their R2 objects are deleted and their bytes subtracted after the purge, best effort (the orphan sweep catches a failed delete).
- **Never prune the workspace `sync_log` below an active split's copy position** (Task 4.3).
- **The trash purge is a hard delete that logs its deletes** (rule 9). Cost: 1 row per purged issue plus 1 for the FTS delete trigger, plus 1 per comment, `activity` and `attachments` row deleted with it, plus 1 `sync_log` row per purged issue.
- **Prune load:** at steady state the prune deletes about as many rows as the edits of 30 days earlier wrote to `sync_log` and `applied_tx`, about 2.2 rows per edit, 1 row per deleted row (decision 0003 already charges this per edit).
- [ ] Tests: `expired sessions are deleted` (an expired and a live `session` row; after `scheduled()` only the live one remains); `prune moves pruned_floor`; `a client below the floor gets resnapshot` (re-runs 1.7's case after a real prune); `prune of 100k rows spans several batches`; `sync_id keeps increasing after a prune that would empty the log`; with the Miniflare `FILES` binding: `an orphaned object older than a day is deleted, a live one is kept`; `the sweep lists one page per alarm and resumes from its cursor`; `reconcile sets stored_bytes to the listed sum`; `purging an issue deletes its attachment objects`; `notifications older than 90 days are deleted, read or unread`; `used invites are pruned after expiry`; `the cron calls startSweep()`; `without FILES the sweep is skipped`.
- [ ] Implement → pass → commit `feat: daily housekeeping on one cron trigger`.

### Task 4.3: Split a large workspace by project

**Files:** Create `apps/worker/src/project/object.ts` (`ProjectObject`), `apps/worker/src/jobs/split-workflow.ts`, `apps/worker/src/config/plan.ts`; a schema migration adding the host's notification outbox table (`notify_outbox(seq INTEGER PRIMARY KEY, items TEXT)`, `TABLE_PLACEMENT` `"object"`); Modify `apps/worker/src/workspace/cross-project.ts` (created in 1.7: fill in `hostStub` and `forEachHost` from `projects.host`; the host's stub for the outbox push), `packages/sync/src/protocol.ts` (`RejectCode` `moved`, temporary; `ack` gains `pendingHosts?: ObjectName[]`), `apps/web/src/sync/` (a manager running one `SyncClient` per host); `wrangler.jsonc` new class + migration tag (no `PLAN` var: a missing `PLAN` means `"free"`, and shipping one in `vars` would override a deployer's dashboard value on every deploy, even with `keep_vars`). Test: `apps/worker/test/split.test.ts`, `apps/worker/test/plan.test.ts`.

**Interfaces** (decision 0004 throughout):
- `planLimits(plan: "free" | "paid"): { objectStorageBytes: number }` (Free 1 GB, Paid 10 GB; an unknown or missing `PLAN` means `"free"`). `Env` gets `PLAN?: string`.
- **Model.** Granularity G2: the workspace object stays a project host; a split moves one project at a time, largest first, into a `ProjectObject` named `projectObjectName(workspaceId, projectId)` that hosts only that project. Placement as decision 0004's table: the workspace object owns `members`, `projects` (gains `host`), `project_members`, `labels`, `notifications`, `saved_searches`, `import_jobs`, the agent rate-limit state and `access_outbox`; a project object owns `workflow_states`, `issues` + `issues_fts`, `issue_labels`, `comments`, `activity`, `attachments`, `counters`; each object has its own `sync_log`, `applied_tx`, `meta`. Subscription S1: one socket per host object.
- **Objects.** `ProjectObject` runs the same `WORKSPACE_MIGRATIONS` with `meta.role = "project"`, so mirror tables need no new code and Task 4.8's schema-version check (`meta.schema_version`) covers both roles. A project object that has not been initialized runs no migration and answers 404 until the workspace object calls `init` (otherwise any member could create empty objects, which cost rows written, by naming arbitrary project IDs). The Worker builds object names only from the authenticated `workspaceId` and a project ID; an object that does not host the project answers `moved`. MCP, imports and bulk jobs submit through the workspace object, which forwards to the host.
- **When to split — no "offer at 80 %".** On the Free plan moving data costs about 10,000 rows written per MB (estimate: copy plus delete), so relieving a full 1 GB workspace by 300 MB would take about 30 days of the account's whole allowance. Instead: (1) once the workspace passes a size threshold, **new projects are created in their own object** (copies nothing; `project.create` initializes the new object first, then commits the `projects` row); (2) a split of an existing project runs as an **online copy** under a daily rows budget `SPLIT_ROWS_PER_DAY`, with progress shown to the owner. Measure the rows-per-MB cost on a seeded project locally first, then fix the threshold from it (via `planLimits`).
- **The copy** (Workflow `SplitWorkspace`, steps under 10 ms CPU, idempotent): the project stays writable. (1) Copy the project's rows. (2) Replay the workspace `sync_log` for that project from where the copy started, keyed on (`entityId`, `projectId`) with rule 10's semantics; `activity` and `applied_tx` are copied by `created_at` watermark; at cutover copy all `activity` of issues moved **in** during the copy (whatever their `created_at`) and delete the `activity` of issues moved **out**. (3) A short freeze replays the last tail; writes during the freeze get the temporary reject `moved` (not `conflict`, which Task 1.11 rolls back). (4) Cutover: one workspace transaction sets `projects.host`, logged at workspace sync ID *S*; the new object records `meta.origin = { object, syncId: S }` and `meta.last_cutover_sync_id`, and its own sync IDs start at 1. (5) The workspace object deletes the project's rows in batches, unlogged (the rows still exist, in the new object). Task 4.2 never prunes the workspace `sync_log` below an active copy's position.
- **Clients after a cutover.** A client learns of the split from the `projects.host` change at *S* on its workspace socket; it sets `lastSyncIds[newObject] = 0` and sends `hello { object, lastSyncId: 0 }` to the new object (the normal floor rule sends `resnapshot` if that object has pruned). A fresh snapshot already sees `host` and snapshots the new object. Transactions in flight to the old object get `moved`; the client keeps them pending and resends them to the new host after its `caught-up` (the copied `applied_tx` rows make a resend a replay). A snapshot whose cursor `syncId` is below `meta.last_cutover_sync_id` gets 409 (restart). Changes from different objects have no defined order, so the client store tolerates references to entities it does not have yet (a placeholder until they arrive).
- **`issue.move` across two objects** (`moveIssue`): a Workflow whose steps are idempotent and keyed by the transaction's ID — (1) lock the issue in the source (writes to it get a temporary reject); (2) insert it into the target in batches with its comments, activity, labels and attachments (the target assigns the new number); (3) delete it in the source; both objects log their changes. Not atomic: a client that sees both projects may get the target `insert` first, and rule 10 shows the issue once, in the target. The `ack` arrives before the move finishes, so the client keeps the op pending until it sees the target's `insert`.
- **Mirrors (P2).** Project objects keep read-only mirrors of `members`, their own `projects` row, their own `project_members` rows and `labels`. After a split, `onMirrorChanged` writes one `access_outbox` row per affected host in the committing transaction, with a gap-free per-host `seq` (counter per host). The workspace object then calls each host's `syncAccess(rows, latestSeq)` in parallel and waits before sending the `ack`; it retries a failed push (about 3 attempts within 5 s), then sends the `ack` with `pendingHosts` and leaves the row to the alarm. A host applies mirror rows strictly in `seq` order, keeping `mirror_seq` and the lease time in `meta.mirror_state`: a push starting at `mirror_seq + 1` is applied; a push with a gap is applied only after `mirrorDelta(mirror_seq)` fills it; an old resend is ignored. The host's reply carries `mirror_seq`, and the workspace object deletes that host's outbox rows up to it. After applying, the host runs `refreshVisibility`. Pull on a miss (`mirrorRows(ids)`) is only an asynchronous pre-apply fallback for IDs absent from the mirror (`applyTransaction` is synchronous).
- **Notifications from a project host** (user ruling 2026-12-13, Task 2.4). A host cannot write `notifications`, which the workspace object owns. After the commit and the broadcast, the host appends the transaction's notification items to its own per-host outbox, with a gap-free `seq`, in its own `transactionSync`. The host pushes its outbox to the workspace object (an RPC through `cross-project.ts`, rule 3, with `latestSeq`), the same mechanism as `access_outbox` in the other direction. The workspace object applies items strictly in `seq` order, writes the rows, pushes `{ t: "notifications" }` to the recipients' sockets and replies with the last `seq` applied. The host then deletes its outbox rows up to that `seq`. A failed push is retried by the host's alarm, and a resend is ignored. There is still no Queue. Count the outbox rows (append and delete) in decision 0003's per-edit figures.
- **Attachments after a split** (Task 2.3): a `ProjectObject` commits `attachment.remove`, so its after-commit step deletes the R2 object and calls `quotaStub(env).removed(bytes)`, as the workspace object does. The upload route's visibility lookup and `submit` go to the issue's host. The download URL has no project, so after a split the client adds `?p=<projectId>` (it holds the row), the route sends the lookup to that project's host, and the host answers 404 for an attachment that is not its own. Test: `an attachment in a split project downloads and is removed from R2`.
- **Client manager:** `projectsHeld` and `dropProject` filter pending transactions by `projectId` only. Make them per object, so a project-object client cannot drop the workspace object's pending transactions (carried from Task 1.11).
- **Lease: `MIRROR_LEASE = 300 s`** (user ruling 2026-12-12). The mirror counts as current only for `MIRROR_LEASE` after its last **gap-free** confirmation (a push or `mirrorDelta` reply after which `mirror_seq` equals the sent `latestSeq`). The lease time is persisted in `mirror_state`, so it survives hibernation. After it expires the host confirms with one `mirrorDelta` before it admits a connection, applies a transaction or fans out a change; if the workspace object cannot be reached it **fails closed** (temporary reject, refuses connections, holds fan-out). Cost: at most 288 confirmations a day per host (1 workspace-object request + 1 row written each), 360–864 a day for *k* = 3 hosts. This is Review Focus #3's bound: with a failed push, a host fails closed at most 5 minutes after its last gap-free confirmation.
- **Keep-alives.** Using the Task 1.9 measurement: if auto-responded messages count as requests, ping project sockets only at the edge's idle limit, or close them in hidden tabs, before choosing between S1 and S2 for good.
- [ ] Tests: `planLimits defaults to free`; `new projects get their own object above the size threshold`; `issues are identical before and after the split`; `edits in a split project still reach an open browser`; `a removed member loses access to split projects`; `client says hello from 0 to the new object after cutover and misses nothing`; `snapshot across a cutover restarts`; `a resent outbox transaction after cutover is replayed, not applied twice`; `writes during the cutover freeze get moved and succeed after resend`; `issue.move across objects shows the issue once`; `a role upgrade reaches the host and the next edit is accepted`; `project.update of the key changes the key in the host's next ack`; `with a failed push, the host fails closed after the lease`; `a later push does not renew the lease while an earlier seq is missing`; `out-of-order pushes are applied in seq order`; `a project object woken inside its lease makes no confirmation RPC`; `an issue moved into a project during the copy keeps its older activity`; `a notifying edit in a split project notifies once through the host outbox`; `a failed outbox drain is retried and not applied twice`.
- [ ] Implement → pass → commit `feat: split large workspaces into project objects`.

### Task 4.4: Cross-project views

**Files:** Modify `cross-project.ts`; routes for "my issues". Test: `apps/worker/test/cross-project.test.ts`.

**Interfaces:** `queryAcrossProjects(workspaceId, actor, q: ResolvedQuery, cursor): Promise<{ issues; nextCursor }>` (Task 3.6's `searchAcrossProjects`, extended) — asks each host object that holds a visible project, in parallel, for its first page and merges by `updated_at DESC, id`; the cursor carries one position per host, not per project. Free-text results merged across hosts are ordered only approximately, because FTS5 `rank` (bm25) is relative to each object's index; the UI and API docs say so.
- [ ] Tests: `"my issues" merges issues from three project objects in order`; `paging across objects returns each issue once`.
- [ ] Implement → pass → commit `feat: cross-project views over split workspaces`.

### Task 4.5: Jira and YouTrack import on Workflows

**Files:** Create `apps/worker/src/jobs/import/{workflow.ts,jira-csv.ts,youtrack-json.ts}`, `apps/web/src/routes/settings.import.tsx`. Test: `apps/worker/test/import.test.ts` with fixture exports.

**Interfaces:** the user picks an export file (Jira CSV export, YouTrack JSON export) in the browser, which parses it and posts it in chunks of 200 rows that `ImportWorkflow` consumes; no calls to Jira or YouTrack APIs (Cloudflare-only rule). Import files never go to R2 (Global Constraints, 2026-12-13): Task 2.3's allowlist takes no CSV or JSON, and one path serves every deployment. `ImportWorkflow` parses in chunks of 200 rows per step (each under 10 ms CPU), maps users by email, states by name (unknown → Backlog), and submits transactions with `via: "import"`, one transaction per scope, routed through `cross-project.ts`. Progress is shown via an `import_jobs` row (workspace object).
- **Without R2** the import works the same way, since it never uses R2. Test: `import works without the FILES binding`.
- [ ] Tests: `fixture of 1,000 Jira issues imports with keys, states, assignees and comments`; `re-running an import is idempotent` (deterministic tx IDs from source IDs); `a malformed row is reported, not fatal`.
- [ ] Implement → pass → commit `feat: Jira and YouTrack import on Workflows`.

### Task 4.6: Bulk edits on Workflows, and exports

**Files:** Create `apps/worker/src/jobs/bulk-edit.ts`, `apps/worker/src/routes/export.ts` (the paged read route), `apps/web/src/lib/export.ts` (the browser build). Test: `apps/worker/test/bulk.test.ts`.

**Interfaces:** `POST /api/w/:id/bulk` `{ query: string; patch: IssuePatch }` → Workflow applying the patch in transactions of at most `TX_MAX_OPS` (20) issues, one scope (project) per transaction (the measured CPU cap of one commit event, ruled 2026-12-14; the server refuses larger ones), routed through `cross-project.ts`. **Exports never go to R2** (Global Constraints, 2026-12-13): the browser builds the JSON Lines file of all visible issues, comments and activity from its local store plus paged server reads for data it has not synced (`GET /api/w/:id/export?cursor=`, 50 issues a page, each under 10 ms), and downloads it directly. One path serves every deployment, and an export spends none of the attachment caps. Bulk **delete** is not offered.
- Test: `export works without the FILES binding`.
- [ ] Tests: `bulk state change over 500 issues lands in 10 transactions`; `export round-trips through the importer` (export → import into a fresh workspace → same issues).
- [ ] Implement → pass → commit `feat: bulk edits on Workflows, and exports`.

### Task 4.7: Deploy to Cloudflare button and setup guide

**Files:** Create `README.md` (button + quick start), `docs/self-hosting.md`; Modify `wrangler.jsonc` (no account-specific IDs; resources auto-provisioned; `"keep_vars": true`, so a deploy keeps the vars a deployer set in the dashboard instead of wiping them). Set `"keep_vars": true` again inside `env.staging`: Wrangler environments do not inherit every top-level key, so do not rely on inheritance. `env.staging.vars` holds `ENVIRONMENT = "staging"` only; its secrets are the four OAuth secrets and `DEV_ENDPOINTS_KEY`.

- [ ] `docs/self-hosting.md` covers: the Deploy to Cloudflare button; Google OAuth client with basic scopes only (`openid email profile`, so publishing needs no Google verification); the consent screen can be published **In production** only with an app home page and a privacy-policy URL on an authorized domain (Branding page), and the guide says (decision 0005): "Publishing status does not restrict sign-in: with only `openid email profile`, Google lets any account sign in, test user or not (Google: *Manage App Audience*). For these scopes Testing mode has none of its usual limits (same page: no test-user list, no warning, no 7-day expiry), so it is fine to stay in it. Who can see what is controlled by Filigree workspace membership: anyone can create an account and an empty workspace of their own, but sees nothing else without an invitation." — the guide covers both modes; GitHub OAuth App with the deployment's callback URL and `user:email` scope; **restricting sign-up (optional)**: set `ALLOWED_EMAIL_DOMAINS` and/or `ALLOWED_EMAILS` as dashboard variables (*Settings* → *Variables and Secrets*) or with `wrangler secret put`, not in `wrangler.jsonc`, so they survive upgrades (`keep_vars`); comma-separated (e.g. `example.com, example.org`; a subdomain must be listed itself); unset means anyone with a Google or GitHub account can sign up; existing users always sign in; for GitHub only the account's **primary** email counts, and it must be verified; a valid invite link lets its holder sign up from outside the list, and **an invite with no use limit works as an open sign-up link until it expires** (set a limit when the list matters); **enable Analytics Engine** once before the first deploy (Cloudflare dashboard → *Workers & Pages* → *Analytics Engine*, i.e. `https://dash.cloudflare.com/<account-id>/workers/analytics-engine`; opening the page switches it on; free, no card; do not create a dataset by hand, the Worker creates its own; without this the first deploy fails with error 10089 "You need to enable Analytics Engine"); **never declare `tail_consumers`** (Workers Paid only; deploys fail with code 100150); `wrangler secret put` for `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET` (no session secret: session tokens are hashed, not signed); **optional R2 for attachments and avatars** (decision 0006): enabling R2 is optional and needs a payment method (card) on file even inside the free tier (10 GB-month stored, 1M Class A and 10M Class B operations a month, free egress); R2 has no blocking spend limit, so Filigree caps itself at 8 GB stored and half the monthly operations, with per-user and daily upload limits a deployer may lower through vars but not raise. Steps: subscribe to R2 in the dashboard; **add a budget alert** (e.g. $1; it only sends email, the backstop for anything Filigree cannot count, such as files uploaded by hand in the dashboard); `wrangler r2 bucket create <name>`; add the `r2_buckets` binding `FILES` → that bucket; redeploy. **Keep the bucket private:** do not enable the `r2.dev` public URL and do not connect a custom domain, because every read must go through the Worker's checks and counters. **Never create R2 API tokens for Filigree:** it uses only the binding, and a token would let uploads bypass its limits. No CORS rule is needed (the browser talks only to the Worker). Without R2, everything except attachments and uploaded avatars works; upgrading = deploying a newer release; **running on the Paid plan** (set `PLAN = "paid"` as a dashboard variable, not in `wrangler.jsonc`, so it survives upgrades (`keep_vars`); what changes: larger workspaces before a split, higher daily limits; nothing else to configure; not tested by this project on a Paid account).
- [ ] Verify on a **fresh Free plan account without R2 and without a payment method**: button deploy succeeds (after the Analytics Engine step), sign-in works with each provider, a workspace can be created, and the attach and avatar controls are absent. **Then with R2 on**, following the guide's R2 steps: on that account once the user has added a card, or, if the user prefers not to, on the staging account with a second Worker name: the deploy succeeds, an image attachment uploads and renders, the bucket has no public URL, and no R2 API token exists. Record both runs in `docs/decisions/0010-fresh-account-deploy.md`.
- [ ] Commit `docs: deploy button and self-hosting guide`.

### Task 4.8: Upgrade test in CI

**Upgrade notes** (also in `docs/self-hosting.md`, Task 4.7): an existing deployment upgrading past Task 2.4 must run `wrangler queues consumer remove <queue> <script>` before deploying, or the deploy fails with code 11001 ("Queue handler is missing"). After that, the old Queue can be deleted. Never declare `tail_consumers` (Workers Paid only).

**Files:** Create `.github/workflows/upgrade.yml`, `scripts/upgrade-test.ts`.

- [ ] Job: deploy the previous release tag to a scratch environment (with the `DEV_ENDPOINTS_KEY` secret set there, so the seed call passes Task 1.8's dev-endpoint guard), create a workspace and run the seed (`medium` preset) plus 100 edits, deploy the current commit, then for every workspace call `GET /api/w/:id/health` (returns the object's `meta.schema_version`; Phase 1 keeps the version there, not in `PRAGMA user_version`) and assert all equal the latest migration and issue counts are unchanged. **`allowlist survives an upgrade`:** before the upgrade, set `ALLOWED_EMAIL_DOMAINS` on the scratch Worker as a dashboard variable (through the Workers script-settings API, as the dashboard does); after deploying the current commit, read the script's settings again and assert the variable is still there with the same value (`keep_vars`, Task 4.7).
- [ ] Verify: job green on `main`; a deliberately broken migration on a branch turns it red.
- [ ] Commit `ci: upgrade test from previous release`.

### Task 4.9: README, contributing guide

**Files:** `README.md`, `CONTRIBUTING.md` (setup, `pnpm` scripts, test layout, decision records, commit style; contributions are accepted under the repo's MIT `LICENSE`). `LICENSE` already exists (MIT).
- [ ] Commit `docs: README and contributing guide`.

### Task 4.10: Gate 4 — 1 GB workspace inside daily limits

**Files:** `tools/seed` preset `gigabyte`; `scripts/day-simulation.ts`.

- [ ] **Size check, locally** (`wrangler dev` / the Vitest workers pool run the same SQLite engine, and local runs cost no daily quota): seed a workspace to ~1 GB of object storage after pruning and assert `ctx.storage.sql.databaseSize` < 1 GB. Not on the Free account: ~1 GB is millions of rows written, weeks of the 100,000-a-day limit.
- [ ] **Daily-limit check, on the staging account** against the persistent `loadtest` workspace (Task 1.9); daily usage depends on activity, not on workspace size. Simulate a working day: 10 users, 200 searches, 2 agents, and **the planning value that is current in decision 0003 after Task 2.4's rerun** (today 4,900 edits), not a hard-coded figure, run in decision 0003's mix and spread over the 10 users and 2 agents, with notifications on. Keep tabs open with keep-alives running. Read the account's daily usage from the Cloudflare GraphQL Analytics API: requests, rows written, DO active time, KV writes, Queue operations — each under its Free plan limit in Global Constraints. Queue operations should be 0: notifications use no Queue (user ruling 2026-12-13, Task 2.4); any Queue operation is a finding.
  - **Attachments** (staging has R2, Task 2.3): the simulated day includes uploads and downloads (e.g. 50 uploads and 500 downloads), with their object requests (3 per upload, 2 per download) and rows written (6 per upload, plus download flushes) counted against the daily limits.
  - **Prune load:** a single day does not include it (it comes from edits made 30 days earlier). Either run `housekeep` on the same day over an aged `sync_log` of the same size, or assert that daily rows written ≤ 100,000 − 2.2 × edits.
  - **What production bills:** compare the account's GraphQL `rowsWritten` with the sum of `ApplyResult.rowsWritten` and of the notification writes (including the host outbox rows of Task 4.3 in a split workspace). This settles decision 0003's "Not settled locally" (are removed index entries and FTS5 shadow rows billed?). **Then raise the planning value** in decision 0003 to the bound the measured billing supports.
  - **Object requests:** report the share that keep-alives account for, and whether incoming WebSocket messages count 1:1 or 20:1 toward the 100,000 a day (decision 0004).
  - **A split workspace,** when simulated: count 1 + *k* socket opens per connect, the mirror pushes, and the lease confirmations (each 1 workspace-object request and 1 row written; at `MIRROR_LEASE = 300 s` about 360–864 a day for *k* = 3, 3.6–8.6 % of decision 0003's 10,000-row reserve), and check the reserve against them.
- [ ] Record results in `docs/decisions/0011-gate-4.md`. **Gate 4 check.**

---

## Budgets checked in CI

These limits are checked from Phase 1 on. Once a check exists, it blocks a merge when it fails, except the CPU budget: its gate runs after the staging deploy on pushes to `main`, so it never runs on a pull request, and a red gate means revert or fix forward (staging keeps the regressed build until then).

| Budget | Limit | How it is checked | From phase | Task |
|---|---|---|---|---|
| Click to new page | Issue pages and Inbox: painted in the first frame, no refresh missed (interval ≤ 1.5× the refresh period), ≥ 95 % per run (57 of 60). List pages and palette → issue on the 10,000-issue `perf` seed: 33 ms p95 (two frames). No network request between an input and the new page (user ruling 2026-12-14) | Playwright on the `perf` seed preset (Task 2.5): 3 warm-ups, then 60 navigations per kind, each from the input event's time to after the destination frame's paint. Honest limit: issue pages take 11–15 ms of work, so a late input can paint one refresh later. Gates merges only after 10 CI runs show its spread (Task 2.8) | 2 | 2.8 |
| CPU time per request | 10 ms per warm invocation (interim, until Tasks 2.10 and 2.11: at most 1 % of warm invocations over 10 ms, none over 20 ms); at most 1 % of a listed route's invocations over 7 ms; 50 ms per cold invocation | **Interim gate (2026-12-14), until Task 2.10:** the Tail Worker is Workers Paid only (code 100150) and is retired. The check reads every invocation in the load window from the SQL API: `events.workersInvocations` (Worker; `startupCpuTimeUs > 0` marks a cold one) and `events.durableObjectsInvocations` (objects; no cold flag, so all held to the warm rules), CPU in µs. Rules: any warm invocation over 20 ms fails; more than 1 % of the window's warm invocations over 10 ms fails, counted by `sampleInterval` (so a share of the invocations the rows stand for, not of stored rows), which lets a rare garbage-collection spike pass while a route that is over 10 ms as a rule fails (controller ruling 2026-12-14; Task 2.11 cuts the spikes); a cold one over 50 ms fails; a status that says a limit was exceeded fails. The per-route 1 % rule is skipped (no route label), and the check says so. Both datasets are sampled, so the rules judge every stored row and an invocation with no row of its own can be missed. Task 2.10 moves the check to Workers Logs (pending: the token needs Workers Observability Read), where `cpuTimeMs` is floored, so compare with `>=`. Original design, Tail Worker points on the staging deploy, after one warm-up request per route: any warm over-budget point (`cpuTime > 10`) fails; each route `load-staging.ts` drove to ≥ 100 invocations fails when its warm over-line points (> 7 ms) exceed 1 % of its exact request count; a cold invocation (an isolate's first) fails above 50 ms. Runs in `deploy-staging` after the deploy, on pushes to `main` only; worst snapshot page and search query; one 20-issue bulk edit (`BULK_TX_MAX_ISSUES`, Task 2.5); a small attachment load (3 uploads of 100 KB, 20 downloads, Task 2.3), gated at 10 ms. A 10 MB upload and download are measured by hand on staging (Task 2.3) | 1 | 1.9, 2.10, 2.11, 2.3, 2.5, 3.6 |
| Rows written per transaction | `ROWS_WRITTEN_BUDGET`, `ISSUE_UPDATE_ALL_FIELDS_BUDGET` and `ISSUE_UPDATE_SORT_ORDER_BUDGET` (decision 0003; e.g. ≤ 7 per one-field issue edit from 2.1); every op kind has a value, derived by the task that adds it | Worker test counts rows written per transaction type | 1 | 1.6, 2.1, 2.2, 2.3, 2.4, 2.5, 3.4, 3.8 |
| Rows written per day | 100,000; planning value 4,900 edits a day | Staging day simulation reads the account's GraphQL usage; the simulated day includes attachment uploads and downloads (6 rows per upload, at most 1,800 a day at the 300-upload cap; 1 per download flush, Task 2.3) | 4 | 2.3, 4.10 |
| Storage per workspace | 1 GB | Size of the seeded workspace's Durable Object after pruning | 4 | 4.10 |
| Attachment caps (only with R2) | 10 MB a file; 8 GB stored; 500,000 uploads and 5,000,000 downloads a month (half the R2 free tier); 30 uploads per user an hour; 300 uploads per deployment a day | Worker tests on the Miniflare R2 binding hit each cap with the limits lowered through vars; the staging manual check hits one cap for real (Task 2.3) | 2 | 2.3, 4.2 |
| KV writes | 1,000 a day | KV used only for settings and OAuth tokens; test counts writes per agent session | 3 | 3.9 |
| Sync correctness | No lost or duplicated changes | Two-client, reconnect and resend tests | 1 | 1.6, 1.7, 1.12 |

## Decisions and open questions

| Decision | Options | Settle before | Record |
|---|---|---|---|
| Sync engine | **Decided: custom Linear-style engine** (2026-12-09; confirmed by the user 2026-12-12). Replicache is the reference design for the client side and the push/pull shape, ideas only | Phase 1 | 0001 |
| Local store | **Decided: in-memory MobX object graph persisted to IndexedDB** (follows the sync engine) | Phase 1 | 0001 |
| Snapshot paging | **Decided:** `SNAPSHOT_PAGE_SIZE = 250`, `CATCHUP_BATCH = 250`, `CATCHUP_MAX = 5_500` | Phase 1 | 0002 |
| Write cost | **Decided:** schema merges, restricted FTS5 update trigger, `ROWS_WRITTEN_BUDGET`; planning value 4,900 edits a day (5,000 before Task 2.4) | Phase 1 | 0003 |
| Project split boundary | **Decided:** placement, G2, socket per host (S1), mirrors with `MIRROR_LEASE = 300 s` (user ruling 2026-12-12), Phase 1 rules (Global Constraints) | Phase 1 | 0004 |
| Notifications | **Decided (user ruling 2026-12-13): no Queue.** The committing object writes notification rows after the commit and the broadcast, in its own `transactionSync`, and pushes `{ t: "notifications" }`; after a split a project host sends them through a per-host outbox (Task 4.3). One Queue message per transaction would allow only about 3,333 notifying transactions a day per account | Phase 2 | Task 2.4; spec note |
| Sign-in | **Decided: our own OAuth code for Google and GitHub (WebCrypto and `fetch`, no library), plus our own D1 users, accounts and sessions** (user rulings 2026-12-12: Better Auth failed the 10 ms CPU rule; Arctic, used by the spike, was deprecated upstream on 2026-07-29, so we make the same requests ourselves). Holds only if Task 1.4's real-provider check passes (every warm callback < 10 ms) | Phase 1 | 0005 |
| Attachments | **Decided (user ruling 2026-12-13): R2 stays optional and is reached only through the Workers binding.** No R2 API tokens, no presigned URLs, a private bucket; the Worker enforces 10 MB a file, a safe-type allowlist, 8 GB stored, monthly operations at half the free tier and upload rate limits, counted exactly in one `QuotaObject` per deployment; the budget alert is the backstop. Imports and exports never use R2. Tested locally and in CI on the Miniflare binding and on staging (bucket `filigree-staging-files`). Replaces the presigned-URL design with its 25 MB limit | Phase 2 | 0006 |
| Query parser | Peggy (plan default) or Chevrotain | Phase 3 | 0007 |

**Licence: MIT** (decided 2026-12-09; `LICENSE` is the repo's first commit, copyright Habib Yahya). Consequence: no Gateweave Track code, CSS, copy or images may be copied, because Track is AGPL-3.0. Its layout is reproduced from our own spec only.

Choices this plan made that the spec leaves open (change them here if you disagree): roles `owner/admin/member/viewer`; default workflow states; priority scale 0–4; upload limit 10 MB and the other attachment caps (decision 0006); agent rate limits 60 writes and 10 deletes per minute; sync-log retention 30 days; "active" issue = not archived/deleted and updated within 180 days or still open; imports from export files rather than Jira/YouTrack APIs.

Open questions carried over from the doc:

- [ ] Who builds it, and are there target dates? This plan uses gates, not dates, until both are known.
- [ ] Is real-time co-editing of descriptions (Yjs) needed, and in which phase?
- [ ] Does offline editing stay out of scope for the first release? (Plan assumes yes; Task 1.12 still makes brief disconnects safe.)
- [ ] The spec lists **SLA checks** (cron) and **Email Service owner alerts**, but no phase builds an SLA or alert feature. Specify them or drop them.

Open questions from the Phase 0 decisions:

- [x] **New-member gap. Decided 2026-12-12 (user): option B, a `visibility` message plus a client per-project backfill.** The workspace object sends each socket its full visible project set after `hello` and whenever `refreshVisibility` changes it; the client backfills gained projects through `snapshot?projects=` (buffering their incoming changes until the pages are applied) and drops lost ones, tracking `loadedProjects` per object. This also covers a user who loses a project but stays a member. Tasks 1.2 (message), 1.7 (server), 1.8 (`?projects=` filter, `POST /api/dev/member`), 1.10 (`loadedProjects`, `dropProject`), 1.11 (backfill), 1.12 (e2e). Rejected: a full `resnapshot` on every widening (reloads the whole workspace in every tab, misses narrowing), and streaming rows over the socket (paging state across hibernation).
- [ ] **Do incoming WebSocket messages count 1:1 or 20:1 toward the 100,000 daily Durable Object requests?** Task 4.10 reads the real count. *Answered 2026-12-13 (Task 1.9 Step 4): messages answered by `setWebSocketAutoResponse` are not counted at all (decision 0004).* The answer sets the keep-alive interval (1.11) and the S1/S2 comparison (decision 0004).
- [ ] **Split rows cost** (about 10,000 rows written per MB, an estimate) and the size threshold for new per-project objects: measure locally in Task 4.3 before fixing the threshold.
- [x] **Open sign-up (decision 0005). Decided 2026-12-12 (user): an optional sign-up allowlist with an invite bypass.** `ALLOWED_EMAIL_DOMAINS` and `ALLOWED_EMAILS` (both unset = open), checked only when a new user would be created; a valid invite link admits its holder anyway. Task 1.4 builds the allowlist, Task 2.2 the bypass, Task 4.7 documents it.
