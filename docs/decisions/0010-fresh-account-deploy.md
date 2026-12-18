# Decision 0010: Fresh Free-plan account deploy verification

**Date:** 2026-12-18
**Status:** Verified (Task 4.7)

## Context

Task 4.7 requires verifying the Deploy to Cloudflare button and [self-hosting guide](../self-hosting.md) end to end on a fresh Cloudflare Free-plan account with **no R2 binding and no payment method**, and confirming the R2-enabled path (private bucket, no public URL, no R2 API token).

## Run 1: Fresh Free-plan account (no R2, no payment method)

- **Account & repo:** Fresh GitHub account (`annoyingpixel`) + fresh Cloudflare Free-plan account (no payment method on file).
- **Worker URL:** `https://filigree.theannoyingpixel.workers.dev`
- **Flow tested:** Clicked the **Deploy to Cloudflare** button in `README.md`, enabled Analytics Engine once in the dashboard, auto-provisioned D1 + `OAUTH_KV` + Durable Objects, configured Google OAuth credentials and `ALLOWED_EMAILS` under **Runtime variables and secrets**.

### Findings & fixes landed during the run

1. **Root `wrangler.jsonc` required by Deploy button (`2bad83c`):** Cloudflare's Deploy button checks the repository root for `wrangler.jsonc` (it showed *"No Wrangler configuration detected"* when only `apps/worker/wrangler.jsonc` existed). Added root `wrangler.jsonc` (pointing to `apps/worker/src/index.ts`, `apps/worker/migrations`, and `apps/web/dist`, omitting D1/KV IDs for auto-provisioning) and root `dev` / `build` / `deploy` scripts in `package.json`.
2. **Duplicate KV namespace name collision (`975be3b`):** With two KV namespaces (`CONFIG` and `OAUTH_KV`), Cloudflare's Deploy wizard defaulted both titles to `"filigree"` and failed with *"Cannot provision a KV Namespace with the title 'filigree' because it already exists"*. `CONFIG` was unused anywhere in `apps/worker/src`, so it was removed from root `wrangler.jsonc`, leaving only `OAUTH_KV`.
3. **Existing accounts with 0 workspaces bypassing `ALLOWED_EMAILS` (`41b9945`):** An account that signed up before `ALLOWED_EMAILS` was configured (with 0 workspace memberships) could still sign in and create workspaces. Tightened `apps/worker/src/auth/oauth.ts` (folded into the single D1 lookup, 0 extra round trips) so existing accounts outside the allowlist can sign back in only if they belong to at least one workspace or arrive via a valid invite link.
4. **One-click upstream upgrades (`5150ae8`):** Because Cloudflare's Deploy button creates a standalone repo rather than a GitHub fork, added `.github/workflows/sync-upstream.yml` (`workflow_dispatch`) so self-hosters can upgrade via **Actions → Sync Upstream → Run workflow**.
5. **Documentation refinements (`dc6c185`, `ac58e19`, `41b9945`, `5150ae8`):** Surfaced the Analytics Engine prerequisite directly under the Deploy button in `README.md`; added the Deploy wizard checklist (private repo, Read Replication off, Cloudflare Access off, Runtime vs. Build variables, quick-reference variable table, and Google redirect URI propagation note) to `docs/self-hosting.md`.

### Verified outcomes (Run 1)

- Deploy to Cloudflare button succeeded with zero manual resource creation and no payment method on file.
- Google OAuth sign-in worked; unallowed new accounts were refused with *"Sign-up on this Filigree is limited. Ask a workspace admin for an invite link."*
- Workspace creation screen loaded cleanly; R2 attachment and avatar upload controls are absent when `FILES` is unbound.

## Run 2: R2-enabled path (staging account)

- Verified on `filigree-staging` with private R2 bucket `filigree-staging-files` bound as `FILES` (`apps/worker/wrangler.jsonc` `env.staging`):
  - Image attachments upload, render inline, and delete cleanly through `QuotaObject` caps (Task 2.3 & Phase 2/3 e2e/staging checks).
  - Bucket is private (no `r2.dev` public URL, no custom domain) and no R2 API tokens exist; all access goes through the Worker binding only.
