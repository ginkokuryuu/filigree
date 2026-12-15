// Task 2.2: members, roles and projects in the write path, member removal through HTTP, and the
// session hardening that came with them (expected user, sign-out closing sockets, owner attachments).
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { DEFAULT_WORKFLOW_STATES, PROJECT_COLORS, projectColorOf, type Role } from "@filigree/domain";
import {
  EXPECTED_USER_HEADER,
  KEEPALIVE_PING,
  KEEPALIVE_PONG,
  PROJECT_MEMBER_DELETE_BUDGET,
  PROJECT_MEMBER_INSERT_BUDGET,
  PROTOCOL_HEADER,
  PROTOCOL_VERSION,
  ROWS_WRITTEN_BUDGET,
  workspaceObjectName,
  type Actor,
  type Op,
  type Transaction,
} from "@filigree/sync";
import { describe, expect, it, vi } from "vitest";
import { app } from "../src/app";
import type { Env } from "../src/env";
import { workspaceStub } from "../src/workspace/cross-project";
import { Hub } from "../src/workspace/hub";
import { WorkspaceObject } from "../src/workspace/object";
import {
  addMember,
  addProject,
  api,
  createWorkspace,
  okSubmit,
  openSocket,
  ORIGIN,
  signIn,
  submit,
  syncUpgrade,
  type Stub,
  type TestSocket,
} from "./helpers";

const uid = (prefix: string) => `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
const as = (userId: string): Actor => ({ userId, via: null });
const tx = (projectId: string | null, ...ops: Op[]): Transaction => ({ id: crypto.randomUUID(), projectId, ops });

type Ws = { workspaceId: string; projectId: string; owner: string; ownerCookie: string; stub: Stub };

async function setup(): Promise<Ws> {
  const owner = uid("owner");
  const { workspaceId, projectId } = await createWorkspace(owner);
  return { workspaceId, projectId, owner, ownerCookie: (await signIn(owner)).cookie, stub: workspaceStub(env, workspaceId) };
}

const sql = <T extends Record<string, SqlStorageValue>>(ws: Ws, query: string, ...bindings: unknown[]) =>
  runInDurableObject(ws.stub, (_i, state) => state.storage.sql.exec<T>(query, ...bindings).toArray());

const syncEnd = async (ws: Ws) => (await sql<{ s: number }>(ws, "SELECT COALESCE(MAX(sync_id), 0) AS s FROM sync_log"))[0]!.s;

const hasD1Membership = async (workspaceId: string, userId: string) =>
  (await env.DB.prepare("SELECT 1 AS x FROM workspace_memberships WHERE workspace_id = ? AND user_id = ?").bind(workspaceId, userId).first()) !== null;

/** Opens a socket, says hello at the log's end and waits for `caught-up`. Returns it with the first visibility. */
async function connect(ws: Ws, cookie: string): Promise<{ sock: TestSocket; visibility: string[] }> {
  const sock = await openSocket(ws.workspaceId, cookie);
  sock.send({ t: "hello", v: PROTOCOL_VERSION, object: workspaceObjectName(ws.workspaceId), lastSyncId: await syncEnd(ws) });
  const vis = await sock.next((m) => m.t === "visibility");
  await sock.next((m) => m.t === "caught-up");
  return { sock, visibility: vis.t === "visibility" ? vis.projectIds : [] };
}

const removeMember = (ws: Ws, cookie: string, userId: string) => api("DELETE", `/api/w/${ws.workspaceId}/members/${userId}`, cookie);

/**
 * The removal route against a WORKSPACE binding whose stubs answer `submit` with `submit` (given the real
 * stub): an RPC failure is made on the Worker's side of the call, so the object logs no uncaught error.
 */
function removeMemberWith(ws: Ws, cookie: string, userId: string, submit: (stub: Stub, actor: Actor, t: Transaction) => Promise<unknown>) {
  const real = env.WORKSPACE;
  const binding = {
    getByName: (name: string) => {
      const stub = real.getByName(name);
      return {
        checkRemoval: (actor: string, target: string) => stub.checkRemoval(actor, target),
        memberRole: (id: string) => stub.memberRole(id),
        submit: (actor: Actor, t: Transaction) => submit(stub, actor, t),
      };
    },
  };
  const request = new Request(`${ORIGIN}/api/w/${ws.workspaceId}/members/${userId}`, { method: "DELETE", headers: { cookie, origin: ORIGIN } });
  return app.fetch(request, { ...env, WORKSPACE: binding } as unknown as Env);
}
const setRole = (userId: string, role: Role): Op => ({ kind: "member.setRole", userId, role });
const projectCreate = (key: string, extra: Partial<Extract<Op, { kind: "project.create" }>> = {}) =>
  ({ kind: "project.create", projectId: crypto.randomUUID(), key, name: `Project ${key}`, visibility: "workspace", ...extra }) as Extract<
    Op,
    { kind: "project.create" }
  >;

describe("member.setRole", () => {
  it("changes a role, logs it and refreshes the member's sockets", async () => {
    const ws = await setup();
    const b = uid("b");
    const bCookie = await addMember(ws.workspaceId, b, "viewer");
    const secret = await addProject(ws.workspaceId, "SEC", "private");
    const { sock } = await connect(ws, bCookie);

    const r = await okSubmit(ws.stub, as(ws.owner), tx(null, setRole(b, "admin")));
    expect(r.changes).toMatchObject([{ entity: "member", entityId: b, projectId: null, action: "update", data: { role: "admin" } }]);
    expect(await sql(ws, "SELECT role FROM members WHERE user_id = ?", b)).toEqual([{ role: "admin" }]);
    // An admin sees the private project too.
    expect(await sock.next((m) => m.t === "visibility")).toEqual({ t: "visibility", projectIds: [ws.projectId, secret].sort() });
  });

  it("only an owner can grant owner", async () => {
    const ws = await setup();
    const [admin, b, owner2] = [uid("admin"), uid("b"), uid("owner2")];
    await addMember(ws.workspaceId, admin, "admin");
    await addMember(ws.workspaceId, b, "member");
    await addMember(ws.workspaceId, owner2, "owner");

    expect(await submit(ws.stub, as(admin), tx(null, setRole(b, "owner")))).toMatchObject({ ok: false, code: "forbidden" });
    // Nor take it away.
    expect(await submit(ws.stub, as(admin), tx(null, setRole(owner2, "member")))).toMatchObject({ ok: false, code: "forbidden" });
    // An admin still manages the other roles.
    await okSubmit(ws.stub, as(admin), tx(null, setRole(b, "viewer")));
    // A member manages none.
    const m = uid("m");
    await addMember(ws.workspaceId, m, "member");
    expect(await submit(ws.stub, as(m), tx(null, setRole(b, "member")))).toMatchObject({ ok: false, code: "forbidden" });

    await okSubmit(ws.stub, as(ws.owner), tx(null, setRole(b, "owner")));
    expect(await sql(ws, "SELECT role FROM members WHERE user_id = ?", b)).toEqual([{ role: "owner" }]);
  });

  it("the last owner cannot be removed or downgraded", async () => {
    const ws = await setup();
    expect(await submit(ws.stub, as(ws.owner), tx(null, setRole(ws.owner, "admin")))).toMatchObject({ ok: false, code: "conflict" });
    expect(await submit(ws.stub, as(ws.owner), tx(null, { kind: "member.remove", userId: ws.owner }))).toMatchObject({
      ok: false,
      code: "conflict",
    });
    // Through the route: refused before the D1 row is touched.
    const res = await removeMember(ws, ws.ownerCookie, ws.owner);
    expect(res.status).toBe(409);
    expect(await hasD1Membership(ws.workspaceId, ws.owner)).toBe(true);
    expect(await sql(ws, "SELECT role FROM members WHERE user_id = ?", ws.owner)).toEqual([{ role: "owner" }]);

    // With a second owner, either may step down.
    const owner2 = uid("owner2");
    await addMember(ws.workspaceId, owner2, "owner");
    await okSubmit(ws.stub, as(ws.owner), tx(null, setRole(ws.owner, "admin")));
    expect(await submit(ws.stub, as(owner2), tx(null, setRole(owner2, "member")))).toMatchObject({ ok: false, code: "conflict" });
  });

  it("setting the same role is a no-op", async () => {
    const ws = await setup();
    const b = uid("b");
    await addMember(ws.workspaceId, b, "member");
    const before = await syncEnd(ws);
    const r = await okSubmit(ws.stub, as(ws.owner), tx(null, setRole(b, "member")));
    expect(r.changes).toEqual([]);
    expect(r.rowsWritten).toBe(1);
    expect(await syncEnd(ws)).toBe(before);
  });
});

describe("member removal", () => {
  it("removing a member deletes their project_members rows", async () => {
    const ws = await setup();
    const b = uid("b");
    const bCookie = await addMember(ws.workspaceId, b, "member");
    const [p1, p2] = [await addProject(ws.workspaceId, "ONE", "private", [b]), await addProject(ws.workspaceId, "TWO", "private", [b])];

    const res = await removeMember(ws, ws.ownerCookie, b);
    expect(res.status).toBe(200);
    expect(await sql(ws, "SELECT user_id FROM members WHERE user_id = ?", b)).toEqual([]);
    expect(await sql(ws, "SELECT project_id FROM project_members WHERE user_id = ?", b)).toEqual([]);
    expect(await hasD1Membership(ws.workspaceId, b)).toBe(false);

    // Logged: the member, then each project membership under its project.
    const log = (
      await sql<{ entity: string; entity_id: string; project_id: string | null; action: string }>(
        ws,
        "SELECT entity, entity_id, project_id, action FROM sync_log WHERE entity IN ('member', 'project_member') ORDER BY sync_id",
      )
    ).filter((r) => r.entity_id === b || r.entity_id.endsWith(`\u0000${b}`));
    expect(log).toEqual([
      { entity: "member", entity_id: b, project_id: null, action: "delete" },
      ...[p1, p2].sort().map((p) => ({ entity: "project_member", entity_id: `${p}\u0000${b}`, project_id: p, action: "delete" })),
    ]);

    // A re-invite does not restore private-project access.
    await addMember(ws.workspaceId, b, "member");
    const sock = await openSocket(ws.workspaceId, bCookie);
    sock.send({ t: "hello", v: PROTOCOL_VERSION, object: workspaceObjectName(ws.workspaceId), lastSyncId: await syncEnd(ws) });
    expect(await sock.next()).toEqual({ t: "visibility", projectIds: [ws.projectId] });
  });

  it("removed member's socket closes 4403", async () => {
    const ws = await setup();
    const b = uid("b");
    const bCookie = await addMember(ws.workspaceId, b, "member");
    const { sock } = await connect(ws, bCookie);

    expect((await removeMember(ws, ws.ownerCookie, b)).status).toBe(200);
    expect((await sock.closed).code).toBe(4403);
    // The D1 row went first: the Worker refuses a new upgrade.
    expect((await syncUpgrade(ws.workspaceId, bCookie)).status).toBe(403);
  });

  it("other members' sockets see the removal", async () => {
    const ws = await setup();
    const b = uid("b");
    await addMember(ws.workspaceId, b, "member");
    const { sock } = await connect(ws, ws.ownerCookie);
    expect((await removeMember(ws, ws.ownerCookie, b)).status).toBe(200);
    const m = await sock.next((x) => x.t === "changes");
    expect(m).toMatchObject({ t: "changes", changes: [{ entity: "member", entityId: b, action: "delete" }] });
  });

  it("route refusals: not signed in, not a manager, not a member, an owner removed by an admin", async () => {
    const ws = await setup();
    const [admin, b] = [uid("admin"), uid("b")];
    const adminCookie = await addMember(ws.workspaceId, admin, "admin");
    const bCookie = await addMember(ws.workspaceId, b, "member");
    const stranger = (await signIn(uid("stranger"))).cookie;

    expect((await removeMember(ws, "", b)).status).toBe(401);
    expect((await removeMember(ws, stranger, b)).status).toBe(403);
    expect((await removeMember(ws, bCookie, admin)).status).toBe(403);
    expect((await removeMember(ws, adminCookie, ws.owner)).status).toBe(403);
    expect((await removeMember(ws, ws.ownerCookie, uid("nobody"))).status).toBe(404);
    expect(await hasD1Membership(ws.workspaceId, b)).toBe(true);
    expect(await hasD1Membership(ws.workspaceId, admin)).toBe(true);
  });

  it("a rejected removal re-inserts the D1 row", async () => {
    const ws = await setup();
    const b = uid("b");
    await addMember(ws.workspaceId, b, "member");
    // The dry run passes, then the transaction is rejected (as when a concurrent change wins in between).
    const spy = vi
      .spyOn(WorkspaceObject.prototype, "submit")
      .mockImplementation(async () => ({ ok: false, code: "conflict", message: "raced" }));
    try {
      const res = await removeMember(ws, ws.ownerCookie, b);
      expect(res.status).toBe(409);
      expect(spy).toHaveBeenCalledOnce();
    } finally {
      spy.mockRestore();
    }
    expect(await hasD1Membership(ws.workspaceId, b)).toBe(true);
    expect(await sql(ws, "SELECT role FROM members WHERE user_id = ?", b)).toEqual([{ role: "member" }]);
  });

  it("a removal whose submit committed but then threw keeps the D1 row deleted", async () => {
    const ws = await setup();
    const b = uid("b");
    await addMember(ws.workspaceId, b, "member");
    // The transaction commits, then the RPC fails on its way back (the stub throws, not the object, so the
    // object reports no uncaught error).
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await removeMemberWith(ws, ws.ownerCookie, b, async (stub, actor, t) => {
        await stub.submit(actor, t);
        throw new Error("connection lost");
      });
      expect(res.status).toBe(200);
    } finally {
      logged.mockRestore();
    }
    expect(await sql(ws, "SELECT role FROM members WHERE user_id = ?", b)).toEqual([]);
    expect(await hasD1Membership(ws.workspaceId, b)).toBe(false);
  });

  it("a removal whose submit threw before committing restores the D1 row", async () => {
    const ws = await setup();
    const b = uid("b");
    await addMember(ws.workspaceId, b, "member");
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(
        (
          await removeMemberWith(ws, ws.ownerCookie, b, async () => {
            throw new Error("connection lost");
          })
        ).status,
      ).toBe(500);
    } finally {
      logged.mockRestore();
    }
    expect(await sql(ws, "SELECT role FROM members WHERE user_id = ?", b)).toEqual([{ role: "member" }]);
    expect(await hasD1Membership(ws.workspaceId, b)).toBe(true);
  });

  it("member.remove over the socket is invalid", async () => {
    const ws = await setup();
    const b = uid("b");
    await addMember(ws.workspaceId, b, "member");
    const { sock } = await connect(ws, ws.ownerCookie);
    const t = tx(null, { kind: "member.remove", userId: b });
    sock.send({ t: "tx", tx: t });
    expect(await sock.next((m) => m.t === "reject")).toMatchObject({ t: "reject", txId: t.id, code: "invalid" });
    expect(await sql(ws, "SELECT role FROM members WHERE user_id = ?", b)).toEqual([{ role: "member" }]);
    // The socket stays open.
    sock.sendRaw(KEEPALIVE_PING);
    expect(await sock.nextRaw((r) => r === KEEPALIVE_PONG)).toBe(KEEPALIVE_PONG);
  });
});

describe("projects", () => {
  it("project.create and init share createProject", async () => {
    const ws = await setup();
    const op = projectCreate("API", { visibility: "private" });
    const r = await okSubmit(ws.stub, as(ws.owner), tx(null, op));

    type StateRow = { name: string; category: string; position: number };
    const statesOf = (projectId: string) =>
      sql<StateRow>(ws, "SELECT name, category, position FROM workflow_states WHERE project_id = ? ORDER BY position", projectId);
    const expected = DEFAULT_WORKFLOW_STATES.map((s, position) => ({ ...s, position }));
    expect(await statesOf(op.projectId)).toEqual(expected);
    expect(await statesOf(ws.projectId)).toEqual(expected);
    expect(await sql(ws, "SELECT project_id, issue_counter FROM counters ORDER BY project_id")).toEqual(
      [ws.projectId, op.projectId].sort().map((project_id) => ({ project_id, issue_counter: 0 })),
    );
    // The same changes, in the same order: the project, then its seven states.
    const shape = (txId: string) =>
      sql<{ entity: string; action: string }>(ws, "SELECT entity, action FROM sync_log WHERE tx_id = ? AND entity <> 'member' ORDER BY sync_id", txId);
    expect(await shape(r.changes[0]!.txId)).toEqual(await shape(`init:${ws.workspaceId}`));
    expect(r.changes.map((c) => c.projectId)).toEqual(Array(8).fill(op.projectId));
    expect(r.changes[0]).toMatchObject({ entity: "project", data: { key: "API", visibility: "private", archivedAt: null } });

    // An issue can be created in it at once.
    const issue = await okSubmit(ws.stub, as(ws.owner), tx(op.projectId, { kind: "issue.create", issueId: crypto.randomUUID(), projectId: op.projectId, title: "First" }));
    expect(issue.created[0]!.key).toBe("API-1");
  });

  it("a new project takes the first colour no active project shows, or the one given", async () => {
    const ws = await setup();
    const [init] = await sql<{ color: string }>(ws, "SELECT color FROM projects WHERE id = ?", ws.projectId);
    expect(init!.color).toBe(PROJECT_COLORS[0]);
    const second = projectCreate("TWO");
    await okSubmit(ws.stub, as(ws.owner), tx(null, second));
    const third = projectCreate("THREE", { color: "teal" });
    await okSubmit(ws.stub, as(ws.owner), tx(null, third));
    // A project without a stored colour counts with its hash pick.
    const legacy = await addProject(ws.workspaceId, "OLD", "workspace");
    const fourth = projectCreate("FOUR");
    await okSubmit(ws.stub, as(ws.owner), tx(null, fourth));
    const colors = Object.fromEntries(
      (await sql<{ key: string; color: string | null }>(ws, "SELECT key, color FROM projects")).map((p) => [p.key, p.color]),
    );
    expect(colors.TWO).toBe(PROJECT_COLORS[1]);
    expect(colors.THREE).toBe("teal");
    const used = new Set([PROJECT_COLORS[0], PROJECT_COLORS[1], "teal", projectColorOf({ id: legacy })]);
    expect(colors.FOUR).toBe(PROJECT_COLORS.find((k) => !used.has(k)));
  });

  it("project.create refuses a taken key or id, and needs project.manage", async () => {
    const ws = await setup();
    const m = uid("m");
    await addMember(ws.workspaceId, m, "member");
    expect(await submit(ws.stub, as(ws.owner), tx(null, projectCreate("WEB")))).toMatchObject({ ok: false, code: "conflict" });
    const op = projectCreate("NEW");
    await okSubmit(ws.stub, as(ws.owner), tx(null, op));
    expect(await submit(ws.stub, as(ws.owner), tx(null, { ...op, key: "OTHER" }))).toMatchObject({ ok: false, code: "conflict" });
    expect(await submit(ws.stub, as(m), tx(null, projectCreate("MINE")))).toMatchObject({ ok: false, code: "forbidden" });
  });

  it("project.update renames, re-keys, changes visibility and colour", async () => {
    const ws = await setup();
    const b = uid("b");
    const bCookie = await addMember(ws.workspaceId, b, "member");
    const { sock } = await connect(ws, bCookie);

    const r = await okSubmit(
      ws.stub,
      as(ws.owner),
      tx(null, { kind: "project.update", projectId: ws.projectId, patch: { key: "SITE", name: "Site", color: "olive" } }),
    );
    expect(r.changes).toMatchObject([
      { entity: "project", entityId: ws.projectId, projectId: ws.projectId, action: "update", data: { key: "SITE", name: "Site", color: "olive" } },
    ]);
    // Issue keys follow the project's key.
    const issue = await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, { kind: "issue.create", issueId: crypto.randomUUID(), projectId: ws.projectId, title: "x" }));
    expect(issue.created[0]!.key).toBe("SITE-1");

    // Made private, the project leaves B's view.
    await okSubmit(ws.stub, as(ws.owner), tx(null, { kind: "project.update", projectId: ws.projectId, patch: { visibility: "private" } }));
    expect(await sock.next((m) => m.t === "visibility")).toEqual({ t: "visibility", projectIds: [] });

    const other = projectCreate("TAKEN");
    await okSubmit(ws.stub, as(ws.owner), tx(null, other));
    expect(
      await submit(ws.stub, as(ws.owner), tx(null, { kind: "project.update", projectId: ws.projectId, patch: { key: "TAKEN" } })),
    ).toMatchObject({ ok: false, code: "conflict" });
    expect(
      await submit(ws.stub, as(ws.owner), tx(null, { kind: "project.update", projectId: crypto.randomUUID(), patch: { name: "x" } })),
    ).toMatchObject({ ok: false, code: "not_found" });
  });

  it("project.setMembers replaces the set, refreshes visibility, and is a no-op when nothing changes", async () => {
    const ws = await setup();
    const [b, c] = [uid("b"), uid("c")];
    const bCookie = await addMember(ws.workspaceId, b, "member");
    await addMember(ws.workspaceId, c, "member");
    const secret = await addProject(ws.workspaceId, "SEC", "private", [c]);
    const { sock } = await connect(ws, bCookie);

    const r = await okSubmit(ws.stub, as(ws.owner), tx(null, { kind: "project.setMembers", projectId: secret, userIds: [b, b] }));
    expect(r.changes.map((x) => [x.entity, x.entityId, x.projectId, x.action])).toEqual([
      ["project_member", `${secret}\u0000${c}`, secret, "delete"],
      ["project_member", `${secret}\u0000${b}`, secret, "insert"],
    ]);
    expect(await sock.next((m) => m.t === "visibility")).toEqual({ t: "visibility", projectIds: [ws.projectId, secret].sort() });

    const noop = await okSubmit(ws.stub, as(ws.owner), tx(null, { kind: "project.setMembers", projectId: secret, userIds: [b] }));
    expect(noop.changes).toEqual([]);
    expect(noop.rowsWritten).toBe(1);
    expect(
      await submit(ws.stub, as(ws.owner), tx(null, { kind: "project.setMembers", projectId: secret, userIds: [uid("stranger")] })),
    ).toMatchObject({ ok: false, code: "invalid" });
  });

  it("an owner with 500 projects can connect", async () => {
    const ws = await setup();
    const ids = await runInDurableObject(ws.stub, (_i, state) => {
      const out: string[] = [];
      for (let i = 0; i < 500; i++) {
        const id = crypto.randomUUID();
        state.storage.sql.exec(
          "INSERT INTO projects (id, key, name, visibility, created_at, archived_at, color) VALUES (?, ?, ?, 'private', 0, NULL, NULL)",
          id,
          `P${i}`,
          `Project ${i}`,
        );
        out.push(id);
      }
      return out;
    });
    const { sock, visibility } = await connect(ws, ws.ownerCookie);
    expect(visibility).toEqual([ws.projectId, ...ids].sort());

    // A project created later reaches the owner's visibility (the set is read, not stored).
    const op = projectCreate("LATE");
    await okSubmit(ws.stub, as(ws.owner), tx(null, op));
    const vis = await sock.next((m) => m.t === "visibility");
    expect(vis.t === "visibility" && vis.projectIds.length).toBe(502);
    expect(vis.t === "visibility" && vis.projectIds.includes(op.projectId)).toBe(true);
  });

  it("an error after the commit still sends the ack and the broadcast", async () => {
    const ws = await setup();
    const b = uid("b");
    const bCookie = await addMember(ws.workspaceId, b, "member");
    const a = (await connect(ws, ws.ownerCookie)).sock;
    const bs = (await connect(ws, bCookie)).sock;
    const refresh = vi.spyOn(Hub.prototype, "refreshVisibility").mockImplementation(() => {
      throw new Error("refresh failed");
    });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const t = tx(null, { kind: "project.update", projectId: ws.projectId, patch: { name: "Renamed" } });
      a.send({ t: "tx", tx: t });
      const ack = await a.next((m) => m.t === "ack" || m.t === "reject");
      expect(ack).toMatchObject({ t: "ack", txId: t.id });
      const fanOut = await bs.next((m) => m.t === "changes");
      expect(fanOut).toMatchObject({ t: "changes", changes: [{ entity: "project", data: { name: "Renamed" } }] });
      expect(refresh).toHaveBeenCalled();
      expect(logged).toHaveBeenCalled();
    } finally {
      refresh.mockRestore();
      logged.mockRestore();
    }
    expect(await sql(ws, "SELECT name FROM projects WHERE id = ?", ws.projectId)).toEqual([{ name: "Renamed" }]);
  });
});

describe("rows written", () => {
  it("rows written stay in budget", async () => {
    const ws = await setup();
    const [b, c] = [uid("b"), uid("c")];
    await addMember(ws.workspaceId, b, "member");
    await addMember(ws.workspaceId, c, "member");
    const measured: Record<string, number> = {};
    const check = async (name: string, budget: number, t: Transaction) => {
      const r = await okSubmit(ws.stub, as(ws.owner), t);
      measured[name] = r.rowsWritten;
      expect(r.rowsWritten, name).toBeLessThanOrEqual(budget);
      return r;
    };
    const B = ROWS_WRITTEN_BUDGET;
    const [ADD, DEL] = [PROJECT_MEMBER_INSERT_BUDGET, PROJECT_MEMBER_DELETE_BUDGET];

    await check("member.setRole", B["member.setRole"], tx(null, setRole(b, "admin")));
    const create = projectCreate("BUD", { visibility: "private" });
    await check("project.create", B["project.create"], tx(null, create));
    await check("project.update key", B["project.update"], tx(null, { kind: "project.update", projectId: create.projectId, patch: { key: "BGT" } }));
    for (const [field, patch] of [
      ["name", { name: "Budget" }],
      ["visibility", { visibility: "workspace" }],
      ["color", { color: "rose" }],
    ] as const) {
      await check(`project.update ${field}`, B["project.update"], tx(null, { kind: "project.update", projectId: create.projectId, patch }));
    }
    await check("project.setMembers +2", B["project.setMembers"] + 2 * ADD, tx(null, { kind: "project.setMembers", projectId: create.projectId, userIds: [b, c] }));
    await check("project.setMembers -1", B["project.setMembers"] + DEL, tx(null, { kind: "project.setMembers", projectId: create.projectId, userIds: [c] }));
    await check("project.setMembers same", B["project.setMembers"], tx(null, { kind: "project.setMembers", projectId: create.projectId, userIds: [c] }));
    await check("member.remove 0 rows", B["member.remove"], tx(null, { kind: "member.remove", userId: b }));
    await check("member.remove 1 row", B["member.remove"] + DEL, tx(null, { kind: "member.remove", userId: c }));
    // Removed again after a re-join: the tombstone is updated in place, still 1 row.
    await runInDurableObject(ws.stub, (_i, state) => state.storage.sql.exec("INSERT INTO members (user_id, role, name, image, joined_at) VALUES (?, 'member', ?, NULL, 0)", b, b));
    await check("member.remove again", B["member.remove"], tx(null, { kind: "member.remove", userId: b }));

    expect(measured).toEqual({
      "member.setRole": 3,
      "project.create": 27,
      "project.update key": 4,
      "project.update name": 3,
      "project.update visibility": 3,
      "project.update color": 3,
      "project.setMembers +2": 7,
      "project.setMembers -1": 3,
      "project.setMembers same": 1,
      "member.remove 0 rows": 4,
      "member.remove 1 row": 6,
      "member.remove again": 4,
    });
  });
});

describe("session hardening", () => {
  it("a socket or snapshot with another user's id gets 401", async () => {
    const ws = await setup();
    const other = uid("other");
    const upgrade = await syncUpgrade(ws.workspaceId, ws.ownerCookie, { query: `user=${encodeURIComponent(other)}` });
    expect(upgrade.status).toBe(401);
    expect(upgrade.webSocket).toBeNull();
    const own = await syncUpgrade(ws.workspaceId, ws.ownerCookie, { query: `user=${encodeURIComponent(ws.owner)}` });
    expect(own.status).toBe(101);
    own.webSocket!.accept();
    own.webSocket!.close(1000, "done");

    const snapshot = (user: string) =>
      exports.default.fetch(
        new Request(`${ORIGIN}/api/w/${ws.workspaceId}/snapshot`, {
          headers: { cookie: ws.ownerCookie, [PROTOCOL_HEADER]: String(PROTOCOL_VERSION), [EXPECTED_USER_HEADER]: user },
        }),
      );
    expect((await snapshot(other)).status).toBe(401);
    expect((await snapshot(ws.owner)).status).toBe(200);
  });

  it("sign-out closes the user's sockets", async () => {
    const ws = await setup();
    const second = await createWorkspace(ws.owner);
    const otherSession = (await signIn(ws.owner)).cookie;
    const mine = (await connect(ws, ws.ownerCookie)).sock;
    const mineInSecond = await openSocket(second.workspaceId, ws.ownerCookie);
    const theirs = (await connect(ws, otherSession)).sock;
    const objects = [ws.stub, workspaceStub(env, second.workspaceId)];
    const instances = await Promise.all(objects.map((stub) => runInDurableObject(stub, (instance) => instance)));
    // Each object's `webSocketClose` runs only after the client end has seen the close, and it logs a route
    // mark. Logged from the object's I/O context, the mark reaches Vitest late (the pool buffers it), so a
    // close still in flight when this, the file's last test, ends fails the run with "Closing rpc while
    // onUserConsoleLog was pending". The test waits for both objects to have handled the close.
    const closeHandled = vi.spyOn(WorkspaceObject.prototype, "webSocketClose");
    try {
      const res = await api("POST", "/api/auth/sign-out", ws.ownerCookie);
      expect(res.status).toBe(200);
      expect((await mine.closed).code).toBe(4401);
      expect((await mineInSecond.closed).code).toBe(4401);
      // The same user's other session is not signed out.
      theirs.sendRaw(KEEPALIVE_PING);
      expect(await theirs.nextRaw((r) => r === KEEPALIVE_PONG)).toBe(KEEPALIVE_PONG);
      await vi.waitFor(() => expect(instances.map((i) => closeHandled.mock.contexts.includes(i))).toEqual([true, true]));
    } finally {
      closeHandled.mockRestore();
    }
  });
});
