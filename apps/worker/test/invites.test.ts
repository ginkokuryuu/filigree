// Task 2.2: invite links (create, read, accept) and the invite's bypass of the sign-up allowlist.
import { runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import type { Role } from "@filigree/domain";
import { PROTOCOL_VERSION, workspaceObjectName } from "@filigree/sync";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { workspaceStub } from "../src/workspace/cross-project";
import { REMOVED_MEMBER_HOLD_MS } from "../src/workspace/object";
import { addMember, api, countingD1, countingObjects, createWorkspace, hookedObjects, openSocket, ORIGIN, signIn } from "./helpers";
import {
  BASE,
  count,
  installProviderMock,
  oauthSignIn,
  setPendingProfile,
  startSignIn,
  usersByEmail,
  worker,
} from "./oauth-mock";

const uid = (prefix: string) => `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
const DAY = 24 * 60 * 60 * 1000;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;

const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replace(/=+$/, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
const sha256 = async (s: string) => b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s))));

type Ws = { workspaceId: string; slug: string; name: string; owner: string; ownerCookie: string };

async function setup(): Promise<Ws> {
  const owner = uid("owner");
  const { workspaceId } = await createWorkspace(owner);
  const row = (await env.DB.prepare("SELECT slug, name FROM workspaces WHERE id = ?").bind(workspaceId).first<{ slug: string; name: string }>())!;
  return { workspaceId, slug: row.slug, name: row.name, owner, ownerCookie: (await signIn(owner)).cookie };
}

type InviteRow = { id: string; role: string; used_count: number; max_uses: number | null; signups: number; expires_at: number; created_by: string };

/** An invite written straight into D1, in any state. Returns its token and id. */
async function insertInvite(
  ws: Ws,
  opts: { role?: Exclude<Role, "owner">; maxUses?: number | null; usedCount?: number; signups?: number; expiresAt?: number; revokedAt?: number } = {},
): Promise<{ token: string; id: string }> {
  const token = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const id = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO invites (id, workspace_id, token_hash, role, created_by, created_at, expires_at, used_count, max_uses, signups, revoked_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  )
    .bind(id, ws.workspaceId, await sha256(token), opts.role ?? "member", ws.owner, Date.now(), opts.expiresAt ?? Date.now() + 7 * DAY, opts.usedCount ?? 0, opts.maxUses ?? null, opts.signups ?? 0, opts.revokedAt ?? null)
    .run();
  return { token, id };
}

const inviteRow = async (id: string) => (await env.DB.prepare("SELECT * FROM invites WHERE id = ?").bind(id).first<InviteRow>())!;

const createInvite = (ws: Ws, cookie: string, body: unknown) => api("POST", `/api/w/${ws.workspaceId}/invites`, cookie, body);
const readInvite = (token: string) => api("GET", `/api/invites/${token}`);
const accept = (token: string, cookie: string | null) => api("POST", `/api/invites/${token}/accept`, cookie);

const memberRow = (ws: Ws, userId: string) =>
  runInDurableObject(workspaceStub(env, ws.workspaceId), (_i, state) =>
    state.storage.sql.exec<{ role: string; name: string }>("SELECT role, name FROM members WHERE user_id = ?", userId).toArray(),
  );
const hasD1Membership = async (ws: Ws, userId: string) =>
  (await env.DB.prepare("SELECT 1 AS x FROM workspace_memberships WHERE workspace_id = ? AND user_id = ?").bind(ws.workspaceId, userId).first()) !== null;

describe("invite links", () => {
  it("an admin or owner creates a link; only the token's hash is stored", async () => {
    const ws = await setup();
    const res = await createInvite(ws, ws.ownerCookie, { role: "member", maxUses: 3 });
    expect(res.status).toBe(201);
    const { url, id } = (await res.json()) as { url: string; id: string };
    const [origin, token] = url.split("/invite/");
    expect(origin).toBe(ORIGIN);
    expect(token).toMatch(TOKEN);
    const row = (await env.DB.prepare("SELECT * FROM invites WHERE token_hash = ?").bind(await sha256(token!)).first<InviteRow>())!;
    expect(row).toMatchObject({ id, role: "member", max_uses: 3, used_count: 0, signups: 0, created_by: ws.owner });
    expect(row.expires_at - Date.now()).toBeGreaterThan(7 * DAY - 60_000);
    expect(row.expires_at - Date.now()).toBeLessThanOrEqual(7 * DAY);
    expect(JSON.stringify(row)).not.toContain(token);

    const admin = uid("admin");
    const adminCookie = await addMember(ws.workspaceId, admin, "admin");
    const unlimited = await createInvite(ws, adminCookie, { role: "admin" });
    expect(unlimited.status).toBe(201);
    const t2 = ((await unlimited.json()) as { url: string }).url.split("/invite/")[1]!;
    expect((await env.DB.prepare("SELECT max_uses FROM invites WHERE token_hash = ?").bind(await sha256(t2)).first())!.max_uses).toBeNull();
  });

  it("member cannot create invites (403)", async () => {
    const ws = await setup();
    const memberCookie = await addMember(ws.workspaceId, uid("m"), "member");
    const viewerCookie = await addMember(ws.workspaceId, uid("v"), "viewer");
    const stranger = (await signIn(uid("stranger"))).cookie;
    expect((await createInvite(ws, memberCookie, { role: "member" })).status).toBe(403);
    expect((await createInvite(ws, viewerCookie, { role: "viewer" })).status).toBe(403);
    expect((await createInvite(ws, stranger, { role: "member" })).status).toBe(403);
    expect((await api("POST", `/api/w/${ws.workspaceId}/invites`, null, { role: "member" })).status).toBe(401);
    for (const body of [{ role: "owner" }, { role: "member", maxUses: 0 }, { role: "member", maxUses: 1.5 }, {}, null]) {
      expect((await createInvite(ws, ws.ownerCookie, body)).status, JSON.stringify(body)).toBe(400);
    }
    expect((await env.DB.prepare("SELECT count(*) AS n FROM invites WHERE workspace_id = ?").bind(ws.workspaceId).first<{ n: number }>())!.n).toBe(0);
  });

  it("GET /api/invites/:token reports valid, expired and used_up without a session", async () => {
    const ws = await setup();
    const valid = await insertInvite(ws, { role: "admin", maxUses: 2, usedCount: 1 });
    const expired = await insertInvite(ws, { expiresAt: Date.now() - 1 });
    const usedUp = await insertInvite(ws, { maxUses: 2, usedCount: 2 });
    const signupsUsedUp = await insertInvite(ws, { maxUses: 1, signups: 1 });

    const res = await readInvite(valid.token);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(await res.json()).toEqual({ workspaceName: ws.name, inviterName: ws.owner, role: "admin", status: "valid" });
    expect(await (await readInvite(expired.token)).json()).toMatchObject({ status: "expired" });
    expect(await (await readInvite(usedUp.token)).json()).toMatchObject({ status: "used_up" });
    expect(await (await readInvite(signupsUsedUp.token)).json()).toMatchObject({ status: "used_up" });
    for (const t of [b64url(crypto.getRandomValues(new Uint8Array(32))), "short", "x".repeat(44)]) {
      expect((await readInvite(t)).status).toBe(404);
    }
  });

  it("accepting an invite adds the member with its role", async () => {
    const ws = await setup();
    const { token, id } = await insertInvite(ws, { role: "viewer", maxUses: 5 });
    const ownerSock = await openSocket(ws.workspaceId, ws.ownerCookie);
    ownerSock.send({ t: "hello", v: PROTOCOL_VERSION, object: workspaceObjectName(ws.workspaceId), lastSyncId: 0 });
    await ownerSock.next((m) => m.t === "caught-up");

    const c = uid("c");
    const cCookie = (await signIn(c)).cookie;
    const res = await accept(token, cCookie);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ workspaceId: ws.workspaceId, slug: ws.slug });
    expect(await memberRow(ws, c)).toEqual([{ role: "viewer", name: c }]);
    expect(await hasD1Membership(ws, c)).toBe(true);
    expect((await inviteRow(id)).used_count).toBe(1);

    // Logged and fanned out: other clients see the new member.
    const m = await ownerSock.next((x) => x.t === "changes");
    expect(m).toMatchObject({ t: "changes", changes: [{ entity: "member", entityId: c, projectId: null, action: "insert", data: { role: "viewer" } }] });
    // And the new member can sync at once.
    const sock = await openSocket(ws.workspaceId, cCookie);
    sock.send({ t: "hello", v: PROTOCOL_VERSION, object: workspaceObjectName(ws.workspaceId), lastSyncId: 0 });
    expect((await sock.next()).t).toBe("visibility");
  });

  it("accept is idempotent", async () => {
    const ws = await setup();
    const { token, id } = await insertInvite(ws, { role: "member", maxUses: 1 });
    const c = uid("c");
    const cCookie = (await signIn(c)).cookie;
    expect((await accept(token, cCookie)).status).toBe(200);
    // Again: same answer, no second use, no second log row (the invite is used up by now).
    const again = await accept(token, cCookie);
    expect(again.status).toBe(200);
    expect(await again.json()).toEqual({ workspaceId: ws.workspaceId, slug: ws.slug });
    expect((await inviteRow(id)).used_count).toBe(1);
    const inserts = await runInDurableObject(workspaceStub(env, ws.workspaceId), (_i, state) =>
      state.storage.sql.exec("SELECT 1 FROM sync_log WHERE entity = 'member' AND entity_id = ? AND action = 'insert'", c).toArray().length,
    );
    expect(inserts).toBe(1);

    // An existing member keeps their role: an invite never changes one.
    const admin = uid("admin");
    const adminCookie = await addMember(ws.workspaceId, admin, "admin");
    const viewerInvite = await insertInvite(ws, { role: "viewer" });
    expect((await accept(viewerInvite.token, adminCookie)).status).toBe(200);
    expect(await memberRow(ws, admin)).toEqual([{ role: "admin", name: admin }]);
    expect((await inviteRow(viewerInvite.id)).used_count).toBe(0);
  });

  it("expired or used-up invite → 410", async () => {
    const ws = await setup();
    const expired = await insertInvite(ws, { expiresAt: Date.now() - 1 });
    const single = await insertInvite(ws, { maxUses: 1 });
    const [c, d] = [uid("c"), uid("d")];
    const [cCookie, dCookie] = [(await signIn(c)).cookie, (await signIn(d)).cookie];

    const r1 = await accept(expired.token, cCookie);
    expect(r1.status).toBe(410);
    expect(await r1.json()).toEqual({ error: "expired" });
    expect((await accept(single.token, cCookie)).status).toBe(200);
    const r2 = await accept(single.token, dCookie);
    expect(r2.status).toBe(410);
    expect(await r2.json()).toEqual({ error: "used_up" });
    expect(await memberRow(ws, d)).toEqual([]);
    expect(await hasD1Membership(ws, d)).toBe(false);
  });

  it("accept needs a session and a known token", async () => {
    const ws = await setup();
    const { token } = await insertInvite(ws);
    expect((await accept(token, null)).status).toBe(401);
    const cCookie = (await signIn(uid("c"))).cookie;
    expect((await accept(b64url(crypto.getRandomValues(new Uint8Array(32))), cCookie)).status).toBe(404);
    expect((await accept("not-a-token", cCookie)).status).toBe(404);
    // A cross-site POST is refused (requireSameOrigin).
    const foreign = await exports.default.fetch(
      new Request(`${ORIGIN}/api/invites/${token}/accept`, { method: "POST", headers: { cookie: cCookie, origin: "https://evil.example" } }),
    );
    expect(foreign.status).toBe(403);
  });
});

describe("invite bypass of the sign-up allowlist", () => {
  beforeAll(installProviderMock);
  const listed = worker({ ALLOWED_EMAIL_DOMAINS: "allowed.example" });
  const stateCookieValue = (cookie: string) => /__Host-filigree_oauth=([^;]*)/.exec(cookie)?.[1] ?? "";

  it("invite link lets an outsider sign up past the allowlist", async () => {
    const ws = await setup();
    const { token, id } = await insertInvite(ws, { maxUses: 3 });
    const email = `${uid("out")}@elsewhere.example`;
    const r = await oauthSignIn(listed, "google", { sub: uid("g"), email, email_verified: true }, token);
    expect(r.error).toBeNull();
    expect(r.status).toBe(302);
    expect(r.location).toBe(`/invite/${token}?signed-in=1`);
    expect(r.cookie).toContain("__Host-filigree_session=");
    expect(await usersByEmail(email)).toHaveLength(1);
    expect(await inviteRow(id)).toMatchObject({ signups: 1, used_count: 0 });
  });

  it("an invite sign-in lands on the invite page with the marker", async () => {
    const ws = await setup();
    const { token, id } = await insertInvite(ws);
    const email = `${uid("in")}@allowed.example`;
    const r = await oauthSignIn(listed, "google", { sub: uid("g"), email, email_verified: true }, token);
    expect(r.location).toBe(`/invite/${token}?signed-in=1`);
    // Admitted by the allowlist: the invite's sign-up count is untouched.
    expect((await inviteRow(id)).signups).toBe(0);
    // An expired invite still lands there (the page says it expired).
    const expired = await insertInvite(ws, { expiresAt: Date.now() - 1 });
    const again = await oauthSignIn(listed, "google", { sub: uid("g"), email: `${uid("in")}@allowed.example`, email_verified: true }, expired.token);
    expect(again.location).toBe(`/invite/${expired.token}?signed-in=1`);
  });

  it("expired or used-up invite does not bypass the allowlist", async () => {
    const ws = await setup();
    const invites = [
      await insertInvite(ws, { expiresAt: Date.now() - 1 }),
      await insertInvite(ws, { maxUses: 2, usedCount: 2 }),
      await insertInvite(ws, { maxUses: 2, signups: 2 }),
      await insertInvite(ws, { revokedAt: Date.now() }),
    ];
    for (const { token } of invites) {
      const email = `${uid("out")}@elsewhere.example`;
      const r = await oauthSignIn(listed, "google", { sub: uid("g"), email, email_verified: true }, token);
      expect(r.error).toBe("signup_not_allowed");
      expect(await usersByEmail(email)).toHaveLength(0);
    }
  });

  it("a well-formed token that names no invite neither bypasses nor redirects; a returning user's invite still lands", async () => {
    // The invite is read in the same statement as the account lookup (task invite-cpu): either side may be absent.
    const unknown = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const outsider = `${uid("out")}@elsewhere.example`;
    const refused = await oauthSignIn(listed, "google", { sub: uid("g"), email: outsider, email_verified: true }, unknown);
    expect(refused.error).toBe("signup_not_allowed");
    expect(await usersByEmail(outsider)).toHaveLength(0);
    const insider = await oauthSignIn(listed, "google", { sub: uid("g"), email: `${uid("in")}@allowed.example`, email_verified: true }, unknown);
    expect(insider.location).toBe("/?signed-in=1");

    // A returning user (rule 1) and an existing user linking a second provider (rule 2), each with a valid invite.
    const ws = await setup();
    const { token, id } = await insertInvite(ws, { maxUses: 1 });
    const email = `${uid("back")}@allowed.example`;
    const sub = uid("g");
    await oauthSignIn(listed, "google", { sub, email, email_verified: true });
    const back = await oauthSignIn(listed, "google", { sub, email, email_verified: true }, token);
    expect(back.location).toBe(`/invite/${token}?signed-in=1`);
    const linked = await oauthSignIn(listed, "github", { id: Math.floor(Math.random() * 1e9), login: uid("gh"), email, verified: true }, token);
    expect(linked.location).toBe(`/invite/${token}?signed-in=1`);
    expect(await usersByEmail(email)).toHaveLength(1);
    // Neither was a sign-up, so neither counted one.
    expect((await inviteRow(id)).signups).toBe(0);
  });

  it("a bypass sign-up still requires a verified email", async () => {
    const ws = await setup();
    const { token, id } = await insertInvite(ws);
    const email = `${uid("out")}@elsewhere.example`;
    const r = await oauthSignIn(listed, "github", { id: Math.floor(Math.random() * 1e9), login: uid("gh"), email, verified: false }, token);
    expect(r.error).toBe("email_not_verified");
    expect(await usersByEmail(email)).toHaveLength(0);
    expect((await inviteRow(id)).signups).toBe(0);
  });

  it("a single-use invite admits only one bypass sign-up", async () => {
    const ws = await setup();
    const { token, id } = await insertInvite(ws, { maxUses: 1 });
    const first = `${uid("one")}@elsewhere.example`;
    expect((await oauthSignIn(listed, "google", { sub: uid("g"), email: first, email_verified: true }, token)).status).toBe(302);
    expect((await inviteRow(id)).signups).toBe(1);
    const second = `${uid("two")}@elsewhere.example`;
    const r = await oauthSignIn(listed, "google", { sub: uid("g"), email: second, email_verified: true }, token);
    expect(r.error).toBe("signup_not_allowed");
    expect(await usersByEmail(second)).toHaveLength(0);
  });

  it("two bypass sign-ups whose reads both ran first: the later batch fails the CHECK and writes nothing", async () => {
    const ws = await setup();
    const { token, id } = await insertInvite(ws, { maxUses: 1 });
    // The other sign-up commits between this callback's read (one statement) and its write (its only batch).
    let batches = 0;
    const racing = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "batch") {
          return async (stmts: D1PreparedStatement[]) => {
            if (++batches === 1) await target.prepare("UPDATE invites SET signups = signups + 1 WHERE id = ?").bind(id).run();
            return target.batch(stmts);
          };
        }
        const value = Reflect.get(target, prop) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const [users, sessions] = [await count("user"), await count("session")];
    const email = `${uid("late")}@elsewhere.example`;
    const r = await oauthSignIn(worker({ ALLOWED_EMAIL_DOMAINS: "allowed.example", DB: racing }), "google", { sub: uid("g"), email, email_verified: true }, token);
    // The read saw a free slot; the write batch failed the CHECK.
    expect(batches).toBe(1);
    expect(r.error).toBe("signup_not_allowed");
    expect(await usersByEmail(email)).toHaveLength(0);
    expect([await count("user"), await count("session")]).toEqual([users, sessions]);
    expect((await inviteRow(id)).signups).toBe(1);
  });

  it("any other failure of the write batch is sign_in_failed, not signup_not_allowed", async () => {
    const ws = await setup();
    const { token } = await insertInvite(ws, { maxUses: 1 });
    const failing = new Proxy(env.DB, {
      get(target, prop) {
        if (prop === "batch") return async () => Promise.reject(new Error("D1_ERROR: UNIQUE constraint failed: user.email: SQLITE_CONSTRAINT"));
        const value = Reflect.get(target, prop) as unknown;
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const r = await oauthSignIn(worker({ ALLOWED_EMAIL_DOMAINS: "allowed.example", DB: failing }), "google", { sub: uid("g"), email: `${uid("x")}@elsewhere.example`, email_verified: true }, token);
    expect(r.error).toBe("sign_in_failed");
  });

  it("a malformed invite parameter is ignored", async () => {
    const ws = await setup();
    const real = await insertInvite(ws);
    for (const invite of ["https://evil.example", "../x", real.token.slice(0, 42), `${real.token}.x`]) {
      const started = await startSignIn(listed, "google", invite);
      expect(stateCookieValue(started.cookie).split("."), invite).toHaveLength(3);
    }
    const email = `${uid("in")}@allowed.example`;
    setPendingProfile({ provider: "google", profile: { sub: uid("g"), email, email_verified: true } });
    const { state, cookie } = await startSignIn(listed, "google", "../x");
    const cb = await listed(new Request(`${BASE}/api/auth/callback/google?code=test-code&state=${state}`, { headers: { cookie } }));
    expect(cb.status).toBe(302);
    expect(cb.headers.get("location")).toBe("/?signed-in=1");

    // A valid token is kept as the cookie's fourth part.
    const ok = await startSignIn(listed, "github", real.token);
    expect(stateCookieValue(ok.cookie).split(".")[3]).toBe(real.token);
  });
});

describe("invite revocation (review fix round 1)", () => {
  const createdLink = async (ws: Ws, cookie: string, body: unknown) => {
    const res = await createInvite(ws, cookie, body);
    expect(res.status).toBe(201);
    const token = ((await res.json()) as { url: string }).url.split("/invite/")[1]!;
    const row = (await env.DB.prepare("SELECT id FROM invites WHERE token_hash = ?").bind(await sha256(token)).first<{ id: string }>())!;
    return { token, id: row.id };
  };
  const revokedAt = async (id: string) =>
    (await env.DB.prepare("SELECT revoked_at FROM invites WHERE id = ?").bind(id).first<{ revoked_at: number | null }>())!.revoked_at;
  const setRole = (ws: Ws, userId: string, role: Role) =>
    workspaceStub(env, ws.workspaceId).submit(
      { userId: ws.owner, via: null },
      { id: crypto.randomUUID(), projectId: null, ops: [{ kind: "member.setRole", userId, role }] },
    ) as unknown as Promise<{ ok: boolean }>;

  it("removing an admin revokes their links, and their own link cannot readmit them", async () => {
    const ws = await setup();
    const admin = uid("admin");
    const adminCookie = await addMember(ws.workspaceId, admin, "admin");
    const own = await createdLink(ws, adminCookie, { role: "admin" });
    const ownersLink = await createdLink(ws, ws.ownerCookie, { role: "member" });

    // Kept on request: only the removed admin's own links go.
    expect((await api("DELETE", `/api/w/${ws.workspaceId}/members/${admin}?invites=keep`, ws.ownerCookie)).status).toBe(200);
    expect(await revokedAt(own.id)).not.toBeNull();
    expect(await revokedAt(ownersLink.id)).toBeNull();
    expect(await (await readInvite(own.token)).json()).toMatchObject({ status: "revoked" });

    const back = await accept(own.token, adminCookie);
    expect(back.status).toBe(410);
    expect(await back.json()).toEqual({ error: "revoked" });
    expect(await memberRow(ws, admin)).toEqual([]);
    expect(await hasD1Membership(ws, admin)).toBe(false);

    // Even with the revocation lost, the object refuses a link whose creator no longer invites.
    await env.DB.prepare("UPDATE invites SET revoked_at = NULL WHERE id = ?").bind(own.id).run();
    const again = await accept(own.token, adminCookie);
    expect(again.status).toBe(410);
    expect(await again.json()).toEqual({ error: "revoked" });
    expect(await memberRow(ws, admin)).toEqual([]);
    expect(await hasD1Membership(ws, admin)).toBe(false);
  });

  it("removing a member revokes the workspace's open invite links by default", async () => {
    const ws = await setup();
    const b = uid("b");
    const bCookie = await addMember(ws.workspaceId, b, "member");
    const open = await createdLink(ws, ws.ownerCookie, { role: "member" });
    const other = await createdLink(ws, ws.ownerCookie, { role: "viewer" });
    const expired = await insertInvite(ws, { expiresAt: Date.now() - 1 });
    const earlier = Date.now() - 60_000;
    const alreadyRevoked = await insertInvite(ws, { revokedAt: earlier });

    expect((await api("DELETE", `/api/w/${ws.workspaceId}/members/${b}`, ws.ownerCookie)).status).toBe(200);
    expect(await revokedAt(open.id)).not.toBeNull();
    expect(await revokedAt(other.id)).not.toBeNull();
    // Closed links are left as they were.
    expect(await revokedAt(expired.id)).toBeNull();
    expect(await revokedAt(alreadyRevoked.id)).toBe(earlier);

    // The removed member cannot rejoin through another admin's link.
    const back = await accept(open.token, bCookie);
    expect(back.status).toBe(410);
    expect(await back.json()).toEqual({ error: "revoked" });
    expect(await hasD1Membership(ws, b)).toBe(false);
  });

  it("removing a member keeps the other links with invites=keep", async () => {
    const ws = await setup();
    const b = uid("b");
    await addMember(ws.workspaceId, b, "member");
    const open = await createdLink(ws, ws.ownerCookie, { role: "member" });
    expect((await api("DELETE", `/api/w/${ws.workspaceId}/members/${b}?invites=keep`, ws.ownerCookie)).status).toBe(200);
    expect(await revokedAt(open.id)).toBeNull();
  });

  it("demoting an admin revokes their links; a link whose creator cannot invite, or above their role, answers 410", async () => {
    const ws = await setup();
    const admin = uid("admin");
    const adminCookie = await addMember(ws.workspaceId, admin, "admin");
    const link = await createdLink(ws, adminCookie, { role: "admin" });
    const ownersLink = await createdLink(ws, ws.ownerCookie, { role: "admin" });
    expect((await setRole(ws, admin, "member")).ok).toBe(true);
    await vi.waitFor(async () => expect(await revokedAt(link.id)).not.toBeNull(), { timeout: 3000 });
    expect(await revokedAt(ownersLink.id)).toBeNull();
    // An upgrade revokes nothing.
    const member = uid("member");
    await addMember(ws.workspaceId, member, "member");
    expect((await setRole(ws, member, "admin")).ok).toBe(true);

    // A link no revocation reached (its creator became a member some other way): refused at accept.
    const stray = await insertInvite(ws, { role: "member" });
    await env.DB.prepare("UPDATE invites SET created_by = ? WHERE id = ?").bind(admin, stray.id).run();
    const c = uid("c");
    const res = await accept(stray.token, (await signIn(c)).cookie);
    expect(res.status).toBe(410);
    expect(await res.json()).toEqual({ error: "revoked" });
    expect(await memberRow(ws, c)).toEqual([]);
    expect(await hasD1Membership(ws, c)).toBe(false);

    // An admin link whose creator is now a viewer (revocation lost): refused as above their role.
    expect((await setRole(ws, member, "viewer")).ok).toBe(true);
    const above = await insertInvite(ws, { role: "admin" });
    await env.DB.prepare("UPDATE invites SET created_by = ? WHERE id = ?").bind(member, above.id).run();
    const d = uid("d");
    expect((await accept(above.token, (await signIn(d)).cookie)).status).toBe(410);
    expect(await memberRow(ws, d)).toEqual([]);
  });

  it("owners and admins list active links and revoke one; members cannot", async () => {
    const ws = await setup();
    const memberCookie = await addMember(ws.workspaceId, uid("m"), "member");
    const a = await createdLink(ws, ws.ownerCookie, { role: "member", maxUses: 3 });
    const b = await createdLink(ws, ws.ownerCookie, { role: "viewer" });
    await insertInvite(ws, { expiresAt: Date.now() - 1 });
    await insertInvite(ws, { maxUses: 1, usedCount: 1 });

    const list = await api("GET", `/api/w/${ws.workspaceId}/invites`, ws.ownerCookie);
    expect(list.status).toBe(200);
    const body = (await list.json()) as { invites: Record<string, unknown>[] };
    expect(body.invites.map((i) => i.id).sort()).toEqual([a.id, b.id].sort());
    expect(body.invites.find((i) => i.id === a.id)).toMatchObject({ role: "member", createdByName: ws.owner, usedCount: 0, maxUses: 3 });
    const text = JSON.stringify(body);
    expect(text).not.toContain(a.token);
    expect(text).not.toContain(await sha256(a.token));
    expect(text).not.toMatch(/token|hash|@/i);

    expect((await api("GET", `/api/w/${ws.workspaceId}/invites`, memberCookie)).status).toBe(403);
    expect((await api("DELETE", `/api/w/${ws.workspaceId}/invites/${a.id}`, memberCookie)).status).toBe(403);
    expect(await revokedAt(a.id)).toBeNull();

    // Same-origin only, as every mutating route.
    const foreign = await exports.default.fetch(
      new Request(`${ORIGIN}/api/w/${ws.workspaceId}/invites/${a.id}`, { method: "DELETE", headers: { cookie: ws.ownerCookie, origin: "https://evil.example" } }),
    );
    expect(foreign.status).toBe(403);
    expect(await revokedAt(a.id)).toBeNull();

    expect((await api("DELETE", `/api/w/${ws.workspaceId}/invites/${a.id}`, ws.ownerCookie)).status).toBe(200);
    expect(await revokedAt(a.id)).not.toBeNull();
    const after = (await (await api("GET", `/api/w/${ws.workspaceId}/invites`, ws.ownerCookie)).json()) as { invites: { id: string }[] };
    expect(after.invites.map((i) => i.id)).toEqual([b.id]);

    const res = await accept(a.token, (await signIn(uid("c"))).cookie);
    expect(res.status).toBe(410);
    expect(await res.json()).toEqual({ error: "revoked" });

    // Unknown ids, and another workspace's invite, are 404.
    expect((await api("DELETE", `/api/w/${ws.workspaceId}/invites/${crypto.randomUUID()}`, ws.ownerCookie)).status).toBe(404);
    const other = await setup();
    const theirs = await createdLink(other, other.ownerCookie, { role: "member" });
    expect((await api("DELETE", `/api/w/${ws.workspaceId}/invites/${theirs.id}`, ws.ownerCookie)).status).toBe(404);
    expect(await revokedAt(theirs.id)).toBeNull();
  });

  it("the invite page never gets the inviter's email", async () => {
    const ws = await setup();
    await env.DB.prepare("UPDATE user SET name = NULL WHERE id = ?").bind(ws.owner).run();
    const { token } = await insertInvite(ws);
    const body = (await (await readInvite(token)).json()) as Record<string, unknown>;
    expect(body.inviterName).toBeNull();
    expect(JSON.stringify(body)).not.toContain("@");
  });

  it("accept makes one D1 read, one object RPC and one D1 write batch", async () => {
    // The CPU fix (task invite-cpu): the session, the invite and the D1 membership are one read.
    const ws = await setup();
    const { token } = await insertInvite(ws, { role: "member" });
    const c = uid("c");
    const cookie = (await signIn(c)).cookie;
    const d1 = countingD1(env.DB);
    const objects = countingObjects(env.WORKSPACE);
    const handler = worker({ DB: d1.db, WORKSPACE: objects.ns });
    const post = () => handler(new Request(`${ORIGIN}/api/invites/${token}/accept`, { method: "POST", headers: { cookie, origin: ORIGIN } }));

    const res = await post();
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ workspaceId: ws.workspaceId, slug: ws.slug });
    expect(d1.shape()).toEqual(["read", "write:batch"]);
    expect(d1.calls[0]).toMatchObject({ kind: "first" });
    expect(objects.rpcs).toEqual(["addMember"]);
    expect(await memberRow(ws, c)).toEqual([{ role: "member", name: c }]);

    // Again, already a member: the read and the (idempotent) addMember, nothing written.
    d1.reset();
    objects.rpcs.splice(0);
    expect((await post()).status).toBe(200);
    expect(d1.shape()).toEqual(["read"]);
    expect(objects.rpcs).toEqual(["addMember"]);
  });

  it("accept: no valid session is 401 before anything about the token; a valid session with an unknown token is 404", async () => {
    const ws = await setup();
    const { token } = await insertInvite(ws);
    const c = uid("c");
    const cookie = (await signIn(c)).cookie;
    await env.DB.prepare("UPDATE session SET expires_at = ? WHERE user_id = ?").bind(Date.now() - 1, c).run();
    expect((await accept(token, cookie)).status).toBe(401);
    expect(await memberRow(ws, c)).toEqual([]);
    // A malformed session cookie is a 401 before any query; a well-formed but unknown one too.
    expect((await accept(token, "__Host-filigree_session=x")).status).toBe(401);
    const unknownSession = `__Host-filigree_session=${b64url(crypto.getRandomValues(new Uint8Array(32)))}`;
    expect((await accept(token, unknownSession)).status).toBe(401);
    // The session is checked before the token's shape, as `requireSession` did: 401, not 404, for a bad token too.
    expect((await accept("not-a-token", unknownSession)).status).toBe(401);
    expect((await accept("not-a-token", cookie)).status).toBe(401);
    // A valid session does not stand for a token: an unknown or malformed one is 404.
    const valid = (await signIn(uid("d"))).cookie;
    expect((await accept(b64url(crypto.getRandomValues(new Uint8Array(32))), valid)).status).toBe(404);
    expect((await accept("not-a-token", valid)).status).toBe(404);
  });

  it("accept repairs a member the object lost while the D1 row stayed", async () => {
    const ws = await setup();
    const c = uid("c");
    const cookie = (await signIn(c)).cookie;
    await env.DB.prepare("INSERT INTO workspace_memberships (workspace_id, user_id) VALUES (?, ?)").bind(ws.workspaceId, c).run();
    const { token } = await insertInvite(ws, { role: "member" });
    const res = await accept(token, cookie);
    expect(res.status).toBe(200);
    expect(await memberRow(ws, c)).toEqual([{ role: "member", name: c }]);
  });
});


describe("an accept racing a removal (final review A-I1)", () => {
  const link = async (ws: Ws) => insertInvite(ws, { role: "member" });
  /** Accept through a Worker whose `addMember` waits for `removal` first: the accept's D1 read came before the removal. */
  const acceptAfterRemoval = async (token: string, cookie: string, removal: () => Promise<Response>) => {
    let removed: Response | null = null;
    const ns = hookedObjects(env.WORKSPACE, { addMember: async () => (removed = await removal()) });
    const res = await worker({ WORKSPACE: ns })(new Request(`${ORIGIN}/api/invites/${token}/accept`, { method: "POST", headers: { cookie, origin: ORIGIN } }));
    expect(removed, "the removal ran").not.toBeNull();
    expect(removed!.status).toBe(200);
    return res;
  };
  const tombstone = (ws: Ws, userId: string) =>
    runInDurableObject(workspaceStub(env, ws.workspaceId), (_i, state) =>
      state.storage.sql.exec<{ removed_at: number }>("SELECT removed_at FROM removed_members WHERE user_id = ?", userId).toArray(),
    );

  it("a member who read the directory before their removal is not put back (links revoked by default)", async () => {
    const ws = await setup();
    const x = uid("x");
    const cookie = await addMember(ws.workspaceId, x, "member");
    const { token } = await link(ws);
    const res = await acceptAfterRemoval(token, cookie, () => api("DELETE", `/api/w/${ws.workspaceId}/members/${x}`, ws.ownerCookie));
    expect(res.status).toBe(410);
    expect(await res.json()).toEqual({ error: "revoked" });
    expect(await memberRow(ws, x)).toEqual([]);
    expect(await hasD1Membership(ws, x)).toBe(false);
    expect(await tombstone(ws, x)).toHaveLength(1);
  });

  it("with invites=keep the still-valid link lets them back in, and the directory and the object agree", async () => {
    const ws = await setup();
    const x = uid("x");
    const cookie = await addMember(ws.workspaceId, x, "member");
    const { token, id } = await link(ws);
    const res = await acceptAfterRemoval(token, cookie, () => api("DELETE", `/api/w/${ws.workspaceId}/members/${x}?invites=keep`, ws.ownerCookie));
    expect(res.status).toBe(200);
    expect(await memberRow(ws, x)).toEqual([{ role: "member", name: x }]);
    expect(await hasD1Membership(ws, x)).toBe(true);
    expect(await tombstone(ws, x)).toEqual([]); // let back in: the tombstone goes
    expect((await inviteRow(id)).used_count).toBe(1); // a new join through the link: one use
  });

  it("a link revoked after the removal: nobody is let in, even though the accept read it as valid", async () => {
    const ws = await setup();
    const x = uid("x");
    const cookie = await addMember(ws.workspaceId, x, "member");
    const { token, id } = await link(ws);
    const res = await acceptAfterRemoval(token, cookie, async () => {
      const removed = await api("DELETE", `/api/w/${ws.workspaceId}/members/${x}?invites=keep`, ws.ownerCookie);
      await env.DB.prepare("UPDATE invites SET revoked_at = ? WHERE id = ?").bind(Date.now(), id).run();
      return removed;
    });
    expect(res.status).toBe(410);
    expect(await memberRow(ws, x)).toEqual([]);
    expect(await hasD1Membership(ws, x)).toBe(false);
    expect((await inviteRow(id)).used_count).toBe(0);
  });

  it("the write batch re-checks the link: revoked between the read and the write, it admits nobody, and the object's join is taken back", async () => {
    const ws = await setup();
    const c = uid("c");
    const cookie = (await signIn(c)).cookie;
    const { token, id } = await link(ws);
    const ns = hookedObjects(env.WORKSPACE, {
      addMember: () => env.DB.prepare("UPDATE invites SET revoked_at = ? WHERE id = ?").bind(Date.now(), id).run(),
    });
    const res = await worker({ WORKSPACE: ns })(new Request(`${ORIGIN}/api/invites/${token}/accept`, { method: "POST", headers: { cookie, origin: ORIGIN } }));
    expect(res.status).toBe(410);
    expect(await res.json()).toEqual({ error: "revoked" });
    expect(await hasD1Membership(ws, c)).toBe(false);
    expect((await inviteRow(id)).used_count).toBe(0);
    // No member is left in the object only (coordinator ruling): the join is undone with member.remove's removal,
    // logged as an insert then a delete, so every client that saw the join sees it end.
    expect(await memberRow(ws, c)).toEqual([]);
    const logged = await runInDurableObject(workspaceStub(env, ws.workspaceId), (_i, state) =>
      state.storage.sql.exec<{ action: string }>("SELECT action FROM sync_log WHERE entity = 'member' AND entity_id = ? ORDER BY sync_id", c).toArray(),
    );
    expect(logged.map((r) => r.action)).toEqual(["insert", "delete"]);
  });

  it("a member the object already held is not taken out when the write finds the link closed", async () => {
    const ws = await setup();
    const c = uid("c");
    const cookie = (await signIn(c)).cookie;
    // In the object only (not in the directory), as a lost D1 write would leave them; the accept would repair it.
    await runInDurableObject(workspaceStub(env, ws.workspaceId), (_i, state) =>
      state.storage.sql.exec("INSERT INTO members (user_id, role, name, image, joined_at) VALUES (?, 'member', ?, NULL, 0)", c, c),
    );
    const { token, id } = await link(ws);
    const ns = hookedObjects(env.WORKSPACE, {
      addMember: () => env.DB.prepare("UPDATE invites SET revoked_at = ? WHERE id = ?").bind(Date.now(), id).run(),
    });
    const res = await worker({ WORKSPACE: ns })(new Request(`${ORIGIN}/api/invites/${token}/accept`, { method: "POST", headers: { cookie, origin: ORIGIN } }));
    expect(res.status).toBe(410);
    expect(await memberRow(ws, c)).toEqual([{ role: "member", name: c }]);
  });

  it("addMember refuses a user removed less than REMOVED_MEMBER_HOLD_MS ago unless the add confirms a newer D1 membership", async () => {
    const ws = await setup();
    const x = uid("x");
    await addMember(ws.workspaceId, x, "member");
    expect((await api("DELETE", `/api/w/${ws.workspaceId}/members/${x}?invites=keep`, ws.ownerCookie)).status).toBe(200);
    const stub = workspaceStub(env, ws.workspaceId);
    const profile = { userId: x, name: x, image: null, role: "member" as const, invitedBy: ws.owner };
    const refused = await stub.addMember(profile);
    expect(refused).toMatchObject({ added: false, refused: true });
    const removedAt = refused.removedAt!;
    expect(removedAt).toBeGreaterThan(0);
    // A confirmation older than the removal is no confirmation.
    expect(await stub.addMember({ ...profile, confirmedAfter: removedAt - 1 })).toMatchObject({ refused: true, removedAt });
    // Past the hold, the removal's own D1 delete and link revocation stand alone.
    await runInDurableObject(stub, (_i, state) =>
      state.storage.sql.exec("UPDATE removed_members SET removed_at = ? WHERE user_id = ?", Date.now() - REMOVED_MEMBER_HOLD_MS - 1, x),
    );
    expect(await stub.addMember(profile)).toEqual({ added: true, refused: false });
    expect(await tombstone(ws, x)).toEqual([]);
  });

  it("addMember with a confirmation at or after the removal adds the member", async () => {
    const ws = await setup();
    const x = uid("x");
    await addMember(ws.workspaceId, x, "member");
    expect((await api("DELETE", `/api/w/${ws.workspaceId}/members/${x}`, ws.ownerCookie)).status).toBe(200);
    const stub = workspaceStub(env, ws.workspaceId);
    const profile = { userId: x, name: x, image: null, role: "member" as const, invitedBy: ws.owner };
    const { removedAt } = await stub.addMember(profile);
    expect(await stub.addMember({ ...profile, confirmedAfter: removedAt! })).toEqual({ added: true, refused: false });
    expect(await memberRow(ws, x)).toEqual([{ role: "member", name: x }]);
  });
});
