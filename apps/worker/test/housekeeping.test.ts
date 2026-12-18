// Task 4.2: daily housekeeping on one Cron Trigger — D1 session/invite pruning, QuotaObject oauth_calls
// pruning & R2 orphan sweep/reconcile, and per-object sync_log/applied_tx/trash/notification/tombstone pruning.
import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { NOTIFICATION_RETENTION_DAYS, PROTOCOL_VERSION, type ServerMessage } from "@filigree/sync";
import { beforeEach, describe, expect, it } from "vitest";
import { attachmentKey } from "../src/config/attachments";
import { runHousekeeping } from "../src/jobs/housekeeping";
import { readSweep, readUsage, sweepPage, takeOAuthCall } from "../src/quota/object";
import { quotaStub } from "../src/quota/stub";
import { workspaceStub } from "../src/workspace/cross-project";
import { HOUSEKEEP_SYNC_BATCH, LOG_RETENTION_MS, SPLIT_FLOOR_KEY } from "../src/workspace/housekeep";
import { createWorkspace, ensureUser, openSocket, resetQuota, signIn } from "./helpers";

const DAY = 86_400_000;

describe("Task 4.2 housekeeping", () => {
  beforeEach(async () => {
    await resetQuota();
  });

  it("expired sessions and used expired invites are deleted; live ones remain", async () => {
    const owner = `hk-owner-${crypto.randomUUID().slice(0, 8)}`;
    await ensureUser(owner);
    const { workspaceId } = await createWorkspace(owner);
    const now = Date.now();

    const expiredSessionId = crypto.randomUUID();
    const liveSessionId = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO session (id, token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?)")
        .bind(expiredSessionId, `hash-exp-${expiredSessionId}`, owner, now - 1000, now - DAY),
      env.DB.prepare("INSERT INTO session (id, token_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?, ?)")
        .bind(liveSessionId, `hash-live-${liveSessionId}`, owner, now + DAY, now),
    ]);

    const usedExpiredInvite = crypto.randomUUID();
    const unusedExpiredInvite = crypto.randomUUID();
    const liveInvite = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO invites (id, workspace_id, token_hash, role, created_by, created_at, expires_at, used_count) VALUES (?, ?, ?, 'member', ?, ?, ?, 1)",
      ).bind(usedExpiredInvite, workspaceId, `inv-1-${usedExpiredInvite}`, owner, now - 2 * DAY, now - DAY),
      env.DB.prepare(
        "INSERT INTO invites (id, workspace_id, token_hash, role, created_by, created_at, expires_at, used_count) VALUES (?, ?, ?, 'member', ?, ?, ?, 0)",
      ).bind(unusedExpiredInvite, workspaceId, `inv-2-${unusedExpiredInvite}`, owner, now - 2 * DAY, now - DAY),
      env.DB.prepare(
        "INSERT INTO invites (id, workspace_id, token_hash, role, created_by, created_at, expires_at, used_count) VALUES (?, ?, ?, 'member', ?, ?, ?, 1)",
      ).bind(liveInvite, workspaceId, `inv-3-${liveInvite}`, owner, now - DAY, now + DAY),
    ]);

    const summary = await runHousekeeping(env, now);
    expect(summary.sessionsDeleted).toBeGreaterThanOrEqual(1);
    expect(summary.invitesDeleted).toBeGreaterThanOrEqual(1);

    const sessions = await env.DB.prepare("SELECT id FROM session WHERE id IN (?, ?)")
      .bind(expiredSessionId, liveSessionId)
      .all<{ id: string }>();
    expect(sessions.results.map((r) => r.id)).toEqual([liveSessionId]);

    const invites = await env.DB.prepare("SELECT id FROM invites WHERE id IN (?, ?, ?)")
      .bind(usedExpiredInvite, unusedExpiredInvite, liveInvite)
      .all<{ id: string }>();
    expect(invites.results.map((r) => r.id).sort()).toEqual([liveInvite, unusedExpiredInvite].sort());
  });

  it("prune moves pruned_floor, sends resnapshot to clients below floor, keeps newest sync_log row so sync_id increases, and respects split_floor", async () => {
    const owner = `hk-log-${crypto.randomUUID().slice(0, 8)}`;
    const { cookie } = await signIn(owner);
    const { workspaceId, projectId } = await createWorkspace(owner);
    const now = Date.now();
    const oldTime = now - LOG_RETENTION_MS - DAY;

    await runInDurableObject(workspaceStub(env, workspaceId), (_i, state) => {
      const sql = state.storage.sql;
      sql.exec("UPDATE sync_log SET created_at = ?", oldTime);
      for (let i = 0; i < 5; i++) {
        sql.exec(
          "INSERT INTO sync_log (tx_id, actor, entity, entity_id, project_id, action, data, created_at) VALUES (?, ?, 'issue', ?, ?, 'update', '{}', ?)",
          `old-tx-${i}`,
          JSON.stringify({ userId: owner, via: null }),
          `iss-${i}`,
          projectId,
          oldTime,
        );
      }
      // Skewed-clock applied_tx: high tx_id string with old created_at must still be pruned, low tx_id with recent created_at kept.
      sql.exec(
        "INSERT INTO applied_tx (tx_id, project_id, sync_id, result, created_at) VALUES ('zzzz-old', ?, 1, '{}', ?), ('0000-new', ?, 2, '{}', ?)",
        projectId,
        oldTime,
        projectId,
        now - 1000,
      );
    });

    const beforeMax = await runInDurableObject(workspaceStub(env, workspaceId), (_i, state) =>
      state.storage.sql.exec<{ m: number }>("SELECT MAX(sync_id) AS m FROM sync_log").one().m,
    );

    await workspaceStub(env, workspaceId).housekeep({ now });

    const after = await runInDurableObject(workspaceStub(env, workspaceId), (_i, state) => {
      const sql = state.storage.sql;
      return {
        remainingSyncIds: sql.exec<{ sync_id: number }>("SELECT sync_id FROM sync_log ORDER BY sync_id").toArray().map((r) => r.sync_id),
        floor: Number(sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'pruned_floor'").one().value),
        appliedIds: sql.exec<{ tx_id: string }>("SELECT tx_id FROM applied_tx ORDER BY tx_id").toArray().map((r) => r.tx_id),
      };
    });
    // Never empties sync_log: keeps the newest row!
    expect(after.remainingSyncIds).toEqual([beforeMax]);
    expect(after.floor).toBe(beforeMax);
    expect(after.appliedIds).toEqual(["0000-new"]);

    // Client below floor gets resnapshot.
    const sock = await openSocket(workspaceId, cookie);
    sock.send({ t: "hello", object: workspaceId, lastSyncId: beforeMax - 1, v: PROTOCOL_VERSION });
    const msg = await sock.next((m: ServerMessage) => m.t === "resnapshot");
    expect(msg.t).toBe("resnapshot");
    sock.close();

    // New write keeps sync_id strictly increasing (> beforeMax).
    const createRes = await workspaceStub(env, workspaceId).submit(
      { userId: owner, via: null },
      { id: crypto.randomUUID(), projectId, ops: [{ kind: "issue.create", issueId: crypto.randomUUID(), projectId, title: "After prune" }] },
    );
    expect(createRes.ok).toBe(true);
    if (createRes.ok) expect(createRes.syncId).toBeGreaterThan(beforeMax);

    // Split floor prevents pruning past it.
    await runInDurableObject(workspaceStub(env, workspaceId), (_i, state) => {
      const sql = state.storage.sql;
      sql.exec("UPDATE sync_log SET created_at = ?", oldTime);
      sql.exec("INSERT INTO meta (key, value) VALUES (?, ?)", SPLIT_FLOOR_KEY, String(beforeMax));
    });
    await workspaceStub(env, workspaceId).housekeep({ now });
    const withSplit = await runInDurableObject(workspaceStub(env, workspaceId), (_i, state) =>
      state.storage.sql.exec<{ sync_id: number }>("SELECT sync_id FROM sync_log ORDER BY sync_id").toArray().map((r) => r.sync_id),
    );
    expect(withSplit[0]).toBe(beforeMax);
  });

  it("pruning more than one batch spans several alarm invocations", async () => {
    const owner = `hk-batch-${crypto.randomUUID().slice(0, 8)}`;
    await ensureUser(owner);
    const { workspaceId, projectId } = await createWorkspace(owner);
    const now = Date.now();
    const oldTime = now - LOG_RETENTION_MS - DAY;
    const total = HOUSEKEEP_SYNC_BATCH + 120;

    await runInDurableObject(workspaceStub(env, workspaceId), (_i, state) => {
      const sql = state.storage.sql;
      for (let i = 0; i < total; i++) {
        sql.exec(
          "INSERT INTO sync_log (tx_id, actor, entity, entity_id, project_id, action, data, created_at) VALUES (?, ?, 'issue', ?, ?, 'update', '{}', ?)",
          `b-${i}`,
          JSON.stringify({ userId: owner, via: null }),
          `iss-${i}`,
          projectId,
          oldTime,
        );
      }
    });

    const first = await workspaceStub(env, workspaceId).housekeep({ now });
    expect(first.more).toBe(true);
    expect(first.syncLogDeleted).toBe(HOUSEKEEP_SYNC_BATCH);

    // Drain remaining batches via the object's alarm multiplexer.
    for (let i = 0; i < 10; i++) {
      const ran = await runDurableObjectAlarm(workspaceStub(env, workspaceId));
      if (!ran) break;
    }

    const left = await runInDurableObject(workspaceStub(env, workspaceId), (_i, state) =>
      state.storage.sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM sync_log WHERE created_at < ?", now - LOG_RETENTION_MS).one().n,
    );
    // At most 1 old row can remain (if it is the newest row in sync_log).
    expect(left).toBeLessThanOrEqual(1);
  });

  it("purges trash older than 30 days, broadcasts delete changes, deletes R2 attachment objects, and prunes old notifications & tombstones", async () => {
    const owner = `hk-trash-${crypto.randomUUID().slice(0, 8)}`;
    const { cookie } = await signIn(owner);
    const { workspaceId, projectId } = await createWorkspace(owner);
    const now = Date.now();
    const oldDeleted = now - 35 * DAY;
    const oldNotify = now - (NOTIFICATION_RETENTION_DAYS + 5) * DAY;

    const issueId = crypto.randomUUID();
    const attId = crypto.randomUUID();
    const attKey = attachmentKey(workspaceId, attId);

    const createRes = await workspaceStub(env, workspaceId).submit(
      { userId: owner, via: null },
      { id: crypto.randomUUID(), projectId, ops: [{ kind: "issue.create", issueId, projectId, title: "Purge me" }] },
    );
    expect(createRes.ok).toBe(true);

    // Put a real R2 object if FILES is bound in this test env.
    if (env.FILES) await env.FILES.put(attKey, new Uint8Array([1, 2, 3, 4]));

    await runInDurableObject(workspaceStub(env, workspaceId), (_i, state) => {
      const sql = state.storage.sql;
      sql.exec("UPDATE issues SET deleted_at = ?, deleted_by = ? WHERE id = ?", oldDeleted, owner, issueId);
      sql.exec(
        "INSERT INTO attachments (id, issue_id, project_id, name, content_type, size, uploader_id, created_at, removed_at) VALUES (?, ?, ?, 'a.png', 'image/png', 4, ?, ?, NULL)",
        attId,
        issueId,
        projectId,
        owner,
        oldDeleted,
      );
      sql.exec(
        "INSERT INTO notifications (id, user_id, project_id, issue_id, kind, actor, created_at, read_at) VALUES ('n-old-unread', ?, ?, ?, 'assigned', '{}', ?, NULL), ('n-old-read', ?, ?, ?, 'assigned', '{}', ?, ?), ('n-recent', ?, ?, ?, 'assigned', '{}', ?, NULL)",
        owner,
        projectId,
        issueId,
        oldNotify,
        owner,
        projectId,
        issueId,
        oldNotify,
        oldNotify,
        owner,
        projectId,
        issueId,
        now - DAY,
      );
      sql.exec("INSERT INTO removed_members (user_id, removed_at) VALUES ('old-rm', ?), ('new-rm', ?)", now - 2 * DAY, now - 1000);
    });

    const sock = await openSocket(workspaceId, cookie);
    sock.send({ t: "hello", object: workspaceId, lastSyncId: 0, v: PROTOCOL_VERSION });
    await sock.next((m: ServerMessage) => m.t === "caught-up");

    const res = await workspaceStub(env, workspaceId).housekeep({ now });
    expect(res.trashPurged).toBe(1);
    expect(res.notificationsDeleted).toBe(2);
    expect(res.tombstonesDeleted).toBe(1);

    // Connected client receives delete changes for the purged issue and attachment.
    const msg = await sock.next((m: ServerMessage) => m.t === "changes");
    expect(msg.t).toBe("changes");
    if (msg.t === "changes") {
      expect(msg.changes.some((c) => c.entity === "issue" && c.entityId === issueId && c.action === "delete")).toBe(true);
      expect(msg.changes.some((c) => c.entity === "attachment" && c.entityId === attId && c.action === "delete")).toBe(true);
    }
    sock.close();

    const remaining = await runInDurableObject(workspaceStub(env, workspaceId), (_i, state) => ({
      issues: state.storage.sql.exec<{ id: string }>("SELECT id FROM issues WHERE id = ?", issueId).toArray(),
      notifs: state.storage.sql.exec<{ id: string }>("SELECT id FROM notifications ORDER BY id").toArray().map((r) => r.id),
      tombstones: state.storage.sql.exec<{ user_id: string }>("SELECT user_id FROM removed_members ORDER BY user_id").toArray().map((r) => r.user_id),
    }));
    expect(remaining.issues).toEqual([]);
    expect(remaining.notifs).toEqual(["n-recent"]);
    expect(remaining.tombstones).toEqual(["new-rm"]);

    if (env.FILES) {
      // waitUntil runs asynchronously; confirm object was deleted.
      expect(await env.FILES.head(attKey)).toBeNull();
    }
  });

  it("prunes oauth_calls, skips R2 sweep without FILES, and with FILES deletes orphans older than a day while reconciling stored_bytes", async () => {
    const owner = `hk-r2-${crypto.randomUUID().slice(0, 8)}`;
    await ensureUser(owner);
    const { workspaceId, projectId } = await createWorkspace(owner);
    const now = Date.now();

    // Seed old and current oauth_calls rows.
    await runInDurableObject(quotaStub(env), (_i, state) => {
      takeOAuthCall(state.storage.sql, "refresh", "old-grant", now - 3 * 3_600_000);
      takeOAuthCall(state.storage.sql, "refresh", "cur-grant", now);
    });

    // Without FILES: oauth_calls pruned, sweep skipped.
    const noFilesEnv = { ...env };
    delete (noFilesEnv as { FILES?: R2Bucket }).FILES;
    const noFilesRes = await runHousekeeping(noFilesEnv, now);
    expect(noFilesRes.sweepStarted).toBe(false);
    expect(noFilesRes.oauthCallsPruned).toBe(1);

    const remainingCalls = await runInDurableObject(quotaStub(env), (_i, state) =>
      state.storage.sql.exec<{ key: string }>("SELECT key FROM oauth_calls").toArray().map((r) => r.key),
    );
    expect(remainingCalls).toEqual(["refresh:cur-grant"]);

    // With a mock R2 bucket: live attachment kept, orphan older than a day deleted, paged 1 page per call, stored_bytes reconciled.
    const liveAttId = crypto.randomUUID();
    const orphanAttId = crypto.randomUUID();
    const issueId = crypto.randomUUID();
    await workspaceStub(env, workspaceId).submit(
      { userId: owner, via: null },
      { id: crypto.randomUUID(), projectId, ops: [{ kind: "issue.create", issueId, projectId, title: "Has att" }] },
    );
    await runInDurableObject(workspaceStub(env, workspaceId), (_i, state) => {
      state.storage.sql.exec(
        "INSERT INTO attachments (id, issue_id, project_id, name, content_type, size, uploader_id, created_at, removed_at) VALUES (?, ?, ?, 'live.png', 'image/png', 100, ?, ?, NULL)",
        liveAttId,
        issueId,
        projectId,
        owner,
        now - 2 * DAY,
      );
    });

    const liveKey = attachmentKey(workspaceId, liveAttId);
    const orphanKey = attachmentKey(workspaceId, orphanAttId);
    const deletedKeys: string[] = [];
    const oldDate = new Date(now - 2 * DAY);
    const objects: R2Object[] = [
      { key: liveKey, size: 100, uploaded: oldDate } as R2Object,
      { key: orphanKey, size: 250, uploaded: oldDate } as R2Object,
    ];
    const fakeFiles = {
      list: async (opts?: { limit?: number; cursor?: string }) => {
        const start = opts?.cursor ? Number(opts.cursor) : 0;
        const lim = opts?.limit ?? 1000;
        const slice = objects.slice(start, start + lim);
        const truncated = start + lim < objects.length;
        return { objects: slice, truncated, cursor: truncated ? String(start + lim) : undefined };
      },
      delete: async (key: string) => {
        deletedKeys.push(key);
      },
    } as unknown as R2Bucket;

    const sweepRes = await runInDurableObject(quotaStub(env), async (_i, state) => {
      const p1 = await sweepPage(state.storage, fakeFiles, now, 1, { env });
      const mid = readSweep(state.storage.sql);
      const p2 = await sweepPage(state.storage, fakeFiles, now, 1, { env });
      const usage = readUsage(state.storage.sql, now);
      return { p1, mid, p2, usage };
    });
    expect(sweepRes.p1.done).toBe(false);
    expect(sweepRes.mid.running).toBe(1);
    expect(sweepRes.mid.cursor).toBe("1");
    expect(sweepRes.p2.done).toBe(true);
    expect(deletedKeys).toEqual([orphanKey]);
    expect(sweepRes.usage.storedBytes).toBe(100);
  });
});
