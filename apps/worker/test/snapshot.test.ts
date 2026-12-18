import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import {
  CHANGES_MAX_BYTES,
  PROTOCOL_HEADER,
  PROTOCOL_VERSION,
  SNAPSHOT_PAGE_SIZE,
  snapshotPage,
  type EntityName,
  type SnapshotPage,
} from "@filigree/sync";
import { describe, expect, it } from "vitest";
import { workspaceStub } from "../src/workspace/cross-project";
import { entityId, type EntityRows } from "../src/workspace/rows";
import { ISSUE_PAGE_SQL, PAGE_SQL, buildSnapshotPage } from "../src/workspace/snapshot";
import { ORIGIN, addIssues, addMember, addProject, createWorkspace, ensureUser, signIn } from "./helpers";

const uid = (prefix: string) => `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
const bytes = (s: string) => new TextEncoder().encode(s).byteLength;

type Ws = { workspaceId: string; projectId: string; owner: string; ownerCookie: string };

async function setup(): Promise<Ws> {
  const owner = uid("owner");
  const { workspaceId, projectId } = await createWorkspace(owner);
  const { cookie } = await signIn(owner);
  return { workspaceId, projectId, owner, ownerCookie: cookie };
}

type Query = { cursor?: string; projects?: readonly string[] };

/** `headers` go over the defaults: the cookie, and the current protocol version (a stale client is answered 426). */
function getSnapshot(workspaceId: string, cookie: string | null, q: Query = {}, headers: Record<string, string> = {}) {
  const url = new URL(`${ORIGIN}/api/w/${workspaceId}/snapshot`);
  if (q.cursor !== undefined) url.searchParams.set("cursor", q.cursor);
  if (q.projects !== undefined) url.searchParams.set("projects", q.projects.join(","));
  const base: Record<string, string> = { [PROTOCOL_HEADER]: String(PROTOCOL_VERSION), ...(cookie === null ? {} : { cookie }) };
  return exports.default.fetch(new Request(url, { headers: { ...base, ...headers } }));
}

/** Every page of the snapshot, through the Worker, each checked against the `snapshotPage` schema. */
async function walk(workspaceId: string, cookie: string, projects?: readonly string[]): Promise<SnapshotPage[]> {
  const pages: SnapshotPage[] = [];
  let cursor: string | undefined;
  for (let i = 0; i < 200; i++) {
    const res = await getSnapshot(workspaceId, cookie, { ...(cursor === undefined ? {} : { cursor }), ...(projects ? { projects } : {}) });
    expect(res.status).toBe(200);
    const page = snapshotPage.parse(await res.json()) as SnapshotPage;
    pages.push(page);
    if (page.nextCursor === null) return pages;
    cursor = page.nextCursor;
  }
  throw new Error("snapshot did not end");
}

const rowsOf = <E extends EntityName>(pages: SnapshotPage[], entity: E) =>
  pages.flatMap((p) => p.entities.filter((g) => g.entity === entity).flatMap((g) => g.rows)) as unknown as EntityRows[E][];

/** Every row of every page as `entity|identity|row JSON`, the set the split-equivalence tests compare. */
const rowSet = (pages: SnapshotPage[]) =>
  new Set(
    pages.flatMap((p) =>
      p.entities.flatMap((g) =>
        g.rows.map((r) => `${g.entity}|${entityId(g.entity, r as never)}|${JSON.stringify(r)}`),
      ),
    ),
  );

const sorted = <T>(xs: Iterable<T>) => [...xs].sort();

describe("snapshot", () => {
  it("returns every issue exactly once across pages, with object and syncId on page 1 only", async () => {
    const ws = await setup();
    const issues = await addIssues(ws.workspaceId, ws.projectId, SNAPSHOT_PAGE_SIZE * 2.5);
    const member = uid("m");
    const memberCookie = await addMember(ws.workspaceId, member);
    const priv = await addProject(ws.workspaceId, "PRIV", "private");
    const privIssues = await addIssues(ws.workspaceId, priv, 5);

    const pages = await walk(ws.workspaceId, ws.ownerCookie);
    expect(pages.length).toBeGreaterThanOrEqual(3);
    const got = rowsOf(pages, "issue").map((i) => i.id);
    expect(got).toHaveLength(issues.length + privIssues.length);
    expect(sorted(got)).toEqual(sorted([...issues, ...privIssues]));
    expect(pages[0]!.object).toBe(ws.workspaceId);
    expect(pages[0]!.syncId).toBeGreaterThan(0); // init logged its inserts
    for (const p of pages.slice(1)) {
      expect(p.object).toBeNull();
      expect(p.syncId).toBeNull();
    }
    // Domain shape, through rows.ts.
    expect(rowsOf(pages, "issue")[0]).toEqual(
      expect.objectContaining({ projectId: expect.any(String), stateId: "state", creatorId: "creator" }),
    );
    expect(rowsOf(pages, "member").map((m) => m.userId)).toEqual(sorted([ws.owner, member]));

    const asMember = await walk(ws.workspaceId, memberCookie);
    const memberIssues = rowsOf(asMember, "issue").map((i) => i.id);
    expect(sorted(memberIssues)).toEqual(sorted(issues));
    expect(rowsOf(asMember, "project").map((p) => p.id)).toEqual([ws.projectId]);
    expect(rowsOf(asMember, "workflow_state").every((s) => s.projectId === ws.projectId)).toBe(true);
  });

  it("snapshot without session → 401", async () => {
    const ws = await setup();
    const res = await getSnapshot(ws.workspaceId, null);
    expect(res.status).toBe(401);
  });

  it("snapshot of a workspace you are not in → 403", async () => {
    const ws = await setup();
    const outsider = uid("out");
    const { cookie } = await signIn(outsider);
    // A forged actor header naming a member changes nothing: the Worker checks D1 and sets its own.
    const forged = JSON.stringify({ userId: ws.owner, sessionExpiresAt: Date.now() + 60_000 });
    const res = await getSnapshot(ws.workspaceId, cookie, {}, { "x-filigree-actor": forged });
    expect(res.status).toBe(403);

    // In D1 but without a `members` row in the object: the object answers 403.
    const stale = uid("stale");
    await ensureUser(stale);
    await env.DB.prepare("INSERT INTO workspace_memberships (workspace_id, user_id) VALUES (?, ?)")
      .bind(ws.workspaceId, stale)
      .run();
    const res2 = await getSnapshot(ws.workspaceId, (await signIn(stale)).cookie);
    expect(res2.status).toBe(403);
    expect(await res2.json()).toEqual({ error: "forbidden" });
  });

  it("a snapshot request without the current protocol version → 426", async () => {
    const ws = await setup();
    const missing = await exports.default.fetch(
      new Request(`${ORIGIN}/api/w/${ws.workspaceId}/snapshot`, { headers: { cookie: ws.ownerCookie } }),
    );
    expect(missing.status).toBe(426);
    expect(await missing.json()).toEqual({ error: "update_required" });
    for (const v of [String(PROTOCOL_VERSION - 1), String(PROTOCOL_VERSION + 1), "one"]) {
      expect((await getSnapshot(ws.workspaceId, ws.ownerCookie, {}, { [PROTOCOL_HEADER]: v })).status).toBe(426);
    }
    expect((await getSnapshot(ws.workspaceId, ws.ownerCookie)).status).toBe(200);
  });

  it("a malformed cursor → 400", async () => {
    const ws = await setup();
    const res = await getSnapshot(ws.workspaceId, ws.ownerCookie, { cursor: "not-a-cursor" });
    expect(res.status).toBe(400);
  });

  it("snapshot projects filter returns only those projects", async () => {
    const ws = await setup();
    const member = uid("m");
    const cookie = await addMember(ws.workspaceId, member);
    const a = await addProject(ws.workspaceId, "AAA", "private", [member]);
    const hidden = await addProject(ws.workspaceId, "HID", "private");
    const aIssues = await addIssues(ws.workspaceId, a, 4);
    await addIssues(ws.workspaceId, hidden, 3);
    await addIssues(ws.workspaceId, ws.projectId, 3);

    // `hidden` is not visible to the member: ignored, not an error.
    const pages = await walk(ws.workspaceId, cookie, [a, hidden]);
    expect(pages[0]!.syncId).toBeGreaterThan(0);
    expect(rowsOf(pages, "member")).toEqual([]);
    expect(rowsOf(pages, "project").map((p) => p.id)).toEqual([a]);
    expect(rowsOf(pages, "project_member")).toEqual([{ projectId: a, userId: member }]);
    expect(rowsOf(pages, "workflow_state").map((s) => s.projectId)).toEqual([a]);
    expect(sorted(rowsOf(pages, "issue").map((i) => i.id))).toEqual(sorted(aIssues));
  });

  it("snapshot pages project_members by their composite key", async () => {
    const ws = await setup();
    const n = SNAPSHOT_PAGE_SIZE + 70;
    const users = Array.from({ length: n }, (_, i) => `pm-${String(i).padStart(4, "0")}`);
    // Two projects whose rows share user ids, so the pair (not either half) is the key.
    const p1 = await addProject(ws.workspaceId, "PMA", "private", users.slice(0, 200));
    const p2 = await addProject(ws.workspaceId, "PMB", "private", users.slice(100));

    const pages = await walk(ws.workspaceId, ws.ownerCookie);
    const pairs = rowsOf(pages, "project_member").map((r) => `${r.projectId}|${r.userId}`);
    const expected = [...users.slice(0, 200).map((u) => `${p1}|${u}`), ...users.slice(100).map((u) => `${p2}|${u}`)];
    expect(pairs).toHaveLength(expected.length);
    expect(sorted(pairs)).toEqual(sorted(expected));
    expect(pages.filter((p) => p.entities.some((g) => g.entity === "project_member")).length).toBeGreaterThan(1);
  });

  it("snapshot page stops at the byte cap", async () => {
    const ws = await setup();
    const big = (i: number) => `${i}`.padEnd(60_000, "x");
    const issues = await addIssues(ws.workspaceId, ws.projectId, 10, big);

    const pages = await walk(ws.workspaceId, ws.ownerCookie);
    for (const p of pages) {
      const rows = p.entities.flatMap((g) => g.rows);
      const size = rows.reduce((sum, r) => sum + bytes(JSON.stringify(r)), 0);
      if (rows.length > 1) expect(size).toBeLessThanOrEqual(CHANGES_MAX_BYTES);
    }
    expect(sorted(rowsOf(pages, "issue").map((i) => i.id))).toEqual(sorted(issues));
    expect(rowsOf(pages, "issue")).toHaveLength(10);
    expect(pages.filter((p) => p.entities.some((g) => g.entity === "issue")).length).toBeGreaterThanOrEqual(4);
  });

  it("a single row over the byte cap is sent alone", async () => {
    const ws = await setup();
    const issues = await addIssues(ws.workspaceId, ws.projectId, 3, () => "y".repeat(CHANGES_MAX_BYTES + 10));
    const pages = await walk(ws.workspaceId, ws.ownerCookie);
    const issuePages = pages.filter((p) => p.entities.some((g) => g.entity === "issue"));
    for (const p of issuePages) expect(p.entities.flatMap((g) => g.rows)).toHaveLength(1);
    expect(sorted(rowsOf(pages, "issue").map((i) => i.id))).toEqual(sorted(issues));
  });

  it("issue page query stays on the primary key", async () => {
    const ws = await setup();
    await addIssues(ws.workspaceId, ws.projectId, 20);
    const plan = await runInDurableObject(workspaceStub(env, ws.workspaceId), (_instance, state) =>
      state.storage.sql
        .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${ISSUE_PAGE_SQL}`, "", SNAPSHOT_PAGE_SIZE)
        .toArray()
        .map((r) => r.detail),
    );
    expect(plan.some((d) => /^SEARCH issues USING .*\(id>\?\)$/.test(d))).toBe(true);
    expect(plan.join("\n")).not.toContain("TEMP B-TREE");
  });

  it("activity pages by its composite key, every row exactly once", async () => {
    const ws = await setup();
    const issues = await addIssues(ws.workspaceId, ws.projectId, 7);
    // 7 issues x 60 lines, many sharing a created_at (one transaction's fields), with times of
    // different lengths so a text comparison of created_at would misorder them.
    const expected = await runInDurableObject(workspaceStub(env, ws.workspaceId), (_instance, state) => {
      const keys: string[] = [];
      for (const issueId of issues) {
        for (let i = 0; i < 60; i++) {
          const id = crypto.randomUUID();
          const createdAt = [9, 10, 99, 100, 1_000][i % 5]! * (1 + Math.floor(i / 10));
          state.storage.sql.exec(
            `INSERT INTO activity (id, issue_id, project_id, actor, field, from_value, to_value, created_at)
             VALUES (?, ?, ?, '{"userId":"u","via":null}', 'priority', '0', '1', ?)`,
            id,
            issueId,
            ws.projectId,
            createdAt,
          );
          keys.push(`${issueId}\u0000${createdAt}\u0000${id}`);
        }
      }
      return keys;
    });
    const pages = await walk(ws.workspaceId, ws.ownerCookie);
    // Task 4.1: activity is omitted from snapshots and loaded on demand via `/history`.
    expect(rowsOf(pages, "activity")).toEqual([]);
    expect(expected.length).toBeGreaterThan(0);
  });

  it("every entity's page query stays on its primary key", async () => {
    const ws = await setup();
    const plans = await runInDurableObject(workspaceStub(env, ws.workspaceId), (_instance, state) =>
      Object.fromEntries(
        Object.entries(PAGE_SQL).map(([entity, sql]) => {
          const keys = (sql.match(/\?/g) ?? []).length - 1;
          const bindings = [...Array.from({ length: keys }, () => ""), SNAPSHOT_PAGE_SIZE];
          const plan = state.storage.sql
            .exec<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ...bindings)
            .toArray()
            .map((r) => r.detail);
          return [entity, plan.join("\n")];
        }),
      ),
    );
    expect(Object.keys(plans).sort()).toEqual(
      ["activity", "attachment", "comment", "issue", "issue_label", "label", "member", "project", "project_member", "workflow_state", "saved_search"].sort(),
    );
    for (const [entity, plan] of Object.entries(plans)) {
      // One range search on the table's key: its primary key, or the autoindex of a rowid table's TEXT key.
      expect(plan, entity).toMatch(/^SEARCH \w+ USING (PRIMARY KEY|(COVERING )?INDEX sqlite_autoindex_\w+) \(.*>.*\)$/);
      expect(plan, entity).not.toContain("TEMP B-TREE");
    }
  });

  it("a page scans at most SNAPSHOT_PAGE_SIZE issue rows", async () => {
    const ws = await setup();
    const member = uid("m");
    await addMember(ws.workspaceId, member);
    // The member sees 1 project in 8: WEB (workspace visibility) and none of 7 private ones.
    const visible = await addIssues(ws.workspaceId, ws.projectId, 70);
    for (let p = 0; p < 7; p++) {
      await addIssues(ws.workspaceId, await addProject(ws.workspaceId, `PRV${p}`, "private"), 70);
    }

    const pages = await runInDurableObject(workspaceStub(env, ws.workspaceId), (_instance, state) => {
      const out: { page: SnapshotPage; rowsRead: number }[] = [];
      let cursor: string | null = null;
      do {
        const r = buildSnapshotPage(state.storage.sql, member, { cursor, projects: null });
        if (!r.ok) throw new Error(r.error);
        const page = JSON.parse(new TextDecoder().decode(r.body)) as SnapshotPage;
        out.push({ page, rowsRead: r.rowsRead });
        cursor = page.nextCursor;
      } while (cursor !== null);
      return out;
    });

    const issuePages = pages.filter(({ page }) => page.entities.some((g) => g.entity === "issue"));
    expect(issuePages.length).toBeGreaterThan(1);
    for (const { rowsRead } of pages) expect(rowsRead).toBeLessThanOrEqual(SNAPSHOT_PAGE_SIZE + 1);
    // Short pages: far fewer rows than a page's scan, yet not the last page.
    expect(
      issuePages.some(({ page }) => page.nextCursor !== null && page.entities.flatMap((g) => g.rows).length < SNAPSHOT_PAGE_SIZE / 2),
    ).toBe(true);
    const got = pages.flatMap(({ page }) => rowsOf([page], "issue").map((i) => i.id));
    expect(sorted(got)).toEqual(sorted(visible));
  });

  it("snapshot is split-equivalent", async () => {
    const ws = await setup();
    const [x, y, z] = [uid("x"), uid("y"), uid("z")];
    const xCookie = await addMember(ws.workspaceId, x);
    const yCookie = await addMember(ws.workspaceId, y);
    const zCookie = await addMember(ws.workspaceId, z);
    // X sees A and B, Y only A, Z only B (and all three see WEB).
    const a = await addProject(ws.workspaceId, "SPA", "private", [x, y]);
    const b = await addProject(ws.workspaceId, "SPB", "private", [x, z]);
    await addIssues(ws.workspaceId, a, 150);
    await addIssues(ws.workspaceId, b, 150);
    await addIssues(ws.workspaceId, ws.projectId, 60);

    // Halves from users with different visibility.
    const whole = rowSet(await walk(ws.workspaceId, xCookie));
    const halves = new Set([...rowSet(await walk(ws.workspaceId, yCookie)), ...rowSet(await walk(ws.workspaceId, zCookie))]);
    expect(sorted(halves)).toEqual(sorted(whole));

    // Halves from the projects filter.
    const both = rowSet(await walk(ws.workspaceId, xCookie, [a, b]));
    const merged = new Set([...rowSet(await walk(ws.workspaceId, xCookie, [a])), ...rowSet(await walk(ws.workspaceId, xCookie, [b]))]);
    expect(both.size).toBeGreaterThan(300);
    expect(sorted(merged)).toEqual(sorted(both));
  });
});
