# Self-hosting Filigree on Cloudflare

Filigree runs entirely on Cloudflare's **Free plan** (Workers, Durable Objects with SQLite, D1, KV, Analytics Engine) with **no payment method required**. Attachments and uploaded avatars via R2 are optional.

---

## 1. Before your first deploy

### Enable Analytics Engine (required, free, no card)

Open the Cloudflare dashboard → **Workers & Pages** → **Analytics Engine** (`https://dash.cloudflare.com/<account-id>/workers/analytics-engine`). Opening the page enables Analytics Engine for your account.

- Do **not** create a dataset by hand; the Worker creates its own on first write.
- Skipping this step causes the first deploy to fail with error `10089` (*"You need to enable Analytics Engine"*).

> **Note:** Never declare `tail_consumers` in `wrangler.jsonc`. Tail Workers require the Workers Paid plan and cause Free-plan deploys to fail with code `100150`.

---

## 2. Deploy to Cloudflare

### Option A: Deploy to Cloudflare button

Click the **Deploy to Cloudflare** button in the [README](../README.md) to create a copy of the repository and auto-provision the Worker, Durable Objects, D1 database, and `OAUTH_KV` namespace.

In the Cloudflare setup wizard:
- **Create private Git repository:** check this (recommended for a personal or team deployment).
- **D1 → Enable Read Replication:** leave **unchecked** (auth and session revocation require strong consistency).
- **Protect with Cloudflare Access:** leave **unchecked** (Filigree has its own OAuth sign-in + allowlist, and Access would block OAuth callbacks and MCP agents).
- **Variables:** you can skip OAuth credentials during the initial deploy so Cloudflare gives you your live `https://<worker>.workers.dev` URL first, then add them right after under **Runtime variables and secrets** (not *Build → Variables and secrets*).

### Option B: Deploy from the CLI

```bash
pnpm install
pnpm build
pnpm --filter @filigree/worker exec wrangler d1 migrations apply filigree --remote
pnpm --filter @filigree/worker deploy
```

`apps/worker/wrangler.jsonc` sets `"keep_vars": true` at both top-level and `env.staging`, so variables you configure in the Cloudflare dashboard survive future upgrades.

---

## 3. Configure sign-in (Google and/or GitHub OAuth)

Filigree offers a provider on the sign-in page only when both its client ID and client secret are set. You need at least one provider.

### Google OAuth

1. In Google Cloud Console → **APIs & Services** → **Credentials**, create an **OAuth client ID** (Web application).
2. Add your authorized redirect URI (exact match, no trailing slash — Google Cloud Console can take 1–5 minutes to propagate after clicking **Save**):
   ```
   https://<your-worker-url>/api/auth/callback/google
   ```
3. Request basic scopes only (`openid email profile`). Because no sensitive or restricted scopes are requested, Google verification is not required.
4. **Testing mode vs. In production:**
   - The consent screen can be published **In production** only with an app home page and a privacy-policy URL on an authorized domain (Branding page).
   - Publishing status does not restrict sign-in: with only `openid email profile`, Google lets any account sign in, test user or not (Google: *Manage App Audience*). For these scopes Testing mode has none of its usual limits (same page: no test-user list, no warning, no 7-day expiry), so it is fine to stay in it. Who can see what is controlled by Filigree workspace membership: anyone can create an account and an empty workspace of their own, but sees nothing else without an invitation.

### GitHub OAuth

1. In GitHub → **Settings** → **Developer settings** → **OAuth Apps**, create a **New OAuth App**.
2. Set **Authorization callback URL** to:
   ```
   https://<your-worker-url>/api/auth/callback/github
   ```
3. Filigree requests the `user:email` scope only.

### Set OAuth secrets

Add your provider credentials in the Cloudflare dashboard under **Workers & Pages → `filigree` → Settings → Runtime variables and secrets** (*not* *Build → Variables and secrets*). You can safely dismiss Cloudflare's *"Update your Wrangler configuration"* banner — `"keep_vars": true` preserves your dashboard settings across upgrades.

| Variable name | Example value | Encrypt (Secret)? | Notes |
|---|---|---|---|
| `GOOGLE_CLIENT_ID` | `1234…apps.googleusercontent.com` | Optional | Required if offering Google sign-in |
| `GOOGLE_CLIENT_SECRET` | `GOCSPX-…` | **Yes** | Required with `GOOGLE_CLIENT_ID` |
| `GITHUB_CLIENT_ID` | `Ov23li…` | Optional | Required if offering GitHub sign-in |
| `GITHUB_CLIENT_SECRET` | `…` | **Yes** | Required with `GITHUB_CLIENT_ID` |
| `ALLOWED_EMAILS` | `you@gmail.com` | No (plain text) | Full email addresses, comma-separated (optional) |
| `ALLOWED_EMAIL_DOMAINS` | `mycompany.com` | No (plain text) | Domains without `@`, comma-separated (optional) |
| `DCR_PER_DAY` | `50` | No (plain text) | Max MCP client registrations/day, clamped at 200 (optional) |
| `PLAN` | `paid` | No (plain text) | Set only on Workers Paid plan (optional) |

Or set secrets via CLI:

```bash
pnpm --filter @filigree/worker exec wrangler secret put GOOGLE_CLIENT_ID
pnpm --filter @filigree/worker exec wrangler secret put GOOGLE_CLIENT_SECRET
pnpm --filter @filigree/worker exec wrangler secret put GITHUB_CLIENT_ID
pnpm --filter @filigree/worker exec wrangler secret put GITHUB_CLIENT_SECRET
```

No session signing secret is required: Filigree hashes session tokens with SHA-256 and stores only the digest in D1.

---

## 4. Restricting sign-up (optional)

By default, anyone with a Google or GitHub account can sign up and create their own empty workspace. To restrict access, set one or both of these variables in the Cloudflare dashboard (**Workers & Pages** → your Worker → **Settings** → **Runtime variables and secrets**, *not* Build variables) or with `wrangler secret put` — **not** in `wrangler.jsonc`, so they survive upgrades (`keep_vars`):

- `ALLOWED_EMAIL_DOMAINS` — comma-separated domains without `@` (e.g. `example.com, example.org`). Subdomains must be listed explicitly.
- `ALLOWED_EMAILS` — comma-separated full email addresses (e.g. `you@gmail.com`).

Rules:
- When both are unset or empty, sign-up is open.
- Existing users can sign back in if their email is on the allowlist **or** they are a member of at least one workspace (so invited external teammates keep signing in, while accounts with no workspace — e.g. created before the allowlist was enabled or removed from every workspace — are blocked).
- For GitHub, only the account's **primary** email counts, and it must be **verified**.
- A valid **invite link** lets its holder sign up even if their email is not on the allowlist. **An invite link with no use limit works as an open sign-up link until it expires** — set a max-uses limit whenever the allowlist matters.

---

## 5. Optional: R2 for attachments and uploaded avatars

Without R2, **everything in Filigree works** except file attachments and uploaded avatars (their UI controls are hidden automatically). Imports and exports never use R2.

Enabling R2 is optional and requires a **payment method (card)** on file with Cloudflare, even inside the free tier (10 GB-month stored, 1M Class A and 10M Class B operations/month, free egress). Because R2 has no hard blocking spend limit, Filigree enforces its own caps in a per-deployment `QuotaObject`:

- **10 MB** max file size (safe-type allowlist)
- **8 GB** stored across the deployment
- **500,000** Class A (uploads) and **5,000,000** Class B (downloads) operations per month (half the R2 free tier)
- **30** uploads per user per hour; **300** uploads per deployment per day

You may lower any cap via dashboard variables (`MAX_FILE_BYTES`, `STORAGE_CAP_BYTES`, `MONTHLY_UPLOADS`, `MONTHLY_DOWNLOADS`, `USER_UPLOADS_PER_HOUR`, `DEPLOYMENT_UPLOADS_PER_DAY`; `0` disables that path), but never raise them above the defaults.

### Steps to enable R2

1. Subscribe to **R2** in the Cloudflare dashboard.
2. **Add a billing budget alert** (e.g. `$1`). Budget alerts send email only and serve as a backstop for operations Filigree cannot count (such as manual uploads in the dashboard).
3. Create a private bucket:
   ```bash
   wrangler r2 bucket create filigree-files
   ```
4. Add the `r2_buckets` binding `FILES` pointing to that bucket in `apps/worker/wrangler.jsonc` and redeploy.
5. **Keep the bucket private:**
   - Do **not** enable the `r2.dev` public URL.
   - Do **not** connect a custom domain to the bucket. Every read must pass through the Worker's auth checks and counters.
   - **Never create R2 API tokens** for Filigree. Filigree uses only the Workers R2 binding; an API token would bypass Filigree's limits.
   - No CORS rule is needed (the browser talks only to the Worker).

---

## 6. Connected agents (MCP)

MCP agents connect over OAuth 2.1 + PKCE (`S256`) at `/mcp`. No extra configuration is required — the `OAUTH_KV` namespace is auto-provisioned.

- Dynamic client registration (`POST /register`) is capped at `DCR_PER_DAY` registrations per UTC day (default **50**, plus **5/hour per IP**). You may lower `DCR_PER_DAY` as a dashboard variable; the Worker clamps it at **200** so registrations cannot exhaust KV Free's 1,000 daily writes.
- Expected KV writes per always-on agent refreshing hourly: **~48 writes/day**, supporting **~20 always-on agents** per Free-plan deployment minus registrations.

---

## 7. Upgrading

### If you used the Deploy to Cloudflare button

**One-click in GitHub (recommended):** open your repository's **Actions** tab → **Sync Upstream** → **Run workflow**. That merges the latest `ginkokuryuu/filigree` `main` into your repository and triggers Cloudflare's automatic redeploy.

**Or from the command line:**

```bash
# One-time setup in your cloned repo:
git remote add upstream https://github.com/ginkokuryuu/filigree.git

# To upgrade:
git fetch upstream
git merge upstream/main --allow-unrelated-histories
git push origin main   # triggers Cloudflare's automatic redeploy
```

If the release adds new SQL files under `apps/worker/migrations/`, also apply D1 migrations:

```bash
pnpm --filter @filigree/worker exec wrangler d1 migrations apply filigree --remote
```

### If you deployed from the CLI

```bash
git pull
pnpm install
pnpm build
pnpm --filter @filigree/worker exec wrangler d1 migrations apply filigree --remote
pnpm --filter @filigree/worker deploy
```

Durable Object SQLite schemas migrate automatically on first wake. Dashboard variables (`ALLOWED_EMAIL_DOMAINS`, `PLAN`, etc.) are preserved by `keep_vars`.

> **Upgrading from before Task 2.4 (legacy Queue deployments):** run `wrangler queues consumer remove <queue> <script>` before deploying, or Cloudflare will reject the deploy with code `11001` (*"Queue handler is missing"*). After deploying, you can delete the unused Queue.

---

## 8. Running on the Workers Paid plan

If your account is on the Workers Paid plan, set `PLAN = "paid"` as a **dashboard variable** (not in `wrangler.jsonc`, so it survives upgrades via `keep_vars`):

- **What changes:** workspaces grow larger before new projects are placed in dedicated `ProjectObject`s (Paid: **25,000 issues or 250 MiB**, 10 GiB object cap; Free: **5,000 issues or 50 MiB**, 1 GiB object cap).
- Nothing else needs to be configured. Note that Filigree is developed and CI-tested on the Free plan; Paid-plan deployments are not tested by this project.
