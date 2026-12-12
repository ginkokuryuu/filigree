import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { app } from "../src/app";
import type { Env } from "../src/env";
import { workspaceStub } from "../src/workspace/cross-project";
import { ORIGIN, signIn } from "./helpers";

const uid = (prefix: string) => `${prefix}-${crypto.randomUUID().slice(0, 8)}`;

function createWorkspaceRequest(cookie: string, body: unknown) {
  return exports.default.fetch(
    new Request(`${ORIGIN}/api/workspaces`, {
      method: "POST",
      headers: { cookie, origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
  );
}

const body = (slug: string, key = "WEB") => ({ name: "Acme", slug, firstProject: { key, name: "Web" } });

describe("workspaces", () => {
  it("create workspace → 201, listed by /api/me, creator is owner in the object", async () => {
    const user = uid("creator");
    const { cookie } = await signIn(user);
    const slug = uid("acme");
    const res = await createWorkspaceRequest(cookie, body(slug));
    expect(res.status).toBe(201);
    const { id, slug: gotSlug } = await res.json<{ id: string; slug: string }>();
    expect(gotSlug).toBe(slug);

    const me = await exports.default.fetch(new Request(`${ORIGIN}/api/me`, { headers: { cookie } }));
    const { workspaces } = await me.json<{ workspaces: { id: string; name: string; slug: string }[] }>();
    expect(workspaces).toEqual([{ id, name: "Acme", slug }]);

    const inObject = await runInDurableObject(workspaceStub(env, id), (_instance, state) => ({
      member: state.storage.sql.exec("SELECT role, name FROM members WHERE user_id = ?", user).toArray(),
      projects: state.storage.sql.exec("SELECT key, name FROM projects").toArray(),
      workspaceId: state.storage.sql.exec("SELECT value FROM meta WHERE key = 'workspace_id'").one().value,
    }));
    expect(inObject).toEqual({
      member: [{ role: "owner", name: user }],
      projects: [{ key: "WEB", name: "Web" }],
      workspaceId: id,
    });
  });

  it("duplicate slug → 409", async () => {
    const { cookie } = await signIn(uid("u"));
    const slug = uid("dup");
    expect((await createWorkspaceRequest(cookie, body(slug))).status).toBe(201);
    const again = await createWorkspaceRequest(cookie, body(slug));
    expect(again.status).toBe(409);
    const { n } = (await env.DB.prepare("SELECT COUNT(*) AS n FROM workspaces WHERE slug = ?").bind(slug).first<{ n: number }>())!;
    expect(n).toBe(1);
  });

  it("invalid project key → 400, nothing written", async () => {
    const { cookie } = await signIn(uid("u"));
    const slug = uid("badkey");
    const res = await createWorkspaceRequest(cookie, body(slug, "web"));
    expect(res.status).toBe(400);
    expect(await env.DB.prepare("SELECT 1 FROM workspaces WHERE slug = ?").bind(slug).first()).toBeNull();
  });

  it("a failed init removes the directory rows, so a retry is not a 409", async () => {
    const user = uid("u");
    const { cookie } = await signIn(user);
    const slug = uid("fail");
    // A namespace whose object's `init` throws; D1 is the real one.
    let initFor: string | null = null;
    const failingWorkspace = {
      getByName: (name: string) => ({
        init: () => {
          initFor = name;
          return Promise.reject(new Error("init failed"));
        },
      }),
    };
    const res = await app.fetch(
      new Request(`${ORIGIN}/api/workspaces`, {
        method: "POST",
        headers: { cookie, origin: ORIGIN, "content-type": "application/json" },
        body: JSON.stringify(body(slug)),
      }),
      { ...env, WORKSPACE: failingWorkspace } as unknown as Env,
    );
    expect(res.status).toBe(500);
    expect(initFor).not.toBeNull();
    expect(await env.DB.prepare("SELECT 1 FROM workspaces WHERE slug = ?").bind(slug).first()).toBeNull();
    expect(
      await env.DB.prepare("SELECT 1 FROM workspace_memberships WHERE workspace_id = ?").bind(initFor).first(),
    ).toBeNull();

    expect((await createWorkspaceRequest(cookie, body(slug))).status).toBe(201);
  });

  it("invalid body → 400", async () => {
    const { cookie } = await signIn(uid("u"));
    expect((await createWorkspaceRequest(cookie, { name: "x" })).status).toBe(400);
    expect((await createWorkspaceRequest(cookie, body("Not A Slug"))).status).toBe(400);
  });

  it("create workspace without a session → 401", async () => {
    const res = await exports.default.fetch(
      new Request(`${ORIGIN}/api/workspaces`, {
        method: "POST",
        headers: { origin: ORIGIN, "content-type": "application/json" },
        body: JSON.stringify(body(uid("anon"))),
      }),
    );
    expect(res.status).toBe(401);
  });
});
