# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Small teams who deploy their own copy of Filigree to their own Cloudflare account and run their daily work in it: filing, triaging, assigning and closing issues across a few projects. The person who deploys it is usually one of the team, not a dedicated admin, and sets it up once from the setup guide. Habib's own team is the first of these teams, not a special audience.

Members have one of four roles in a workspace: owner, admin, member, viewer. Coding agents (Claude Code, Cursor, Codex) are a second kind of user: they connect over MCP with a person's permissions and read, change and delete issues the way that person would.

## Product Purpose

An open-source, local-first issue tracker, an alternative to Linear, Jira and YouTrack, that a team hosts itself for free. Every screen reads a local copy of the workspace, so opening an issue paints in the first frame and switching views takes at most two (the click-to-page budget below), with no spinners on common actions. Success: a team runs its daily work in it for months without paying for hosting, without losing data, and without waiting on the network.

## Positioning

**Own your data, on your own free Cloudflare account.** Filigree runs entirely on the deployer's own Cloudflare account, on the Workers Free plan by default, with no outside database, search server or SaaS. When a feature or screen trades one thing for another, staying inside the Free plan's limits and keeping the data on the team's own account wins.

Speed comes from the same design (a local copy of the data, one Durable Object per workspace), and agent access (MCP) is part of the product, but neither outranks ownership and the Free plan.

## Operating Context

- Each deployment holds one or more workspaces; a workspace holds projects with keys (`WEB`), and issues are keyed `<PROJECTKEY>-<n>` (`WEB-123`).
- Sign-in is Google or GitHub only; there are no passwords. A deployer can limit sign-up to listed email domains or addresses; invite links admit people outside that list.
- People keep the app open all day in a browser tab, on desktop mostly, with phones for checking and quick edits. Several tabs and several teammates edit live; changes from others appear without a reload.
- Search uses a structured query language (`assignee:me state:open "crash"`), compiled on the server and run locally on the client.
- Agents edit through MCP; their changes are shown as the person's, marked "via" the agent (for example "Ana Ruiz (via Claude Code)").

## Capabilities and Constraints

- Hard rule: Cloudflare only (Workers, Durable Objects, D1, R2, Queues, Workflows, KV, Analytics Engine, Email Service). Only exceptions: Google and GitHub sign-in.
- Free plan limits shape the product: 10 ms CPU per request, 100,000 SQLite rows written a day per account (planning value 4,900 edits a day per deployment, decision 0003), 1 GB per workspace object, 1,000 KV writes a day, 10,000 Queue operations a day.
- R2 is optional. Attachments and uploaded avatars exist only when the deployer enables R2; every other feature works without it, and the UI hides what is switched off.
- Click to new page (user ruling 2026-12-14, plan Task 2.8): issue pages and the Inbox paint in the first frame after the click, with no screen refresh missed; list pages, and the palette's issue, paint within two frames (33 ms p95) on 10,000 issues. No network request between the click and the page.
- Offline editing is out of scope for the first release. The app shows when it is offline; instant UI is the requirement.
- Deletes are soft. There is no bulk-delete tool.
- Terminology: workspace, project (with a key and workflow states), issue, label, priority (none, urgent, high, medium, low), comment, activity, member, role, invite, view (saved search), inbox (notifications).

## Brand Commitments

The name "Filigree" is the only brand asset. There is no logo and no defined voice yet. The product must not resemble Linear's, Track's or any other product's brand. The UI layout follows Gateweave Track's structure (AGPL-3.0) described in our own words; no code, CSS, copy, icons or images are taken from it. Filigree is MIT licensed.

## Evidence on Hand

- Architecture spec: `docs/superpowers/specs/2026-12-08-filigree-architecture.md`.
- UI layout spec (structure fixed, look open): `docs/superpowers/specs/2026-12-08-filigree-ui-layout.md`.
- Decision records 0001–0006 in `docs/decisions/`.
- Seed data presets (`tools/seed`) for realistic demo workspaces.
- No users, testimonials, benchmarks against other products, or pricing exist. Do not invent them.

## Product Principles

1. **The Free plan is the design budget.** A feature that cannot run inside the Free plan's limits is reshaped or cut, not made Paid-only.
2. **Local first, so nothing waits.** Every screen draws from the local store; the network never sits between a click and the next page.
3. **The team owns its data.** Everything lives in the deployer's own Cloudflare account, and nothing calls out to a third party except sign-in.
4. **Agents work like teammates.** An agent acts with a person's permissions, and its changes are visible and attributed.
5. **Familiar beats novel.** People move from Linear, Jira or YouTrack; known tracker patterns win over invention.

## Accessibility & Inclusion

WCAG 2.2 AA. On top of that, the layout spec's floor (§9): every icon-only control has an accessible name; every picker works by keyboard; focus is always visible; rows and cards are links whose accessible name is the title, with the key read first; colour is never the only signal for status or priority; rows are 40px, and in-row controls (checkbox, pickers) have a hit area of at least 24px (WCAG 2.5.8; 32px would overlap at the rows' spacing), 44px on touch. Motion respects reduced-motion settings.
