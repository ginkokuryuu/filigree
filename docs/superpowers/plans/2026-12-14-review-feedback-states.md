# Review and Feedback States Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every project's workflow becomes Backlog → Todo → In Progress → Review → Feedback → Done → Canceled. The three in-progress states get distinct symbols.

**Architecture:**
- **New projects** take the seven states from `DEFAULT_WORKFLOW_STATES`.
- **Existing projects** get the two new states from workspace-object schema migration 7. It inserts and logs them in `sync_log`, so clients receive them through normal sync.
- **The web app** works out each started state's fill from its order among its project's started states. This is a cached store lookup.

**Tech Stack:** Cloudflare Durable Object SQLite, Vitest (`@cloudflare/vitest-pool-workers` for the worker, jsdom for web), React 19 + MobX, Playwright.

**Spec:** `docs/superpowers/specs/2026-12-14-review-feedback-states-design.md`

## Global Constraints
- **Free plan is iron-clad.** Migration 7 writes per project only, never per issue. No protocol, D1 or client-store schema change.
- **Exact names and categories:** `Review` / `started` and `Feedback` / `started`.
- **Default order:** Backlog, Todo, In Progress, Review, Feedback, Done, Canceled, with positions 0–6.
- **Fill of a started state:** `(i + 1) / (n + 1)` of the circle, where `i` is its index among its project's started states by position and `n` is their count. One started state gives ½, which is today's look. Three give ¼, ½ and ¾.
- **Feedback's tone:** a `started` state named `Feedback` (case-insensitive) is drawn in `--contour`. Every other started state keeps `--status-started` (ochre). The name always shows beside the symbol.
- **Performance:** the list and board perf gates (`apps/web/e2e/perf.spec.ts`) stay green, so no per-row work beyond a map lookup.
- **Commits:** one per task, staged by explicit path, each ending with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. No raw control or format characters in source.

## Review Focus
1. **A project that already has a state named Review or Feedback** (any case) does not get a second one (Task 1, test `migration 7 skips a name the project already has`).
2. **A workspace with many issues:** migration 7 writes the same number of rows whatever the issue count (Task 1, test `migration 7 writes per project, not per issue`).
3. **A tab that was open across the deploy** receives the two states with no reload. They arrive as `sync_log` inserts after its `lastSyncId` (Task 1, test `migration 7 logs each new state`).
4. **Issues filtered or grouped by state** across projects still merge same-named states into one group (the existing `issue-groups` rule). Review and Feedback appear as their own groups in workflow order (Task 2, test in `issue-groups.test.ts`).
5. **A project with only one started state** (a seeded or older workspace) keeps today's half-filled symbol (Task 2, test `one started state is half filled`).

---

### Task 1: Default states and migration 7

**Files:**
- Modify: `packages/domain/src/entities.ts` (`DEFAULT_WORKFLOW_STATES`)
- Modify: `packages/domain/src/validate.test.ts`
- Modify: `apps/worker/src/workspace/schema.ts` (append migration `version: 7`)
- Modify: `apps/worker/src/workspace/apply.ts`, only the doc comment of `createProject`: "positions 0-6"
- Test: `apps/worker/test/workspace-migrate.test.ts`, `apps/worker/test/members.test.ts` (its expected-states check follows `DEFAULT_WORKFLOW_STATES` already; it must still pass)

**Interfaces:**
- Produces: `DEFAULT_WORKFLOW_STATES` holds seven entries in the order of the Global Constraints.
- **Migration 7 `up(sql)`**, for each row of `projects`:
  1. Read the project's states.
  2. For each of `Review` and `Feedback` the project has no state of (name compared case-insensitively):
     - insert a `workflow_states` row with a new `crypto.randomUUID()` id, `category = "started"`, and a position strictly between `a`, the maximum position of the project's `started` states, and `b`, the minimum position of its `completed` states;
     - Review goes at `a + (b - a) / 3` and Feedback at `a + 2 * (b - a) / 3`;
     - if the project has no started state, `a` is the maximum position below `b`; if it has no completed state, `b` is `a + 1`.
  3. Log each insert through `logInsert(new CountingSql(sql), "migrate:7", actor, "workflow_state", row, Date.now())`. `actor` is `{ userId: <the first member with role 'owner', by user_id>, via: null }`.
  4. A project in an object with no owner member is skipped. That can't happen in practice; the skip keeps the migration from throwing.
- Reuse `insertEntity` and `logInsert` from `apply.ts` (import them; don't copy them).

- [ ] **Step 1: Update the domain test** (`validate.test.ts`, the `DEFAULT_WORKFLOW_STATES` block) to expect `[["Backlog","backlog"],["Todo","unstarted"],["In Progress","started"],["Review","started"],["Feedback","started"],["Done","completed"],["Canceled","canceled"]]`.
- [ ] **Step 2: Write the failing worker tests in `workspace-migrate.test.ts`.** Each sets an object up at version 6: run `migrate` with `WORKSPACE_MIGRATIONS.filter(m => m.version <= 6)`, seed an owner member, then a project with the old five states at positions 0–4 and 3 issues. Then run `migrate(storage, WORKSPACE_MIGRATIONS)`.
  - `migration 7 adds Review and Feedback between In Progress and Done`:
    - the project's states ordered by position are `Backlog, Todo, In Progress, Review, Feedback, Done, Canceled`;
    - Review's and Feedback's category is `started`;
    - `readVersion` is 7.
  - `migration 7 logs each new state`: `sync_log` has exactly 2 new rows with `tx_id = 'migrate:7'`, `entity = 'workflow_state'`, `action = 'insert'`, whose `data` names `Review` and `Feedback`.
  - `migration 7 skips a name the project already has`: a project that already has a state named `review` gets only Feedback.
  - `migration 7 writes per project, not per issue`: with 3 issues or with 300, the count of new `workflow_states` plus `sync_log` rows is the same (4).
  - `a fresh workspace's first project has the seven default states`: after `init`, the states equal the domain list with positions 0–6.
- [ ] **Step 3: Run them and see them fail.** From `apps/worker`: `pnpm exec vitest run test/workspace-migrate.test.ts`.
- [ ] **Step 4: Implement** the domain list, migration 7 and the comment.
- [ ] **Step 5: Run the tests and see them pass,** then run `pnpm typecheck`, `pnpm lint` and `pnpm test` from the repo root.
- [ ] **Step 6: Update the e2e tests** for the seven-column default. In `apps/web/e2e/board.spec.ts`, a workspace created through the app (not the seed tool) now shows 7 columns. Adjust only tests that create projects through the API. Seeded workspaces keep the seed tool's five states. Run `pnpm e2e -- board pickers` and expect PASS.
- [ ] **Step 7: Commit** `feat: Review and Feedback workflow states, added to existing projects by object migration 7`

### Task 2: Distinct symbols for the in-progress states

**Files:**
- Modify: `apps/web/src/components/issues/status-icon.tsx`
- Modify: `apps/web/src/store/workspace-store.ts` (one computed lookup)
- Modify: every `StatusIcon` call site that has a state, to pass the state's look (`board.tsx`, `board-card.tsx`, `issue-row.tsx`, `virtual-issue-list.tsx`, `pickers.tsx`, `properties-panel.tsx`, `filter-menu.tsx`, `bulk-bar.tsx`, `create-issue-dialog.tsx`, `issue-activity.tsx`, `command-palette.tsx`, `routes/issues.tsx`)
- Modify: `apps/web/src/index.css`, only if a `--status-feedback` alias is wanted (`var(--contour)`, both themes)
- Test: `apps/web/src/components/issues/status-icon.test.tsx` (create), `apps/web/src/lib/issue-groups.test.ts`

**Interfaces:**
- Consumes: Task 1's seven default states.
- Produces:
  - `export interface StateLook { category: WorkflowStateCategory; fill: number; tone: "default" | "feedback" }`.
  - `StatusIcon({ category, fill?, tone?, className })`: `fill` defaults to ½ and `tone` to `"default"`. A `started` symbol draws the circle outline plus a pie wedge of `fill` of a turn, starting at 12 o'clock and running clockwise. Other categories ignore `fill`. `tone: "feedback"` uses `text-contour`.
  - `store.stateLook(stateId: string): StateLook | undefined`: a MobX `computed` map over `workflowStates` (rebuilt only when states change), giving each state's look by the Global Constraints rules.
  - Call sites that hold a `stateId` pass `{...store.stateLook(id)}`. Those that hold only a category (a merged group header) keep the defaults, except merged groups named Review or Feedback, which use the look of their first state.

- [ ] **Step 1: Write failing tests in `status-icon.test.tsx`** (render to static markup):
  - `one started state is half filled`: a single started state's look has `fill` 0.5.
  - `three started states fill a quarter, a half and three quarters`: `stateLook` over a project with the seven defaults gives In Progress 0.25, Review 0.5, Feedback 0.75, and Feedback's `tone` is `"feedback"`.
  - `the wedge follows fill`: the `started` path for `fill` 0.25 differs from the one for 0.75, and neither is drawn for `backlog`.
  - `tone feedback draws in contour`: the svg's class contains `text-contour`.
- [ ] **Step 2: Add a test to `issue-groups.test.ts`.** Two projects with the seven defaults group into seven state groups in workflow order: Backlog, Todo, In Progress, Review, Feedback, Done, Canceled.
- [ ] **Step 3: Run them and see them fail.** From the repo root: `pnpm exec vitest run apps/web/src/components/issues/status-icon.test.tsx apps/web/src/lib/issue-groups.test.ts`.
- [ ] **Step 4: Implement** `StateLook`, the `StatusIcon` wedge and tone, `store.stateLook`, and the call sites.
- [ ] **Step 5: Run the tests and see them pass,** then `pnpm typecheck`, `pnpm lint`, `pnpm test` and `pnpm e2e` (perf gates included). Then run `sh C:/Users/hohoh/.claude/skills/impeccable/scripts/impeccable detect --json apps/web/src` from the repo root and expect `[]`.
- [ ] **Step 6: Commit** `feat(web): each in-progress state has its own symbol; Feedback in contour`
