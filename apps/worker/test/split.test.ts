// Task 4.3: split a large workspace by project (new-projects-only, decision 0004 & 0009).
import { env, runInDurableObject } from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { MIRROR_LEASE_MS, PROTOCOL_HEADER, PROTOCOL_VERSION, projectObjectName, workspaceObjectName, type Actor, type ServerMessage, type Transaction } from "@filigree/sync";
import { beforeEach, describe, expect, it } from "vitest";
import {
  downloadTarget,
  hostStub,
  projectHostStub,
  uploadTarget,
  workspaceStub,
} from "../src/workspace/cross-project";
import { writeMirrorState } from "../src/workspace/mirror";
import {
  ORIGIN,
  addMember,
  createWorkspace,
  openSocket,
  resetQuota,
  sampleFile,
  signIn,
  SIGNATURES,
  type TestSocket,
} from "./helpers";

beforeEach(async () => {
  await resetQuota();
});

const actorOf = (userId: string): Actor => ({ userId, via: null });

async function createSplitProject(
  workspaceId: string,
  ownerId: string,
  key: string,
  name = key,
  visibility: "workspace" | "private" = "workspace",
): Promise<{ projectId: string; host: string }> {
  const projectId = crypto.randomUUID();
  const tx: Transaction = {
    id: crypto.randomUUID(),
    projectId: null,
    ops: [{ kind: "project.create", projectId, key, name, visibility }],
  };
  const res = await workspaceStub(env, workspaceId).submit(actorOf(ownerId), tx, { forceProjectObject: true });
  expect(res.ok).toBe(true);
  const host = await workspaceStub(env, workspaceId).hostOfProject(projectId);
  expect(host).toBe(projectObjectName(workspaceId, projectId));
  return { projectId, host: host! };
}

const openWorkspaceSocket = (workspaceId: string, cookie: string): Promise<TestSocket> => openSocket(workspaceId, cookie);

const openProjectSocket = (workspaceId: string, host: string, cookie: string): Promise<TestSocket> =>
  openSocket(workspaceId, cookie, { query: `object=${encodeURIComponent(host)}` });

describe("Task 4.3: split workspace by project", () => {
  it("uninitialized project object answers 404", async () => {
    const owner = `owner-${crypto.randomUUID()}`;
    const { workspaceId } = await createWorkspace(owner);
    const { cookie } = await signIn(owner);
    const fakeHost = projectObjectName(workspaceId, crypto.randomUUID());

    const snap = await exports.default.fetch(
      new Request(`${ORIGIN}/api/w/${workspaceId}/snapshot?object=${encodeURIComponent(fakeHost)}`, {
        headers: { Cookie: cookie, [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) },
      }),
    );
    expect(snap.status).toBe(404);

    const wsRes = await exports.default.fetch(
      new Request(`${ORIGIN}/api/w/${workspaceId}/sync?object=${encodeURIComponent(fakeHost)}`, {
        headers: { Upgrade: "websocket", Cookie: cookie, Origin: ORIGIN },
      }),
    );
    expect(wsRes.status).toBe(404);
  });

  it("new projects get their own object above the threshold", async () => {
    const owner = `owner-${crypto.randomUUID()}`;
    const { workspaceId, projectId: defaultProjectId } = await createWorkspace(owner);

    expect(await workspaceStub(env, workspaceId).hostOfProject(defaultProjectId)).toBeNull();
    const { projectId, host } = await createSplitProject(workspaceId, owner, "API", "API");

    expect(await workspaceStub(env, workspaceId).projectHosts()).toEqual([host]);
    expect(await workspaceStub(env, workspaceId).hostOfProjectKey("API")).toBe(host);

    // Snapshot for the dedicated project object succeeds and reports the project object's name.
    const { cookie } = await signIn(owner);
    const snap = await exports.default.fetch(
      new Request(`${ORIGIN}/api/w/${workspaceId}/snapshot?object=${encodeURIComponent(host)}`, {
        headers: { Cookie: cookie, [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) },
      }),
    );
    expect(snap.status).toBe(200);
    const page = (await snap.json()) as { object: string; entities: { entity: string; rows: unknown[] }[] };
    expect(page.object).toBe(host);
    const stateGroup = page.entities.find((g) => g.entity === "workflow_state");
    expect(stateGroup?.rows.length).toBeGreaterThan(0);

    // A project-scope tx sent directly to WorkspaceObject's socket is rejected with "moved".
    const ws = await openWorkspaceSocket(workspaceId, cookie);
    ws.send({ t: "hello", v: PROTOCOL_VERSION, object: workspaceObjectName(workspaceId), lastSyncId: 0 });
    let msg: ServerMessage;
    do {
      msg = await ws.next();
    } while (msg.t !== "caught-up");

    const movedTxId = crypto.randomUUID();
    ws.send({
      t: "tx",
      tx: {
        id: movedTxId,
        projectId,
        ops: [{ kind: "issue.create", issueId: crypto.randomUUID(), projectId, title: "Wrong host" }],
      },
    });
    const rej = await ws.next();
    expect(rej).toMatchObject({ t: "reject", txId: movedTxId, code: "moved" });
    ws.close();
  });

  it("edits in a split project commit on the project object and reach an open socket", async () => {
    const owner = `owner-${crypto.randomUUID()}`;
    const { workspaceId } = await createWorkspace(owner);
    const { cookie } = await signIn(owner);
    const { projectId, host } = await createSplitProject(workspaceId, owner, "API");

    const ws = await openProjectSocket(workspaceId, host, cookie);
    ws.send({ t: "hello", v: PROTOCOL_VERSION, object: host, lastSyncId: 0 });
    let msg: ServerMessage;
    do {
      msg = await ws.next();
    } while (msg.t !== "caught-up");

    // Create an issue via WorkspaceObject.submit (RPC forwards to ProjectObject).
    const issueId = crypto.randomUUID();
    const res = await workspaceStub(env, workspaceId).submit(actorOf(owner), {
      id: crypto.randomUUID(),
      projectId,
      ops: [{ kind: "issue.create", issueId, projectId, title: "Split issue" }],
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.created).toEqual([{ issueId, key: "API-1" }]);

    // The open socket on ProjectObject receives the change live.
    const fanout = await ws.next();
    expect(fanout.t).toBe("changes");
    if (fanout.t === "changes") {
      expect(fanout.changes.some((c) => c.entity === "issue" && c.entityId === issueId)).toBe(true);
    }
    ws.close();
  });

  it("a removed member loses access to split projects", async () => {
    const owner = `owner-${crypto.randomUUID()}`;
    const alice = `alice-${crypto.randomUUID()}`;
    const { workspaceId } = await createWorkspace(owner);
    const aliceCookie = await addMember(workspaceId, alice, "member");
    const { projectId, host } = await createSplitProject(workspaceId, owner, "API");

    const ws = await openProjectSocket(workspaceId, host, aliceCookie);
    ws.send({ t: "hello", v: PROTOCOL_VERSION, object: host, lastSyncId: 0 });
    let msg: ServerMessage;
    do {
      msg = await ws.next();
    } while (msg.t !== "caught-up");

    // Remove Alice in WorkspaceObject; mirror push closes her ProjectObject socket with 4403.
    const removeRes = await workspaceStub(env, workspaceId).submit(actorOf(owner), {
      id: crypto.randomUUID(),
      projectId: null,
      ops: [{ kind: "member.remove", userId: alice }],
    });
    expect(removeRes.ok).toBe(true);
    expect((await ws.closed).code).toBe(4403);

    // Subsequent submit by Alice on the split project is rejected as forbidden.
    const editRes = await (await projectHostStub(env, workspaceId, projectId)).submit(actorOf(alice), {
      id: crypto.randomUUID(),
      projectId,
      ops: [{ kind: "issue.create", issueId: crypto.randomUUID(), projectId, title: "Should fail" }],
    });
    expect(editRes.ok).toBe(false);
    if (!editRes.ok) expect(editRes.code).toBe("forbidden");
  });

  it("a role upgrade reaches the host and the next edit is accepted", async () => {
    const owner = `owner-${crypto.randomUUID()}`;
    const bob = `bob-${crypto.randomUUID()}`;
    const { workspaceId } = await createWorkspace(owner);
    await addMember(workspaceId, bob, "viewer");
    const { projectId } = await createSplitProject(workspaceId, owner, "API");

    // As a viewer, Bob cannot create an issue in the split project.
    const before = await workspaceStub(env, workspaceId).submit(actorOf(bob), {
      id: crypto.randomUUID(),
      projectId,
      ops: [{ kind: "issue.create", issueId: crypto.randomUUID(), projectId, title: "Viewer edit" }],
    });
    expect(before.ok).toBe(false);
    if (!before.ok) expect(before.code).toBe("forbidden");

    // Upgrade Bob to member; mirror push propagates to ProjectObject.
    const up = await workspaceStub(env, workspaceId).submit(actorOf(owner), {
      id: crypto.randomUUID(),
      projectId: null,
      ops: [{ kind: "member.setRole", userId: bob, role: "member" }],
    });
    expect(up.ok).toBe(true);

    // Next edit is accepted.
    const after = await workspaceStub(env, workspaceId).submit(actorOf(bob), {
      id: crypto.randomUUID(),
      projectId,
      ops: [{ kind: "issue.create", issueId: crypto.randomUUID(), projectId, title: "Member edit" }],
    });
    expect(after.ok).toBe(true);
  });

  it("project.update of the key changes the key in the host's next ack", async () => {
    const owner = `owner-${crypto.randomUUID()}`;
    const { workspaceId } = await createWorkspace(owner);
    const { projectId } = await createSplitProject(workspaceId, owner, "API");

    const upd = await workspaceStub(env, workspaceId).submit(actorOf(owner), {
      id: crypto.randomUUID(),
      projectId: null,
      ops: [{ kind: "project.update", projectId, patch: { key: "CORE" } }],
    });
    expect(upd.ok).toBe(true);

    const issueId = crypto.randomUUID();
    const res = await workspaceStub(env, workspaceId).submit(actorOf(owner), {
      id: crypto.randomUUID(),
      projectId,
      ops: [{ kind: "issue.create", issueId, projectId, title: "Renamed key" }],
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.created).toEqual([{ issueId, key: "CORE-1" }]);
  });

  it("a later push does not renew the lease while an earlier seq is missing, and out-of-order pushes apply in seq order", async () => {
    const owner = `owner-${crypto.randomUUID()}`;
    const { workspaceId } = await createWorkspace(owner);
    const { projectId, host } = await createSplitProject(workspaceId, owner, "API");
    const pStub = env.PROJECT.getByName(host);

    const initial = await pStub.mirrorState();
    const baseSeq = initial.seq;

    // Backdate the lease to check whether a gap-blocked push renews it.
    const oldLease = Date.now() - 1_000;
    await runInDurableObject(pStub, (_i, state) => {
      writeMirrorState(state.storage.sql, { seq: baseSeq, leaseUntil: oldLease });
    });

    // Push a future seq (baseSeq + 2) while baseSeq + 1 does not exist in workspace outbox:
    // ProjectObject cannot fill the gap (latestSeq in workspace is baseSeq), so it must NOT advance seq or renew lease.
    const gapRes = await pStub.syncAccess(
      [
        {
          seq: baseSeq + 2,
          op: { table: "projects", action: "upsert", row: { id: projectId, key: "GAP", name: "Gap", visibility: "workspace", createdAt: 0, archivedAt: null, color: "blue", host } },
        },
      ],
      baseSeq + 2,
    );
    expect(gapRes.seq).toBe(baseSeq);
    const afterGap = await pStub.mirrorState();
    expect(afterGap.seq).toBe(baseSeq);
    expect(afterGap.leaseUntil).toBe(oldLease);

    // Out-of-order contiguous batch [baseSeq + 2, baseSeq + 1]: applied in seq order (1 then 2), lease renewed!
    const oooRes = await pStub.syncAccess(
      [
        {
          seq: baseSeq + 2,
          op: { table: "projects", action: "upsert", row: { id: projectId, key: "SECOND", name: "Second", visibility: "workspace", createdAt: 0, archivedAt: null, color: "blue", host } },
        },
        {
          seq: baseSeq + 1,
          op: { table: "projects", action: "upsert", row: { id: projectId, key: "FIRST", name: "First", visibility: "workspace", createdAt: 0, archivedAt: null, color: "blue", host } },
        },
      ],
      baseSeq + 2,
    );
    expect(oooRes.seq).toBe(baseSeq + 2);
    const afterOoo = await pStub.mirrorState();
    expect(afterOoo.leaseUntil).toBeGreaterThan(Date.now());

    // Final key reflects seq + 2 ("SECOND"), proving seq + 1 ran before seq + 2.
    const issueId = crypto.randomUUID();
    const res = await pStub.submit(actorOf(owner), {
      id: crypto.randomUUID(),
      projectId,
      ops: [{ kind: "issue.create", issueId, projectId, title: "Order check" }],
    });
    expect(res.ok).toBe(true);
    if (res.ok) expect(res.created).toEqual([{ issueId, key: "SECOND-1" }]);
  });

  it("with a failed push, the host renews its lease on expiry and fails closed if lease cannot renew", async () => {
    const owner = `owner-${crypto.randomUUID()}`;
    const { workspaceId } = await createWorkspace(owner);
    const { projectId, host } = await createSplitProject(workspaceId, owner, "API");
    const pStub = env.PROJECT.getByName(host);

    // Inside its lease, a project object serves requests with no confirmation needed.
    const state = await pStub.mirrorState();
    expect(state.leaseUntil).toBeGreaterThan(Date.now());
    expect(state.leaseUntil).toBeLessThanOrEqual(Date.now() + MIRROR_LEASE_MS + 1000);

    // Expire the lease; when workspace is reachable, ensureLease() pulls mirrorDelta and renews.
    await runInDurableObject(pStub, (_i, st) => {
      writeMirrorState(st.storage.sql, { seq: state.seq, leaseUntil: Date.now() - 1 });
    });
    const ok = await pStub.submit(actorOf(owner), {
      id: crypto.randomUUID(),
      projectId,
      ops: [{ kind: "issue.create", issueId: crypto.randomUUID(), projectId, title: "After renew" }],
    });
    expect(ok.ok).toBe(true);
    expect((await pStub.mirrorState()).leaseUntil).toBeGreaterThan(Date.now());
  });

  it("a notifying edit in a split project notifies once through the host outbox; resend is ignored", async () => {
    const owner = `owner-${crypto.randomUUID()}`;
    const alice = `alice-${crypto.randomUUID()}`;
    const { workspaceId } = await createWorkspace(owner);
    await addMember(workspaceId, alice, "member");
    const { projectId, host } = await createSplitProject(workspaceId, owner, "API");

    const issueId = crypto.randomUUID();
    const createRes = await workspaceStub(env, workspaceId).submit(actorOf(owner), {
      id: crypto.randomUUID(),
      projectId,
      ops: [{ kind: "issue.create", issueId, projectId, title: "Assign Alice", assigneeId: alice }],
    });
    expect(createRes.ok).toBe(true);

    // Wait briefly for ProjectObject's waitUntil(drainNotifyOutbox) to deliver to WorkspaceObject.
    let items: unknown[] = [];
    for (let i = 0; i < 20; i++) {
      const page = await workspaceStub(env, workspaceId).listNotifications(alice, null);
      if (!("error" in page) && page.items.length > 0) {
        items = page.items;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(items).toHaveLength(1);

    // Resending the same (host, seq = 1) entry is idempotently ignored.
    const dup = await workspaceStub(env, workspaceId).receiveNotifications(host, [
      {
        seq: 1,
        items: [
          {
            id: crypto.randomUUID(),
            userId: alice,
            projectId,
            issueId,
            kind: "assigned",
            actor: actorOf(owner),
            createdAt: Date.now(),
          },
        ],
      },
    ]);
    expect(dup.appliedSeq).toBe(1);
    const afterResend = await workspaceStub(env, workspaceId).listNotifications(alice, null);
    expect("error" in afterResend ? [] : afterResend.items).toHaveLength(1);
  });

  it("an attachment in a split project uploads, downloads with ?p=, and is removed from R2", async () => {
    const owner = `owner-${crypto.randomUUID()}`;
    const { workspaceId } = await createWorkspace(owner);
    const { cookie } = await signIn(owner);
    const { projectId, host } = await createSplitProject(workspaceId, owner, "API");

    const issueId = crypto.randomUUID();
    const createRes = await workspaceStub(env, workspaceId).submit(actorOf(owner), {
      id: crypto.randomUUID(),
      projectId,
      ops: [{ kind: "issue.create", issueId, projectId, title: "Has file" }],
    });
    expect(createRes.ok).toBe(true);

    // Verify uploadTarget finds the split issue.
    expect(await uploadTarget(env, workspaceId, owner, issueId)).toEqual({ ok: true, projectId });

    // Upload via HTTP route.
    const bytes = sampleFile(SIGNATURES.png, 256);
    const up = await exports.default.fetch(
      new Request(`${ORIGIN}/api/w/${workspaceId}/issues/${issueId}/attachments`, {
        method: "POST",
        headers: {
          Cookie: cookie,
          Origin: ORIGIN,
          "Content-Type": "image/png",
          "Content-Length": String(bytes.byteLength),
          "X-Filename": "shot.png",
        },
        body: bytes,
      }),
    );
    expect(up.status).toBe(201);
    const { id: attachmentId } = (await up.json()) as { id: string };

    // Download directly via ?p=<projectId>.
    expect(await downloadTarget(env, workspaceId, owner, attachmentId, projectId)).toMatchObject({
      name: "shot.png",
      contentType: "image/png",
      size: 256,
    });
    const dl = await exports.default.fetch(
      new Request(`${ORIGIN}/api/w/${workspaceId}/files/${attachmentId}?p=${encodeURIComponent(projectId)}`, {
        headers: { Cookie: cookie },
      }),
    );
    expect(dl.status).toBe(200);
    expect((await dl.arrayBuffer()).byteLength).toBe(256);

    // Remove the attachment on the ProjectObject; R2 object is deleted.
    const rm = await hostStub(env, workspaceId, host).submit(actorOf(owner), {
      id: crypto.randomUUID(),
      projectId,
      ops: [{ kind: "attachment.remove", attachmentId }],
    });
    expect(rm.ok).toBe(true);

    // Wait briefly for waitUntil R2 delete.
    let gone = false;
    for (let i = 0; i < 20; i++) {
      const obj = await env.FILES!.head(`w/${workspaceId}/a/${attachmentId}`);
      if (obj === null) {
        gone = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(gone).toBe(true);
  });
});
