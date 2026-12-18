// Task 4.1: partial sync — snapshots omit archived issues, old (>180d) completed/canceled issues, and activity,
// cap comments at the latest 20 per issue, and keep every deleted issue not yet purged (archived or not).
// Unarchiving promotes the change on the wire to an `insert` without writing synthetic deletes/inserts to sync_log.
// `GET /api/w/:id/issues/:key/history` loads archived/old issues and pages comments & activity (50 per page).
import { env, runInDurableObject, SELF } from "cloudflare:test";
import {
  PROTOCOL_HEADER,
  PROTOCOL_VERSION,
  SNAPSHOT_ACTIVE_MS,
  SNAPSHOT_COMMENTS_PER_ISSUE,
  type ServerMessage,
  type SnapshotPage,
} from "@filigree/sync";
import { describe, expect, it } from "vitest";
import { workspaceStub } from "../src/workspace/cross-project";
import { buildSnapshotPage } from "../src/workspace/snapshot";
import { createWorkspace, openSocket, signIn } from "./helpers";

const DAY = 86_400_000;

async function walkSnapshot(workspaceId: string, cookie: string): Promise<SnapshotPage[]> {
  const pages: SnapshotPage[] = [];
  let cursor: string | null = null;
  for (;;) {
    const qs = cursor ? `?cursor=${encodeURIComponent(cursor)}` : "";
    const res = await SELF.fetch(`https://x/api/w/${workspaceId}/snapshot${qs}`, {
      headers: { cookie, [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) },
    });
    expect(res.status).toBe(200);
    const page = (await res.json()) as SnapshotPage;
    pages.push(page);
    if (page.nextCursor === null) break;
    cursor = page.nextCursor;
  }
  return pages;
}

function rowsOf(pages: readonly SnapshotPage[], entity: string): Record<string, unknown>[] {
  return pages.flatMap((p) => p.entities.filter((g) => g.entity === entity).flatMap((g) => g.rows));
}

describe("Task 4.1 partial sync", () => {
  it("snapshot omits archived issues, old completed/canceled issues, and activity; keeps recent, open, and deleted issues", async () => {
    const owner = `owner-${crypto.randomUUID().slice(0, 8)}`;
    const { cookie } = await signIn(owner);
    const { workspaceId, projectId } = await createWorkspace(owner);
    const now = Date.now();
    const oldTime = now - SNAPSHOT_ACTIVE_MS - 10 * DAY;
    const recentTime = now - 10 * DAY;

    await runInDurableObject(workspaceStub(env, workspaceId), (_i, state) => {
      const sql = state.storage.sql;
      const states = sql
        .exec<{ id: string; category: string }>("SELECT id, category FROM workflow_states WHERE project_id = ?", projectId)
        .toArray();
      const todo = states.find((s) => s.category === "unstarted")!.id;
      const done = states.find((s) => s.category === "completed")!.id;
      const canceled = states.find((s) => s.category === "canceled")!.id;

      const insertIssue = (id: string, num: number, stateId: string, updatedAt: number, archivedAt: number | null, deletedAt: number | null) => {
        sql.exec(
          `INSERT INTO issues (id, project_id, number, title, description, state_id, assignee_id, creator_id, created_at, updated_at, priority, deleted_at, deleted_by, archived_at)
           VALUES (?, ?, ?, ?, '', ?, NULL, ?, ?, ?, 0, ?, ?, ?)`,
          id,
          projectId,
          num,
          `Issue ${id}`,
          stateId,
          owner,
          updatedAt,
          updatedAt,
          deletedAt,
          deletedAt ? owner : null,
          archivedAt,
        );
      };

      insertIssue("active-open-old", 1, todo, oldTime, null, null);
      insertIssue("active-done-recent", 2, done, recentTime, null, null);
      insertIssue("omitted-done-old", 3, done, oldTime, null, null);
      insertIssue("omitted-canceled-old", 4, canceled, oldTime, null, null);
      insertIssue("omitted-archived", 5, todo, recentTime, recentTime, null);
      insertIssue("kept-deleted-archived", 6, done, oldTime, oldTime, recentTime);

      // Seed activity on an active issue: must be omitted from snapshot.
      sql.exec(
        "INSERT INTO activity (id, issue_id, project_id, actor, field, from_value, to_value, created_at) VALUES (?, ?, ?, ?, 'priority', '0', '1', ?)",
        "act-1",
        "active-open-old",
        projectId,
        JSON.stringify({ userId: owner, via: null }),
        recentTime,
      );
      // Seed a label link on both active and archived issues.
      sql.exec("INSERT INTO labels (id, name, color, archived_at) VALUES ('lbl-1', 'Bug', 'red', NULL)");
      sql.exec("INSERT INTO issue_labels (issue_id, label_id, project_id) VALUES ('active-open-old', 'lbl-1', ?), ('omitted-archived', 'lbl-1', ?)", projectId, projectId);
    });

    const pages = await walkSnapshot(workspaceId, cookie);
    const issueIds = rowsOf(pages, "issue").map((r) => String(r.id)).sort();
    expect(issueIds).toEqual(["active-done-recent", "active-open-old", "kept-deleted-archived"]);
    expect(rowsOf(pages, "activity")).toEqual([]);
    const labelIssueIds = rowsOf(pages, "issue_label").map((r) => String(r.issueId));
    expect(labelIssueIds).toEqual(["active-open-old"]);
  });

  it("snapshot caps comments at latest 20 per active issue and omits comments of archived issues", async () => {
    const owner = `owner-${crypto.randomUUID().slice(0, 8)}`;
    const { cookie } = await signIn(owner);
    const { workspaceId, projectId } = await createWorkspace(owner);
    const now = Date.now();

    await runInDurableObject(workspaceStub(env, workspaceId), (_i, state) => {
      const sql = state.storage.sql;
      const todo = sql
        .exec<{ id: string }>("SELECT id FROM workflow_states WHERE project_id = ? AND category = 'unstarted' LIMIT 1", projectId)
        .one().id;
      sql.exec(
        `INSERT INTO issues (id, project_id, number, title, description, state_id, assignee_id, creator_id, created_at, updated_at, priority, archived_at)
         VALUES ('iss-active', ?, 1, 'Active', '', ?, NULL, ?, ?, ?, 0, NULL),
                ('iss-archived', ?, 2, 'Archived', '', ?, NULL, ?, ?, ?, 0, ?)`,
        projectId,
        todo,
        owner,
        now,
        now,
        projectId,
        todo,
        owner,
        now,
        now,
        now,
      );
      for (let i = 1; i <= 35; i++) {
        sql.exec(
          "INSERT INTO comments (id, issue_id, project_id, author_id, via, body, created_at, updated_at) VALUES (?, 'iss-active', ?, ?, NULL, ?, ?, ?)",
          `c-${String(i).padStart(2, "0")}`,
          projectId,
          owner,
          `Comment ${i}`,
          now + i * 1000,
          now + i * 1000,
        );
      }
      sql.exec(
        "INSERT INTO comments (id, issue_id, project_id, author_id, via, body, created_at, updated_at) VALUES ('c-arch', 'iss-archived', ?, ?, NULL, 'Hidden', ?, ?)",
        projectId,
        owner,
        now,
        now,
      );
    });

    const pages = await walkSnapshot(workspaceId, cookie);
    const comments = rowsOf(pages, "comment");
    expect(comments).toHaveLength(SNAPSHOT_COMMENTS_PER_ISSUE);
    const ids = comments.map((c) => String(c.id)).sort();
    expect(ids[0]).toBe("c-16");
    expect(ids[ids.length - 1]).toBe("c-35");
  });

  it("unarchiving promotes to an insert on the wire without writing a synthetic delete to sync_log", async () => {
    const owner = `owner-${crypto.randomUUID().slice(0, 8)}`;
    const { cookie } = await signIn(owner);
    const { workspaceId, projectId } = await createWorkspace(owner);
    const sock = await openSocket(workspaceId, cookie);
    sock.send({ t: "hello", object: workspaceId, lastSyncId: 0, v: PROTOCOL_VERSION });
    // Drain caught-up
    await sock.next((m: ServerMessage) => m.t === "caught-up");

    const issueId = crypto.randomUUID();
    const res1 = await workspaceStub(env, workspaceId).submit(
      { userId: owner, via: null },
      { id: crypto.randomUUID(), projectId, ops: [{ kind: "issue.create", issueId, projectId, title: "Will archive" }] },
    );
    expect(res1.ok).toBe(true);
    await sock.next((m: ServerMessage) => m.t === "changes");

    const res2 = await workspaceStub(env, workspaceId).submit(
      { userId: owner, via: null },
      { id: crypto.randomUUID(), projectId, ops: [{ kind: "issue.archive", issueId, archived: true }] },
    );
    expect(res2.ok).toBe(true);
    const archiveMsg = await sock.next((m: ServerMessage) => m.t === "changes");
    expect(archiveMsg.t).toBe("changes");
    if (archiveMsg.t === "changes") {
      expect(archiveMsg.changes[0]?.action).toBe("update");
      expect(archiveMsg.changes[0]?.data.archivedAt).not.toBeNull();
    }

    const res3 = await workspaceStub(env, workspaceId).submit(
      { userId: owner, via: null },
      { id: crypto.randomUUID(), projectId, ops: [{ kind: "issue.archive", issueId, archived: false }] },
    );
    expect(res3.ok).toBe(true);
    const unarchiveMsg = await sock.next((m: ServerMessage) => m.t === "changes");
    expect(unarchiveMsg.t).toBe("changes");
    if (unarchiveMsg.t === "changes") {
      expect(unarchiveMsg.changes[0]?.action).toBe("insert");
      expect(unarchiveMsg.changes[0]?.data.title).toBe("Will archive");
      expect(unarchiveMsg.changes[0]?.data.archivedAt).toBeNull();
    }

    // Rule 9: sync_log holds ordinary updates, never synthetic deletes.
    const logActions = await runInDurableObject(workspaceStub(env, workspaceId), (_i, state) =>
      state.storage.sql
        .exec<{ action: string }>("SELECT action FROM sync_log WHERE entity = 'issue' AND entity_id = ? ORDER BY sync_id", issueId)
        .toArray()
        .map((r) => r.action),
    );
    expect(logActions).toEqual(["insert", "update", "update"]);
    sock.close();
  });

  it("GET /api/w/:id/issues/:key/history loads archived issues and pages comments and activity 50 per page", async () => {
    const owner = `owner-${crypto.randomUUID().slice(0, 8)}`;
    const { cookie } = await signIn(owner);
    const { workspaceId, projectId, projectKey } = await createWorkspace(owner);
    const now = Date.now();

    await runInDurableObject(workspaceStub(env, workspaceId), (_i, state) => {
      const sql = state.storage.sql;
      const todo = sql
        .exec<{ id: string }>("SELECT id FROM workflow_states WHERE project_id = ? AND category = 'unstarted' LIMIT 1", projectId)
        .one().id;
      sql.exec(
        `INSERT INTO issues (id, project_id, number, title, description, state_id, assignee_id, creator_id, created_at, updated_at, priority, archived_at)
         VALUES ('iss-1', ?, 1, 'Old archived', 'Desc', ?, NULL, ?, ?, ?, 2, ?)`,
        projectId,
        todo,
        owner,
        now - 200 * DAY,
        now - 200 * DAY,
        now - 190 * DAY,
      );
      for (let i = 1; i <= 65; i++) {
        sql.exec(
          "INSERT INTO comments (id, issue_id, project_id, author_id, via, body, created_at, updated_at) VALUES (?, 'iss-1', ?, ?, NULL, ?, ?, ?)",
          `cm-${String(i).padStart(3, "0")}`,
          projectId,
          owner,
          `Body ${i}`,
          now - 200 * DAY + i * 1000,
          now - 200 * DAY + i * 1000,
        );
        sql.exec(
          "INSERT INTO activity (id, issue_id, project_id, actor, field, from_value, to_value, created_at) VALUES (?, 'iss-1', ?, ?, 'priority', '0', '2', ?)",
          `ac-${String(i).padStart(3, "0")}`,
          projectId,
          JSON.stringify({ userId: owner, via: null }),
          now - 200 * DAY + i * 1000,
        );
      }
    });

    const headers = { cookie, [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) };
    const r1 = await SELF.fetch(`https://x/api/w/${workspaceId}/issues/${projectKey}-1/history`, { headers });
    expect(r1.status).toBe(200);
    const p1 = (await r1.json()) as {
      issue: { id: string; title: string; archivedAt: number | null };
      comments: { items: { id: string }[]; nextCursor: string | null };
      activity: { items: { id: string }[]; nextCursor: string | null };
    };
    expect(p1.issue.id).toBe("iss-1");
    expect(p1.issue.archivedAt).not.toBeNull();
    expect(p1.comments.items).toHaveLength(50);
    expect(p1.comments.nextCursor).not.toBeNull();
    expect(p1.activity.items).toHaveLength(50);
    expect(p1.activity.nextCursor).not.toBeNull();

    const r2 = await SELF.fetch(
      `https://x/api/w/${workspaceId}/issues/${projectKey}-1/history?commentsCursor=${encodeURIComponent(p1.comments.nextCursor!)}&activityCursor=${encodeURIComponent(p1.activity.nextCursor!)}`,
      { headers },
    );
    expect(r2.status).toBe(200);
    const p2 = (await r2.json()) as typeof p1;
    expect(p2.comments.items).toHaveLength(15);
    expect(p2.comments.nextCursor).toBeNull();
    expect(p2.activity.items).toHaveLength(15);
    expect(p2.activity.nextCursor).toBeNull();

    // Bad cursor → 400
    const bad = await SELF.fetch(`https://x/api/w/${workspaceId}/issues/${projectKey}-1/history?commentsCursor=not-valid`, { headers });
    expect(bad.status).toBe(400);

    // Partial index `issues_archived` exists (schema v12) and buildSnapshotPage stays deterministic with explicit `now`.
    const hasIndex = await runInDurableObject(workspaceStub(env, workspaceId), (_i, state) => {
      const idx = state.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type='index' AND name='issues_archived'").toArray();
      const snap = buildSnapshotPage(state.storage.sql, owner, { cursor: null, projects: null }, now);
      return idx.length === 1 && snap.ok;
    });
    expect(hasIndex).toBe(true);
  });
});
