// Constants the plain-node scripts read (scripts/load-staging.ts runs on Node's type stripping, which resolves no
// extensionless import): this module imports nothing. They are defined only here; budgets.ts re-exports them.

/**
 * The most issues one bulk-bar transaction changes (Task 2.5). Measured in the workers pool as the whole
 * commit event (parse, apply, broadcast to three sockets, the notification write and push;
 * `apps/worker/test/bulk-cpu.timing.ts`, on a desktop machine): a 50-issue assign took 7–10 ms (median 8),
 * over the 7 ms design line; 40 issues 5–8 ms, 30 issues 4–7 ms, 25 issues 4–6 ms (up to 9 under load),
 * 20 issues 3–4 ms. Cloudflare's CPUs may be slower than the machine measured, so the cap keeps the margin:
 * a selection of up to `BULK_SELECTION_MAX` is sent in transactions of at most 20 issues each, per project
 * (three for 50); each is atomic, together they are not. The staging CPU gate runs one at this size
 * (scripts/load-staging.ts).
 */
export const BULK_TX_MAX_ISSUES = 20;
