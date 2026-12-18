# Contributing to Filigree

Contributions are welcome and accepted under the repository's MIT [LICENSE](LICENSE).

## Prerequisites

- **Node.js 22+**
- **pnpm 10+**

## Setup

```bash
git clone https://github.com/habib-yahya/filigree.git
cd filigree
pnpm install
```

## Workspace layout

```text
packages/
  domain/     # Shared types, validation, roles, issue keys, fractional ordering
  sync/       # Wire protocol (Zod), object naming, op scopes/tags, write budgets
  query/      # Hand-written query parser, resolver, client & SQL/FTS5 compilers, Lezer grammar
apps/
  worker/     # Cloudflare Worker (Hono), WorkspaceObject, ProjectObject, QuotaObject, OAuth/MCP, Workflows
  web/        # React + TanStack Router + MobX + IndexedDB + CodeMirror 6 + Tailwind
tools/
  seed/       # Deterministic workspace generator (`small`, `medium`, `large`, `perf`, `gigabyte`)
scripts/      # Staging load, CPU budget gate, weekly CPU check, upgrade test, day simulation
docs/
  decisions/  # Architecture Decision Records (ADRs 0001+)
```

## Scripts

```bash
pnpm dev        # Start local web + worker (`wrangler dev --env local`)
pnpm typecheck  # Type-check all packages, apps, and scripts
pnpm lint       # ESLint (includes the Durable Object stub isolation rule)
pnpm test       # Vitest across domain, sync, query, seed, web, worker, and scripts
pnpm e2e        # Playwright end-to-end + 10,000-issue frame-budget perf gate
pnpm build      # Production build
```

## Engineering constraints

Before making changes, please review the architecture decision records in [`docs/decisions/`](docs/decisions/):

1. **Cloudflare Free plan by default** — No Paid-only bindings (`tail_consumers`, Queues, paid-only services) in default `wrangler.jsonc`. R2 (`FILES`) must remain optional.
2. **10 ms CPU budget** — Every warm Worker request and Durable Object event stays under 10 ms CPU.
3. **100,000 rows written/day** — Every transaction op is budgeted in `packages/sync/src/budgets.ts` (decision 0003).
4. **DO stub isolation** — Only `apps/worker/src/workspace/cross-project.ts`, `apps/worker/src/quota/stub.ts`, and `apps/worker/test/**` may call `.getByName()` / `.idFromName()` (enforced by ESLint).

## Commit style

Use short imperative Conventional Commits:

- `feat: ...` / `feat(web): ...` / `feat(query): ...`
- `fix: ...`
- `docs: ...`
- `test: ...`
- `ci: ...`

Run `pnpm typecheck`, `pnpm lint`, and `pnpm test` before opening a pull request.
