# 0006: Attachments and avatars through the R2 binding, with Filigree's own guards

Status: **decided 2026-12-13** (user ruling; the daily upload cap of 300 by controller ruling the same day). Built in Task 2.3, measured locally on Miniflare's R2, then checked on staging with `filigree-staging-files` by the controller (2026-12-13 and 2026-12-14; "Staging" below).

## Question

How do attachments and uploaded avatars use R2 on a deployment that must never run up a bill it did not choose?

- Enabling R2 needs a payment method on file, even inside its free tier.
- Cloudflare's blocking spend limits cover Workers and Durable Objects, not R2, and budget alerts only send email.
- So the hard stop has to live in Filigree's own code, and a Free plan deployment must work without R2 at all (Global Constraints).

## Options

1. **Presigned URLs** (the first design, stopped and never landed). The Worker signs S3 URLs with an R2 API token; the browser uploads and downloads straight to R2. The Worker never sees the bytes, so it can check a declared size and type but cannot count operations, cannot sniff the content, and cannot stop a leaked URL being used until it expires. It also needs an R2 API token stored as a secret, and `aws4fetch`.
2. **The Workers binding only** (chosen). Every upload and download goes through the Worker and `env.FILES`, past the guards below. No R2 API token, no presigned URL, no S3 client, a private bucket with no `r2.dev` URL and no custom domain.

## What was built

- **Binding only.** `env.FILES?: R2Bucket` is the only way to R2. The default `wrangler.jsonc` declares no `r2_buckets`; `env.staging` binds `filigree-staging-files` and `env.local` (never deployed: `pnpm dev`, Playwright) a local bucket. Without `FILES`, `GET /api/me` reports `features.attachments: false`, the upload, download and avatar routes answer 501 `attachments_disabled`, apply refuses `attachment.add` as `invalid`, the UI hides the controls and an `/api/avatars/` URL is ignored.
- **Upload** (`POST /api/w/:id/issues/:issueId/attachments`, the raw file as the body). In order: the session and D1 membership; the issue's visibility and the caller's role (404 for an issue they cannot see, 403 for a viewer); `X-Filename` (1-255 characters, no control characters or path separators, else 400) and `Content-Length` (missing 411, over the cap 413) before any body read; the first bytes sniffed against the allowlist (415); a reservation in the quota object (429 with the limit's name, 507 for stored bytes). Then the sniffed head and the rest of the body are piped into a `FixedLengthStream(Content-Length)` and put under `<workspaceId>/att/<uuid>`: a body longer or shorter than declared errors the stream and aborts the put (400). Then `attachment.add` goes through the object's `submit` as the caller; the client can never send it on the socket.
- **Failures.** A failed put deletes the key (R2 may have stored it before the Worker saw the error) and releases the reservation. A refused add deletes the object and releases. A lost answer from `submit` looks the attachment up first and cleans up only if it was not recorded. A failed or lost `reserve` releases nothing (fail closed; the daily reconcile corrects the bytes).
- **Download** (`GET /api/w/:id/files/:attachmentId`). The session, D1 membership, the attachment's visibility (removed or invisible: 404), one Class B operation counted (503 `monthly_downloads` at the cap), then the bytes with `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox; default-src 'none'`, `Content-Disposition` inline for images and as an attachment otherwise (`filename*=UTF-8''…`), and `Cache-Control: private, max-age=31536000, immutable`. A single `Range` is honoured (206), each ranged read counted as one operation.
- **Avatars.** `PUT /api/me/avatar` takes the same path, images only, at a key per version, `avatars/<userId>/<version>` (2026-12-14, final review: before, one overwritten key, so a failed replacement deleted the current avatar); D1 `user.avatar_version` (the upload time, the URL's `v`) and `user.avatar_size`; the quota object owns each user's current avatar size and locks a user's avatar while one upload of it is in flight (another gets 409 `avatar_upload_in_progress`; a lock whose outcome never arrives lapses after 15 minutes; only the upload that took the lock, by its token, can clear it), so a replacement frees exactly the size of the object it replaces, never twice (review fix round 1). The previous version's key is deleted only after D1 records the new version; a failed upload deletes only its own key, and the quota object gives back the size its reservation freed (`avatar_prev_bytes`), so the current avatar stays, and stays counted. An avatar stored before versions had keys is read from `avatars/<userId>` and that key is deleted at the next replacement. `GET /api/avatars/:userId?v=` serves the current avatar to signed-in users who share a workspace with that user (one D1 read; anyone else gets 404), each read counted; any `v` serves the current bytes, so a workspace's copy of an older URL still shows a picture. The provider's picture is never overwritten: `GET /api/me` reports the avatar as `image` while R2 is on and the provider's as `providerImage`, which the client falls back to when the avatar cannot be read. `members.image` stays a copy made at join time: a workspace joined after a first upload shows the current avatar through it, one joined before keeps the provider's picture; the Profile page says so.
- **Remove.** `attachment.remove` is soft: the row gets `removed_at`, the logged update hides it on every client and the snapshot leaves it out. After the commit, on the socket and `submit` paths alike, the committing object deletes the R2 object and then subtracts its bytes in the quota object, both best effort; the bytes are subtracted only after a successful delete, so a failure over-counts. A failed delete is left to Task 4.2's cleanup.
- **The quota object.** One `QuotaObject` per deployment, named `quota`, holding exact counters: `usage` (stored bytes, this UTC month's Class A operations (uploads and the sweep's lists) and Class B operations, today's uploads) and `user_uploads` (per user, this hour, reset in place; plus the user's avatar size and upload lock). Upload reservations are written at once, so the upload caps are exact; a release returns the bytes only, never the count. Download counts are kept in memory and flushed by the object's one alarm, which also runs the daily reconcile: it pages through `FILES.list`, one page per alarm, sets stored bytes to what R2 holds plus the bytes reserved while the sweep ran, adds its list calls (Class A operations) to `class_a_month`, and corrects each listed avatar's recorded size (a row only per correction). The alarm is set only while something is pending: the flush (5 minutes after the first unflushed count) while there are unflushed counts, the sweep at once while one runs or once its daily time (03:30 UTC) has come. A due sweep, or a running one whose alarm was dropped, is noticed by the next `reserve`, `removed` or alarm, or started by `startSweep()` (Task 4.2's daily cron), so an idle deployment keeps no standing alarm. The object keeps the alarm it set in memory, so a count never sets it again while it is already early enough.

## Numbers

### The limits (`apps/worker/src/config/attachments.ts`)

| Limit | Value | Why |
|---|---|---|
| `MAX_FILE_BYTES` | 10 MiB (10,485,760 bytes; UI copy says 10 MB, controller ruling) | One file; keeps a streamed upload short. |
| `STORAGE_CAP_BYTES` | 8 GB (8 GiB) | Free tier: 10 GB-month, the average of each day's peak. 8 GiB is under 10 GB in either unit, with room for the reconcile's lag. |
| `MONTHLY_UPLOADS` | 500,000 | Half of the free 1M Class A operations a month. |
| `MONTHLY_DOWNLOADS` | 5,000,000 | Half of the free 10M Class B operations a month. |
| `USER_UPLOADS_PER_HOUR` | 30 | One member cannot use a day's uploads in an hour. |
| `DEPLOYMENT_UPLOADS_PER_DAY` | 300 | Controller ruling 2026-12-13: keeps a day at the cap at 18 % of decision 0003's row reserve. |

Calendar months (UTC) need not line up with R2's billing period. Halving the monthly caps keeps any billing period at or under the free tier, since a billing period overlaps at most two calendar months, and two halves add up to at most one free tier. With 300 uploads a day, `MONTHLY_UPLOADS` cannot be reached (at most 9,300 a month): the daily cap is the upload guard that binds. The Workers limit of 100,000 requests a day (about 3.1M a month) is reached before `MONTHLY_DOWNLOADS` on the Free plan; the cap is still enforced.

A deployer may lower any limit with a var of the same name, never raise it: each value is `min(constant, var)`; a var is valid when it is a whole number ≥ 0; 0 switches that path off; a missing or invalid var means the constant.

### Rows written (measured 2026-12-13, `rowsWritten`)

| Event | Host | Quota object |
|---|---|---|
| Upload (`attachment.add` + reserve) | 4 | 2 |
| Removal (`attachment.remove` + `removed`) | 3 | 1 |
| Removing an already removed attachment | 1 | 0 |
| Avatar upload (reserve + `avatarStored`) | 0 | 3 |
| Failed upload (release) | 0 | 1 (2 for an avatar: its size and lock) |
| Download flush (at most every 5 minutes) | 0 | 1 (at most 288 a day) |
| Daily reconcile | 0 | 1 per `FILES.list` page, plus 1 (its lists counted in the same `usage` write) |
| `setAlarm`, if billed (see below) | 0 | 1 per flush cycle, 1 per sweep start and page, 1 per flush alarm set again after a sweep alarm |

One upload writes 6 rows. A day at the cap: 300 × 6 = **1,800 rows, 18 % of decision 0003's 10,000-row reserve**, plus at most 288 flush rows: **2,088, about 21 %**. A typical day (tens of uploads) costs a few hundred.

**`setAlarm` may be billed as a row written** on SQLite-backed Durable Objects; `rowsWritten` cannot show it, so staging's billed rows decide it. If it is, a flush cycle costs 2 (the one `setAlarm` its first count makes, and the flush; the alarm is never set again while it is early enough), at most **576 a day**, and a sweep of *n* pages about 3*n* + 2 (its start, each page's row and `setAlarm`, the reconcile, a flush alarm set again after each sweep alarm). Worst case at the daily cap: 1,800 + 576 + 3*n* + 2, about **2,380 + 3*n* rows, about 24 %** of the reserve (*n* is 1 below 1,000 stored objects).

### Requests (each RPC on a stub is one billed object request, decision 0004)

| Operation | Worker | Object | D1 reads |
|---|---|---|---|
| Upload | 1 | 3: the lookup (`uploadTarget`), `reserve`, `submit`; +1 `release` on a failure | 2 (session, membership) |
| Download | 1 | 2: the lookup (`downloadTarget`), `countRead` | 2 (session, membership) |
| Avatar upload | 1 | 2 (`reserve`, `avatarStored`; `release` instead of `avatarStored` on a failure) | 1 read (session), 1 write |
| Avatar read | 1 | 1 (`countRead`) | 2 (session, the shared-workspace check) |
| Remove | (the socket frame) | +1 (`removed`, from the committing object) | 0 |

Downloads spend the same 100,000 object requests a day that sync uses.

### Staging (controller, real R2)

Run against the persistent `loadtest` workspace as its owner, through a dev session.

**Guards** (2026-12-13):

| Check | Result |
|---|---|
| 100 KB PNG upload, then download | 201, then 200; the bytes are identical |
| Download headers | `X-Content-Type-Options: nosniff`; `Content-Security-Policy: sandbox; default-src 'none'`; `Content-Disposition: inline` for the image; `Cache-Control: private, max-age=31536000, immutable` |
| Download while signed out | 401 |
| 11 MiB upload | 413 |
| SVG upload | 415 |
| HTML sent as `image/png` | 415 (the type is sniffed, not taken from the header) |
| 1 KB chunked upload (no `Content-Length` from the client) | accepted, with its exact size: the edge supplies the length |
| 11 MiB chunked upload | 413 |

**CPU of a 10 MiB file** (2026-12-14, 01:16–01:17 UTC). The source is the SQL API's `events.workersInvocations`: `cpuTimeUs` in µs, and `startupCpuTimeUs`, which is above 0 only on an isolate's first invocation (a cold one; its startup CPU is reported there, not in `cpuTimeUs`). The Tail Worker named here before was retired (Workers Paid only).

| Transfer | Warm | Cold |
|---|---|---|
| 10 MiB upload | 5.31 ms and 5.61 ms | 10.28 ms and 10.56 ms |
| 10 MiB download | 3.63 ms | 7.42–9.93 ms |

Cold invocations also spent 33–46 ms of startup CPU, which is counted apart. Every warm transfer is under the 10 ms limit, which was the blocking rule, and every cold one is under the 50 ms cold cap. The upload pipes the body natively (one JavaScript write for the sniffed head, then `pipeTo`), as expected. `MAX_FILE_BYTES` stays 10 MiB.

The probe files are still on the `loadtest` workspace: 2 of about 101 KB and 4 of 10 MiB, on one issue. Removing them in the UI, or Task 4.2's reconcile, frees the space.

**Still open:**

- **A real cap hit on staging was not run.** Each cap's 429, 503 and 507 path is unit-tested on the Miniflare R2 binding with the limits lowered through vars, and that is accepted for Gate 2 (ruling 2026-12-14).
- **A short-body upload** (the 400 `length_mismatch` path on production workerd) cannot be sent with `fetch`; it is unit-tested.
- **The user's R2 budget alert** is not confirmed yet. It is the backstop for what the code cannot count, so the user confirms it at the start of Gate 2.

## Decision

Option 2. R2 stays optional and is reached only through the Workers binding; every byte passes the Worker's guards and is counted by the quota object.

### Threat model: what each guard stops

- **A member filling the bucket or the month's operations.** The per-user hourly cap (30), the deployment's daily cap (300), the monthly caps and the 8 GB storage cap, counted exactly in one object. A failed upload still counts against the rate limits, so failing cannot dodge them.
- **A hostile file served from our origin** (stored XSS through an SVG or HTML file, a polyglot). The type is sniffed from the first bytes against an allowlist of PNG, JPEG, GIF, WebP, MP4, WebM and PDF; SVG, HTML and anything else are refused whatever they claim. Every file is served with its stored type, `nosniff`, a sandbox CSP that runs nothing, and `Content-Disposition: attachment` for anything but an image.
- **A file name that lies to the person who downloads it** (added 2026-12-14, final review). A real PDF named `invoice.bat`, or `invoice\u202efdp.bat` (a right-to-left override that displays as `invoicetab.pdf`), would be saved under that name, and Windows runs a `.bat` whatever its first line holds. The name is stored and served through `storedFileName`: bidirectional formatting and control characters are stripped, trailing dots and spaces go, and a name that does not end in an extension of its sniffed type gets the right one appended (`invoice.bat.pdf`).
- **A leaked URL.** There are no presigned URLs: every read needs a session and the attachment's visibility (an avatar, a shared workspace). A URL copied out of the app is useless to anyone else.
- **Open sign-up.** With no allowlist, anyone with a Google or GitHub account can create a workspace and use the deployment-wide caps (300 uploads a day, 8 GB). The deployer's levers are the sign-up allowlist and lowering the caps through vars.
- **Download floods.** There is no per-user download limit: one member looping downloads is bounded only by `MONTHLY_DOWNLOADS` and the account's daily request limits, the same as any other route.

### The exception to split rule 3 (decision 0004)

`apps/worker/src/quota/stub.ts` is the one module outside `workspace/cross-project.ts` that gets a Durable Object stub (`quotaStub(env)`). The quota object is per deployment, not per workspace or project, so a project split never moves it. `eslint.config.js` exempts that file alone; `scripts/eslint-do-stubs.test.ts` checks the exemption and that every other worker module, the quota object's own included, is still flagged.

### What remains

- Bugs in the counters.
- Download counts dropped when the idle object is evicted. An idle object is evicted from memory within seconds to a couple of minutes, and a pending alarm does not keep it there, so in a quiet deployment most unflushed counts are dropped. A reader who keeps the object awake is counted and flushed; reads spaced more than about 10 s apart can go uncounted, at most about 8,600 a day (about 270,000 a month, about 5 % of `MONTHLY_DOWNLOADS`). The worst case stays under the free 10M Class B operations, and on the Free plan the Workers limit of 100,000 requests a day keeps downloads under the cap anyway. Accepted.
- Stored bytes can drift until the daily reconcile. These over-count (fail closed): a lost `reserve` answer, a failed delete, an upload counted both as listed and as reserved while the sweep ran. These under-count, each by at most the bytes of the uploads in flight at that moment (one file, at most 10 MiB, per upload in flight), and the next reconcile corrects them:
  - during a sweep, the release of a reservation made before the sweep began lowers the reserved-since count it adds;
  - an upload reserved before a sweep began whose object lands behind the list's cursor is neither listed nor counted as reserved since;
  - a `submit` whose answer is lost and that commits after the route's lookup found nothing is cleaned up (object deleted, bytes released) though its row stands; its later `attachment.remove` subtracts its size again;
  - an avatar upload whose Worker died after the reservation and before `avatarStored` or `release`: the reservation freed the old size and recorded the new one, so if its put never landed (the old object still in R2) the count is off by the new size minus the old, in either direction, at most one file per user. The lock lapses after 15 minutes; the daily reconcile resets stored bytes and also corrects each listed avatar's recorded size from R2 (so the skew does not return at the user's next replacement). A recorded size whose object is missing altogether is not zeroed by the reconcile: the next replacement then frees bytes R2 does not hold (an under-count of at most one file, corrected by the reconcile after it).
  - an avatar upload whose lock lapsed (a client slower than 15 minutes, or a Worker cancelled on disconnect) while a newer upload took it: its `avatarStored` or `release` presents its own lock token and changes nothing of the newer upload's, and its failure path deletes only its own version's key, never the newer upload's object (2026-12-14). The newer upload's reservation freed the lapsed one's recorded size rather than the current avatar's, so the count can be off by the difference, at most one file, until the reconcile. A replaced version whose delete fails stays in R2 as a stray object: the reconcile counts its bytes and corrects the user's avatar size to the newest version listed.
- Uploads made by hand in the Cloudflare dashboard are not counted until the next reconcile.
- The budget alert (e.g. $1) on the account is the backstop.

## Consequences for this plan

- **Task 2.3** builds the above. **Task 2.6** adds the attach control on the issue page (`uploadAttachment` in `apps/web/src/lib/upload.ts`) and its e2e.
- **Task 4.2** deletes the R2 objects of removed attachments whose after-commit delete failed, and calls the quota object's `startSweep()` from its daily cron, so the reconcile runs every day even when nothing else wakes the object (the sweep itself runs in the quota object's alarm).
- **Task 3.x (MCP):** `WorkspaceObject.submit` accepts `HTTP_ONLY_OPS` (`attachment.add`, `member.remove`) for the routes that build them; an MCP tool must parse a client-built transaction with `clientTransaction` before `submit`, or a caller could record an attachment whose bytes were never reserved.
- **Task 4.3** routes the attachment lookups (`uploadTarget`, `downloadTarget` in `cross-project.ts`) and the after-commit delete to a split project's host; the R2 key prefix stays per workspace, so a split copies no object.
- **Task 4.7** (setup guide): enabling R2 is an opt-in step (a private bucket bound as `FILES`, no `r2.dev` URL, no custom domain, no R2 API token), with a budget alert.
- **Task 4.10**'s simulated day includes uploads and downloads.
- **Staging:** R2 is on with `filigree-staging-files`; `scripts/load-staging.ts` uploads and downloads one file in its warm-up, then uploads 3 files of 100 KB, downloads them 20 times and removes all 4 on every push (about 41 rows; 4 uploads a push leave room for 7 pushes an hour and 75 a day), and skips the attachment load with a warning on a 429 `user_uploads_per_hour` or `deployment_uploads_per_day`.
