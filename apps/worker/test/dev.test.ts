import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { PROTOCOL_VERSION, workspaceObjectName } from "@filigree/sync";
import { describe, expect, it } from "vitest";
import { app } from "../src/app";
import type { Env } from "../src/env";
import { quotaStub } from "../src/quota/stub";
import { workspaceStub } from "../src/workspace/cross-project";
import { SEED_ISSUE_ROWS_MAX, SEED_ROWS_MAX } from "../src/workspace/dev-seed";
import { DEV_SYNC_LOG_MAX } from "../src/workspace/object";
import { ORIGIN, addMember, addProject, createWorkspace, okSubmit, openSocket, signIn } from "./helpers";

const uid = (prefix: string) => `${prefix}-${crypto.randomUUID().slice(0, 8)}`;

// A random key per run; never a real one.
const KEY = `test-dev-key-${crypto.randomUUID()}`;

type Config = { DEV_ENDPOINTS_KEY?: string | undefined; ENVIRONMENT?: string };

/** The Worker's bindings with the dev-endpoint settings under test (default: enabled, development). */
function devEnv(config: Config = {}): Env {
  const e: Record<string, unknown> = { ...env, ENVIRONMENT: "development", DEV_ENDPOINTS_KEY: KEY, ...config };
  if (e.DEV_ENDPOINTS_KEY === undefined) delete e.DEV_ENDPOINTS_KEY;
  return e as unknown as Env;
}

type CallOptions = { config?: Config; key?: string | null };

/** `POST /api/dev/<path>` with `Origin` and (unless `key: null`) the dev key header. */
function dev(path: string, body: unknown, { config = {}, key = KEY }: CallOptions = {}): Promise<Response> {
  return Promise.resolve(
    app.fetch(
      new Request(`${ORIGIN}/api/dev/${path}`, {
        method: "POST",
        headers: {
          origin: ORIGIN,
          "content-type": "application/json",
          ...(key === null ? {} : { "x-filigree-dev-key": key }),
        },
        body: JSON.stringify(body),
      }),
      devEnv(config),
    ),
  );
}

/** `GET /api/dev/<path>` with (unless `key: null`) the dev key header. */
function devGet(path: string, { config = {}, key = KEY }: CallOptions = {}): Promise<Response> {
  return Promise.resolve(
    app.fetch(
      new Request(`${ORIGIN}/api/dev/${path}`, { headers: key === null ? {} : { "x-filigree-dev-key": key } }),
      devEnv(config),
    ),
  );
}

/** Every way the guard must refuse. */
const DISABLED: { name: string; opts: CallOptions }[] = [
  { name: "DEV_ENDPOINTS_KEY unset", opts: { config: { DEV_ENDPOINTS_KEY: undefined } } },
  { name: "DEV_ENDPOINTS_KEY empty", opts: { config: { DEV_ENDPOINTS_KEY: "" }, key: "" } },
  { name: "header missing", opts: { key: null } },
  { name: "header wrong", opts: { key: `${KEY}x` } },
  { name: "header wrong, same length", opts: { key: KEY.replace(/.$/, (c) => (c === "a" ? "b" : "a")) } },
  { name: "production, key and header match", opts: { config: { ENVIRONMENT: "production" } } },
];

const seedMember = (userId: string, role: string) => ({
  user_id: userId,
  role,
  name: `Name ${userId}`,
  image: `https://avatars.example.com/${userId}.png`,
  joined_at: 1_700_000_000_000,
});

type SeedWorkspace = { workspaceId: string; ownerUserId: string; projectId: string; created: boolean };

const sessionCount = async (userId: string): Promise<number> =>
  (await env.DB.prepare("SELECT COUNT(*) AS n FROM session WHERE user_id = ?").bind(userId).first<{ n: number }>())!.n;

const objectRows = (workspaceId: string, query: string, ...bindings: unknown[]) =>
  runInDurableObject(workspaceStub(env, workspaceId), (_instance, state) => state.storage.sql.exec(query, ...bindings).toArray());

describe("dev endpoints", () => {
  it("dev seed is 404 unless enabled", async () => {
    const members = [seedMember(uid("owner"), "owner")];
    const ws = await createWorkspace(uid("owner"));
    const issue = {
      id: crypto.randomUUID(),
      project_id: ws.projectId,
      number: 1,
      title: "t",
      description: "",
      state_id: "s",
      assignee_id: null,
      creator_id: "c",
      created_at: 0,
      updated_at: 0,
    };
    for (const { name, opts } of DISABLED) {
      const slug = uid("off");
      const a = await dev("seed/workspace", { slug, members, firstProject: { key: "WEB", name: "Web" } }, opts);
      expect(a.status, name).toBe(404);
      expect(await env.DB.prepare("SELECT 1 FROM workspaces WHERE slug = ?").bind(slug).first(), name).toBeNull();

      const b = await dev("seed/rows", { workspaceId: ws.workspaceId, table: "issues", rows: [issue] }, opts);
      expect(b.status, name).toBe(404);
      expect(await objectRows(ws.workspaceId, "SELECT id FROM issues"), name).toEqual([]);
    }
  });

  it("dev member is 404 unless enabled", async () => {
    const ws = await createWorkspace(uid("owner"));
    const user = uid("u");
    await signIn(user);
    for (const { name, opts } of DISABLED) {
      const res = await dev("member", { workspaceId: ws.workspaceId, userId: user, role: "member" }, opts);
      expect(res.status, name).toBe(404);
    }
    const d1 = await env.DB.prepare("SELECT 1 FROM workspace_memberships WHERE user_id = ?").bind(user).first();
    expect(d1).toBeNull();
    expect(await objectRows(ws.workspaceId, "SELECT 1 FROM members WHERE user_id = ?", user)).toEqual([]);
  });

  it("dev session is 404 unless enabled", async () => {
    const cases: { name: string; opts: CallOptions }[] = [
      { name: "DEV_ENDPOINTS_KEY unset", opts: { config: { DEV_ENDPOINTS_KEY: undefined } } },
      { name: "DEV_ENDPOINTS_KEY empty", opts: { config: { DEV_ENDPOINTS_KEY: "" }, key: "" } },
      { name: "production, key and header match", opts: { config: { ENVIRONMENT: "production" } } },
    ];
    for (const { name, opts } of cases) {
      const userId = uid("s");
      const res = await dev("session", { userId }, opts);
      expect(res.status, name).toBe(404);
      expect(await sessionCount(userId), name).toBe(0);
    }
  });

  it("dev session is 404 without the right key header", async () => {
    const cases: { name: string; opts: CallOptions }[] = [
      { name: "header missing", opts: { key: null } },
      { name: "header wrong", opts: { key: `${KEY}x` } },
      { name: "header wrong, same length", opts: { key: KEY.replace(/.$/, (c) => (c === "a" ? "b" : "a")) } },
    ];
    for (const { name, opts } of cases) {
      const userId = uid("s");
      const res = await dev("session", { userId }, opts);
      expect(res.status, name).toBe(404);
      expect(await sessionCount(userId), name).toBe(0);
    }
  });

  it("dev session mints a working session when enabled", async () => {
    const userId = uid("s");
    const res = await dev("session", { userId });
    expect(res.ok).toBe(true);
    const { cookie } = await res.json<{ cookie: string }>();
    expect(cookie).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(await sessionCount(userId)).toBe(1);

    const me = await app.fetch(
      new Request(`${ORIGIN}/api/me`, { headers: { cookie: `__Host-filigree_session=${cookie}` } }),
      devEnv(),
    );
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ user: { id: userId, email: `${userId}@dev.invalid` } });

    expect((await dev("session", {})).status).toBe(400);
    expect((await dev("session", { userId: "" })).status).toBe(400);
  });

  it("an unknown /api/dev route is 404 even when enabled", async () => {
    expect((await dev("nope", {})).status).toBe(404);
  });

  it("dev seed creates a workspace and loads rows", async () => {
    const [owner, m1, m2] = [uid("owner"), uid("m1"), uid("m2")];
    // m1 already has a user row; seeding keeps it.
    await signIn(m1);
    const members = [seedMember(owner, "owner"), seedMember(m1, "member"), seedMember(m2, "viewer")];
    const firstProject = { key: "WEB", name: "Web" };
    const slug = uid("seed");

    const res = await dev("seed/workspace", { slug, members, firstProject });
    expect(res.status).toBe(201);
    const first = await res.json<SeedWorkspace>();
    expect(first).toMatchObject({ ownerUserId: owner, created: true });

    const again = await dev("seed/workspace", { slug, members, firstProject });
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ ...first, created: false });

    const other = await (await dev("seed/workspace", { slug: uid("seed2"), members, firstProject })).json<SeedWorkspace>();
    expect(other.created).toBe(true);
    expect(other.workspaceId).not.toBe(first.workspaceId);

    const { results: memberships } = await env.DB.prepare(
      "SELECT user_id FROM workspace_memberships WHERE workspace_id = ? ORDER BY user_id",
    )
      .bind(first.workspaceId)
      .all<{ user_id: string }>();
    expect(memberships.map((r) => r.user_id)).toEqual([owner, m1, m2].sort());
    const users = await env.DB.prepare("SELECT id, name, email, email_verified FROM user WHERE id IN (?, ?)")
      .bind(m1, m2)
      .all<{ id: string; name: string; email: string; email_verified: number }>();
    expect(Object.fromEntries(users.results.map((u) => [u.id, u]))).toEqual({
      [m1]: { id: m1, name: m1, email: `${m1}@dev.invalid`, email_verified: 1 },
      [m2]: { id: m2, name: `Name ${m2}`, email: `${m2}@dev.invalid`, email_verified: 1 },
    });

    const { workspaceId, projectId } = first;
    const stateId = crypto.randomUUID();
    const upload = (table: string, rows: unknown[]) => dev("seed/rows", { workspaceId, table, rows });

    expect((await upload("members", members)).status).toBe(200);
    const project = {
      id: projectId,
      key: "WEB",
      name: "Web (seeded)",
      visibility: "workspace",
      issue_counter: 42,
      created_at: 1,
      archived_at: null,
    };
    expect((await upload("projects", [project])).status).toBe(200);
    const state = { id: stateId, project_id: projectId, name: "Todo", category: "unstarted", position: 1 };
    expect((await upload("workflow_states", [state])).status).toBe(200);
    const issues = [1, 2, 3].map((n) => ({
      id: crypto.randomUUID(),
      project_id: projectId,
      number: n,
      title: `Issue ${n}`,
      description: "d",
      state_id: stateId,
      assignee_id: n === 1 ? null : m1,
      creator_id: owner,
      created_at: 10,
      updated_at: 20,
      ...(n === 3 ? {} : { priority: n }), // optional: rows from before Task 2.1 default to 0
    }));
    expect((await upload("issues", issues)).status).toBe(200);
    // Upserts: a second post of the same rows changes nothing.
    expect((await upload("issues", issues)).status).toBe(200);

    const got = await runInDurableObject(workspaceStub(env, workspaceId), (_instance, s) => {
      const sql = s.storage.sql;
      return {
        issues: sql.exec("SELECT id, number, assignee_id, priority FROM issues ORDER BY number").toArray(),
        counter: sql.exec("SELECT issue_counter FROM counters WHERE project_id = ?", projectId).one().issue_counter,
        project: sql.exec("SELECT name FROM projects WHERE id = ?", projectId).one().name,
        members: sql.exec("SELECT user_id, role, name FROM members ORDER BY user_id").toArray(),
        state: sql.exec("SELECT name FROM workflow_states WHERE id = ?", stateId).toArray(),
        syncLog: sql.exec("SELECT COUNT(*) AS n FROM sync_log").one().n,
      };
    });
    expect(got.issues).toEqual(issues.map((i) => ({ id: i.id, number: i.number, assignee_id: i.assignee_id, priority: i.priority ?? 0 })));
    expect(got.counter).toBe(42);
    expect(got.project).toBe("Web (seeded)");
    expect(got.members).toEqual(
      [owner, m1, m2].sort().map((id) => ({ user_id: id, role: members.find((m) => m.user_id === id)!.role, name: `Name ${id}` })),
    );
    expect(got.state).toEqual([{ name: "Todo" }]);
    // init's 9 inserts only: seeded rows write no sync_log.
    expect(got.syncLog).toBe(9);

    // Task 2.1's tables.
    const issueId = issues[0]!.id;
    const label = { id: crypto.randomUUID(), name: "Bug", color: "red", archived_at: null };
    const comment = { id: crypto.randomUUID(), issue_id: issueId, project_id: projectId, author_id: owner, body: "Hi", created_at: 11, updated_at: 12 };
    const activity = {
      id: crypto.randomUUID(),
      issue_id: issueId,
      project_id: projectId,
      actor: JSON.stringify({ userId: owner, via: null }),
      field: "priority",
      from_value: "0",
      to_value: "1",
      created_at: 13,
    };
    expect((await upload("labels", [label])).status).toBe(200);
    expect((await upload("issue_labels", [{ issue_id: issueId, label_id: label.id, project_id: projectId }])).status).toBe(200);
    expect((await upload("comments", [comment])).status).toBe(200);
    expect((await upload("activity", [activity])).status).toBe(200);
    expect((await upload("activity", [activity])).status).toBe(200); // an upsert
    expect((await upload("labels", [{ ...label, color: "#ff0000" }])).status).toBe(400);
    expect((await upload("activity", [{ ...activity, field: "state_id" }])).status).toBe(400);
    const v2 = await runInDurableObject(workspaceStub(env, workspaceId), (_instance, s) => {
      const sql = s.storage.sql;
      return {
        labels: sql.exec("SELECT id, name, color, archived_at FROM labels").toArray(),
        links: sql.exec("SELECT issue_id, label_id FROM issue_labels").toArray(),
        comments: sql.exec("SELECT id, via, body FROM comments").toArray(),
        activity: sql.exec("SELECT id, field, to_value FROM activity").toArray(),
      };
    });
    expect(v2).toEqual({
      labels: [label],
      links: [{ issue_id: issueId, label_id: label.id }],
      comments: [{ id: comment.id, via: null, body: "Hi" }],
      activity: [{ id: activity.id, field: "priority", to_value: "1" }],
    });

    const unknown = await upload("sync_log", [{ sync_id: 1 }]);
    expect(unknown.status).toBe(400);
    const tooMany = await upload("issues", Array.from({ length: SEED_ISSUE_ROWS_MAX + 1 }, () => issues[0]));
    expect(tooMany.status).toBe(400);
    const tooManyLabels = await upload("labels", Array.from({ length: SEED_ROWS_MAX + 1 }, () => ({ id: "l", name: "L", color: "red", archived_at: null })));
    expect(tooManyLabels.status).toBe(400);
    const badRow = await upload("issues", [{ ...issues[0], number: "one" }]);
    expect(badRow.status).toBe(400);
    // Row keys end up in snapshot cursors, so their length is capped (final review A, I1).
    const longKey = await upload("issues", [{ ...issues[0], id: "a".repeat(201) }]);
    expect(longKey.status).toBe(400);
    const noWorkspace = await dev("seed/rows", { workspaceId: crypto.randomUUID(), table: "issues", rows: [] });
    expect(noWorkspace.status).toBe(404);
  });

  it("dev member adds a member", async () => {
    const ws = await createWorkspace(uid("owner"));
    const priv = await addProject(ws.workspaceId, "PRIV", "private");
    const user = uid("u");
    await signIn(user);

    const res = await dev("member", { workspaceId: ws.workspaceId, userId: user, role: "viewer", projectIds: [priv] });
    expect(res.status).toBe(200);
    const d1 = await env.DB.prepare("SELECT 1 AS x FROM workspace_memberships WHERE workspace_id = ? AND user_id = ?")
      .bind(ws.workspaceId, user)
      .first();
    expect(d1).toEqual({ x: 1 });
    expect(await objectRows(ws.workspaceId, "SELECT role, name, image FROM members WHERE user_id = ?", user)).toEqual([
      { role: "viewer", name: user, image: null },
    ]);
    expect(await objectRows(ws.workspaceId, "SELECT project_id FROM project_members WHERE user_id = ?", user)).toEqual([
      { project_id: priv },
    ]);
    // Nothing logged.
    expect(await objectRows(ws.workspaceId, "SELECT 1 FROM sync_log WHERE entity_id = ?", user)).toEqual([]);

    const noUser = await dev("member", { workspaceId: ws.workspaceId, userId: uid("ghost"), role: "member" });
    expect(noUser.status).toBe(404);
    const noProject = await dev("member", {
      workspaceId: ws.workspaceId,
      userId: user,
      role: "member",
      projectIds: [crypto.randomUUID()],
    });
    expect(noProject.status).toBe(400);
    const badRole = await dev("member", { workspaceId: ws.workspaceId, userId: user, role: "king" });
    expect(badRole.status).toBe(400);

    // A member name of its own, for a test that tells a name from an id.
    expect((await dev("member", { workspaceId: ws.workspaceId, userId: user, role: "viewer", name: "Bea Okafor" })).status).toBe(200);
    expect(await objectRows(ws.workspaceId, "SELECT name FROM members WHERE user_id = ?", user)).toEqual([{ name: "Bea Okafor" }]);
  });

  it("dev member on an existing member sends visibility to their open socket", async () => {
    const ws = await createWorkspace(uid("owner"));
    const priv = await addProject(ws.workspaceId, "PRIV", "private");
    const member = uid("m");
    const cookie = await addMember(ws.workspaceId, member);

    const sock = await openSocket(ws.workspaceId, cookie);
    sock.send({ t: "hello", v: PROTOCOL_VERSION, object: workspaceObjectName(ws.workspaceId), lastSyncId: 0 });
    expect(await sock.next((m) => m.t === "visibility")).toEqual({ t: "visibility", projectIds: [ws.projectId] });
    await sock.next((m) => m.t === "caught-up");

    const res = await dev("member", { workspaceId: ws.workspaceId, userId: member, role: "member", projectIds: [priv] });
    expect(res.status).toBe(200);
    expect(await sock.next((m) => m.t === "visibility")).toEqual({
      t: "visibility",
      projectIds: [ws.projectId, priv].sort(),
    });
    sock.close();
  });

  it("dev sync-log is 404 unless enabled", async () => {
    const ws = await createWorkspace(uid("owner"));
    // init logged the project's insert, so an enabled call would return it.
    const query = `sync-log?workspaceId=${ws.workspaceId}&entityId=${ws.projectId}`;
    expect((await devGet(query)).status).toBe(200);
    for (const { name, opts } of DISABLED) {
      const res = await devGet(query, opts);
      expect(res.status, name).toBe(404);
      expect(await res.text(), name).not.toContain(ws.projectId);
    }
  });

  it("dev sync-log returns the changes of one transaction or one entity", async () => {
    const owner = uid("owner");
    const ws = await createWorkspace(owner);
    const stub = workspaceStub(env, ws.workspaceId);
    const actor = { userId: owner, via: null };
    const issueId = crypto.randomUUID();
    const other = crypto.randomUUID();
    const create = crypto.randomUUID();
    await okSubmit(stub, actor, {
      id: create,
      projectId: ws.projectId,
      ops: [
        { kind: "issue.create", issueId, projectId: ws.projectId, title: "One" },
        { kind: "issue.create", issueId: other, projectId: ws.projectId, title: "Two" },
      ],
    });
    const edit = crypto.randomUUID();
    await okSubmit(stub, actor, {
      id: edit,
      projectId: ws.projectId,
      ops: [{ kind: "issue.update", issueId, patch: { title: "One, edited" } }],
    });

    const byTx = await devGet(`sync-log?workspaceId=${ws.workspaceId}&txId=${create}`);
    expect(byTx.status).toBe(200);
    const tx = await byTx.json<Log>();
    expect(tx.changes.map(({ txId, entity, entityId, action }) => ({ txId, entity, entityId, action }))).toEqual([
      { txId: create, entity: "issue", entityId: issueId, action: "insert" },
      { txId: create, entity: "issue", entityId: other, action: "insert" },
    ]);

    const byEntity = await (await devGet(`sync-log?workspaceId=${ws.workspaceId}&entityId=${issueId}`)).json<Log>();
    expect(byEntity.changes.map((c) => [c.txId, c.action])).toEqual([
      [create, "insert"],
      [edit, "update"],
    ]);
    expect(byEntity.changes[0]!.syncId).toBeLessThan(byEntity.changes[1]!.syncId);
    expect(Object.keys(byEntity.changes[0]!).sort()).toEqual(["action", "entity", "entityId", "syncId", "txId"]);
    expect(tx.truncated).toBe(false);
    expect(byEntity.truncated).toBe(false);

    // Exactly one of txId and entityId, and a workspace that exists.
    expect((await devGet(`sync-log?workspaceId=${ws.workspaceId}`)).status).toBe(400);
    expect((await devGet(`sync-log?workspaceId=${ws.workspaceId}&txId=${create}&entityId=${issueId}`)).status).toBe(400);
    expect((await devGet(`sync-log?txId=${create}`)).status).toBe(400);
    expect((await devGet(`sync-log?workspaceId=${crypto.randomUUID()}&txId=${create}`)).status).toBe(404);
  });

  it("dev sync-log says when it stops at its cap", async () => {
    const owner = uid("owner");
    const ws = await createWorkspace(owner);
    const stub = workspaceStub(env, ws.workspaceId);
    const actor = { userId: owner, via: null };
    const issueId = crypto.randomUUID();
    await okSubmit(stub, actor, {
      id: crypto.randomUUID(),
      projectId: ws.projectId,
      ops: [{ kind: "issue.create", issueId, projectId: ws.projectId, title: "Edited often" }],
    });
    // 1 insert + 50 × 20 updates (`TX_MAX_OPS` a transaction) = 1001 changes of one entity, one over the cap.
    for (let t = 0; t < 50; t++) {
      await okSubmit(stub, actor, {
        id: crypto.randomUUID(),
        projectId: ws.projectId,
        ops: Array.from({ length: 20 }, (_, i) => ({ kind: "issue.update" as const, issueId, patch: { title: `Edit ${t}.${i}` } })),
      });
    }
    const query = `sync-log?workspaceId=${ws.workspaceId}&entityId=${issueId}`;
    const capped = await (await devGet(query)).json<Log>();
    expect(capped.changes).toHaveLength(DEV_SYNC_LOG_MAX);
    expect(capped.truncated).toBe(true);
    expect(capped.changes[0]!.action).toBe("insert");
  });

  it("dev quota reset clears today's counters and is 404 unless enabled", async () => {
    type Counters = { uploads_day: number; day: string; stored_bytes: number; class_a_month: number; registrations: number; user_count: number };
    const read = () =>
      runInDurableObject(quotaStub(env), (_instance, state) => {
        const sql = state.storage.sql;
        const usage = sql.exec<{ uploads_day: number; day: string; stored_bytes: number; class_a_month: number }>("SELECT uploads_day, day, stored_bytes, class_a_month FROM usage WHERE id = 1").one();
        const registrations = sql.exec<{ count: number }>("SELECT count FROM registrations WHERE id = 1").one().count;
        const user = sql.exec<{ count: number }>("SELECT count FROM user_uploads WHERE user_id = 'quota-reset-user'").toArray()[0];
        return { ...usage, registrations, user_count: user?.count ?? -1 } as Counters;
      });
    // Today's caps spent, as repeated local e2e runs leave them; plus counters the reset must keep.
    await runInDurableObject(quotaStub(env), (_instance, state) => {
      const sql = state.storage.sql;
      const day = new Date().toISOString().slice(0, 10);
      sql.exec("UPDATE usage SET uploads_day = 300, day = ?, stored_bytes = 1234, class_a_month = 56 WHERE id = 1", day);
      sql.exec("UPDATE registrations SET day = ?, count = 30 WHERE id = 1", day);
      sql.exec("INSERT OR REPLACE INTO user_uploads (user_id, hour, count) VALUES ('quota-reset-user', ?, 30)", Math.floor(Date.now() / 3_600_000));
    });
    const before = await read();
    for (const { name, opts } of DISABLED) expect((await dev("quota/reset-daily", {}, opts)).status, name).toBe(404);
    expect(await read(), "a refused call changes nothing").toEqual(before);

    const res = await dev("quota/reset-daily", {});
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ reset: true });
    // The daily upload count and today's registrations are back to 0; stored bytes, the monthly operation counts
    // and the hourly per-user counts are left alone.
    expect(await read()).toEqual({ ...before, uploads_day: 0, registrations: 0 });
  });
});

type Log = {
  changes: { syncId: number; txId: string; entity: string; entityId: string; action: string }[];
  truncated: boolean;
};

describe("dev workspace prune", () => {
  const LOCAL = "http://localhost:8787";
  const prune = (body: unknown, { origin = LOCAL, config = {} }: { origin?: string; config?: Config } = {}) =>
    Promise.resolve(
      app.fetch(
        new Request(`${origin}/api/dev/workspaces/prune`, {
          method: "POST",
          headers: { origin, "content-type": "application/json", "x-filigree-dev-key": KEY },
          body: JSON.stringify(body),
        }),
        devEnv(config),
      ),
    );
  const slugOf = async (workspaceId: string) =>
    (await env.DB.prepare("SELECT slug FROM workspaces WHERE id = ?").bind(workspaceId).first<{ slug: string }>())?.slug ?? null;

  it("deletes old workspaces with the prefix, their memberships and their object's data; local only", async () => {
    const prefix = `p${crypto.randomUUID().slice(0, 6)}-`;
    const owner = uid("owner");
    const old = await createWorkspace(owner);
    const fresh = await createWorkspace(owner);
    const other = await createWorkspace(owner);
    await env.DB.batch([
      env.DB.prepare("UPDATE workspaces SET slug = ?, created_at = ? WHERE id = ?").bind(`${prefix}old`, Date.now() - 2 * 3_600_000, old.workspaceId),
      env.DB.prepare("UPDATE workspaces SET slug = ? WHERE id = ?").bind(`${prefix}fresh`, fresh.workspaceId),
      env.DB.prepare("UPDATE workspaces SET created_at = ? WHERE id = ?").bind(Date.now() - 2 * 3_600_000, other.workspaceId),
    ]);

    // Not on another host, nor outside development, nor with a prefix that could hold a LIKE wildcard.
    expect((await prune({ slugPrefix: prefix, olderThanMs: 3_600_000 }, { origin: ORIGIN })).status).toBe(404);
    expect((await prune({ slugPrefix: prefix, olderThanMs: 3_600_000 }, { config: { ENVIRONMENT: "staging" } })).status).toBe(404);
    expect((await prune({ slugPrefix: "%-", olderThanMs: 0 })).status).toBe(400);
    expect(await slugOf(old.workspaceId)).toBe(`${prefix}old`);

    const res = await prune({ slugPrefix: prefix, olderThanMs: 3_600_000 });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ deleted: 1, more: false });
    expect(await slugOf(old.workspaceId)).toBeNull();
    expect(await slugOf(fresh.workspaceId)).toBe(`${prefix}fresh`);
    expect(await slugOf(other.workspaceId)).not.toBeNull();
    const memberships = await env.DB.prepare("SELECT 1 FROM workspace_memberships WHERE workspace_id = ?").bind(old.workspaceId).all();
    expect(memberships.results).toEqual([]);
    expect(await objectRows(old.workspaceId, "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'issues'")).toEqual([]);
  });
});
