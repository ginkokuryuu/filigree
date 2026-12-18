# Filigree

A fast, local-first issue tracker for engineering teams and AI agents, built to run on **Cloudflare's Free plan** (Workers, Durable Objects with SQLite, D1, KV, Analytics Engine) with zero external services and no payment method required.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/ginkokuryuu/filigree)

> **Before clicking Deploy:** open **Workers & Pages → Analytics Engine** in your Cloudflare dashboard once (free, no card) so the first deploy doesn't fail with error `10089`. See the [Self-hosting guide](docs/self-hosting.md) for the full setup steps (OAuth sign-in, optional allowlist, and optional R2 attachments).

## Highlights

- **Local-first sync** — Custom Linear-style sync engine backed by Durable Object SQLite + IndexedDB + MobX. List, board, inbox, trash, and issue navigations render in-memory with zero network requests.
- **One query language** — Hand-written recursive-descent parser shared by the client filter bar (CodeMirror 6 + Lezer highlighting & autocomplete), saved views, server search (SQLite FTS5), and MCP agents.
- **MCP-native for AI agents** — Built-in OAuth 2.1 + PKCE server (`/authorize`, `/token`, `/register`, `/mcp`) with per-agent scopes (`read`, `write`, `delete`), rate limits, and attribution (`via <agent>`).
- **Scale within Free limits** — Partial snapshots with on-demand history, daily Cron housekeeping, automatic per-project Durable Object splitting above plan thresholds, Jira CSV / YouTrack JSON / JSONL import, bulk edits, and browser-built JSONL exports.
- **Optional R2 attachments** — Works out of the box without R2 or a credit card; enable a private R2 bucket anytime for attachments and avatars with strict built-in caps.

## Quick start (local development)

Prerequisites: **Node.js 22+** and **pnpm 10+**.

```bash
pnpm install
pnpm dev
```

This starts the Vite frontend and `wrangler dev --env local` (Miniflare with local D1, Durable Objects, KV, and R2).

### Common commands

| Command | Description |
|---|---|
| `pnpm dev` | Run web + worker locally |
| `pnpm build` | Build all packages, web bundle, and worker |
| `pnpm typecheck` | Type-check every workspace package and `scripts/` |
| `pnpm lint` | Run ESLint across the monorepo |
| `pnpm test` | Run all Vitest unit, worker, and CPU timing suites |
| `pnpm e2e` | Run Playwright end-to-end and frame-budget performance tests |

## Documentation

- [Self-hosting guide](docs/self-hosting.md) — Deploy to Cloudflare, OAuth setup, allowlists, optional R2, MCP agents, upgrades, and Paid plan.
- [Query language](docs/query-language.md) — Grammar, fields, dates, FTS5 matching, and server-search limits.
- [Architecture decision records](docs/decisions/) — Sync engine, snapshot paging, write budgets, project splitting, auth, R2 caps, query parser, agent rate limits, and search scale.
- [Contributing](CONTRIBUTING.md) — Repo layout, testing, and commit conventions.

## License

MIT — see [LICENSE](LICENSE).
