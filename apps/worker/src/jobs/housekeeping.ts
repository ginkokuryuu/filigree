// Task 4.2: daily housekeeping on one Cron Trigger (`17 3 * * *`).
// - Prunes expired D1 sign-in sessions and used/revoked expired invites in bounded batches.
// - Prunes expired-period `oauth_calls` rows in `QuotaObject` (always, R2 or not).
// - Starts the `QuotaObject` R2 reconcile + orphan sweep when `env.FILES` is bound.
// - Lists every workspace in D1 and calls `housekeep({ now })` on every host via `cross-project.ts` (`forEachHost`).
import type { Env } from "../env";
import { quotaStub } from "../quota/stub";
import { housekeepWorkspace } from "../workspace/cross-project";

const D1_DELETE_BATCH = 500;
const D1_MAX_BATCHES = 10;
const WORKSPACE_PAGE = 100;

export type CronHousekeepSummary = {
  sessionsDeleted: number;
  invitesDeleted: number;
  oauthCallsPruned: number;
  sweepStarted: boolean;
  workspacesVisited: number;
};

async function deleteInBatches(db: D1Database, sql: string, now: number): Promise<number> {
  let total = 0;
  for (let i = 0; i < D1_MAX_BATCHES; i++) {
    const res = await db.prepare(sql).bind(now, D1_DELETE_BATCH).run();
    const changes = res.meta?.changes ?? 0;
    total += changes;
    if (changes < D1_DELETE_BATCH) break;
  }
  return total;
}

export async function runHousekeeping(env: Env, now = Date.now()): Promise<CronHousekeepSummary> {
  const sessionsDeleted = await deleteInBatches(
    env.DB,
    "DELETE FROM session WHERE id IN (SELECT id FROM session WHERE expires_at < ? LIMIT ?)",
    now,
  );
  const invitesDeleted = await deleteInBatches(
    env.DB,
    "DELETE FROM invites WHERE id IN (SELECT id FROM invites WHERE expires_at < ? AND (used_count > 0 OR revoked_at IS NOT NULL) LIMIT ?)",
    now,
  );

  let oauthCallsPruned = 0;
  let sweepStarted = false;
  const quota = quotaStub(env);
  try {
    oauthCallsPruned = await quota.pruneOAuthCalls(now);
  } catch (e) {
    console.error("filigree: pruning oauth_calls failed", e);
  }
  if (env.FILES !== undefined) {
    try {
      await quota.startSweep();
      sweepStarted = true;
    } catch (e) {
      console.error("filigree: starting R2 reconcile sweep failed", e);
    }
  }

  let workspacesVisited = 0;
  let afterId = "";
  for (;;) {
    const { results } = await env.DB.prepare("SELECT id FROM workspaces WHERE id > ? ORDER BY id LIMIT ?")
      .bind(afterId, WORKSPACE_PAGE)
      .all<{ id: string }>();
    if (results.length === 0) break;
    for (const { id } of results) {
      try {
        await housekeepWorkspace(env, id, now);
      } catch (e) {
        console.error("filigree: workspace housekeeping failed", id, e);
      }
      workspacesVisited++;
      afterId = id;
    }
    if (results.length < WORKSPACE_PAGE) break;
  }

  return { sessionsDeleted, invitesDeleted, oauthCallsPruned, sweepStarted, workspacesVisited };
}
