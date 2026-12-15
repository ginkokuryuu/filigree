// Task 3.10: the MCP server at /mcp. Most tests call the `/mcp` handler directly with the props the OAuth provider
// would put on the request (`ctx.props`), so they need no sign-in; the first test goes through the provider with a
// real token, end to end. Every tool re-checks the user at call time: a grant is a snapshot, and a viewer may approve
// write and delete on the consent page.
import { createExecutionContext, evictDurableObject, runInDurableObject, waitOnExecutionContext } from "cloudflare:test";
import { env } from "cloudflare:workers";
import {
  HTTP_ONLY_OPS,
  ISSUE_INDEXED_MAX_BYTES,
  ISSUE_MOVE_BASE,
  ISSUE_MOVE_MAX_BYTES,
  ISSUE_MOVE_MAX_CHILDREN,
  ISSUE_MOVE_PER_CHILD,
  PROTOCOL_VERSION,
  TX_MAX_BYTES,
  TX_MAX_CREATES,
  TX_MAX_INDEXED_BYTES_SEVERAL,
  TX_MAX_OPS,
  type Actor,
  type Op,
  type Transaction,
} from "@filigree/sync";
import { ISSUE_TEXT_MAX_BYTES, issueTextTooLong } from "@filigree/domain";
import { McpServer } from "@modelcontextprotocol/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index";
import type { Env } from "../src/env";
import { AGENT_DELETES_PER_MINUTE, AGENT_WRITES_PER_MINUTE, CHARGE_MAX, uuidv7Prefix } from "../src/mcp/rate-limit";
import { ToolError } from "../src/mcp/scope";
import { createFiligreeMcpHandler, TOOLS, warmMessagePath } from "../src/mcp/server";
import { assertDeclared, buildTransaction, chunkOps, type ToolContext } from "../src/mcp/tools/common";
import type { AgentProps, Scope } from "../src/oauth/grants";
import { FTS_BACKFILL_KEY } from "../src/workspace/fts-backfill";
import { app } from "../src/app";
import { addIssues, addMember, addProject, api, createWorkspace, hookedObjects, okSubmit, openSocket, resetQuota, signIn, submit, type Stub } from "./helpers";
import { mcpRequest, readAnswer, toolAnswer, type JsonRpcAnswer, type ToolAnswer } from "./mcp-client";
import { installProviderMock } from "./oauth-mock";
import { workspaceStub } from "../src/workspace/cross-project";

const BASE = "https://filigree.test";
const CLIENT = "Claude Code";
const uid = (prefix: string) => `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
const ALL: Scope[] = ["read", "write", "delete"];

const handler = createFiligreeMcpHandler(BASE);

/** An ExecutionContext as the provider hands it to /mcp: the token's props on `ctx.props`. */
const agentCtx = (props: AgentProps) => ({ props, waitUntil: () => {}, passThroughOnException: () => {} }) as unknown as ExecutionContext;

async function rpc(props: AgentProps, method: string, params: Record<string, unknown> = {}): Promise<JsonRpcAnswer> {
  const res = await handler.fetch(mcpRequest(BASE, method, params), env as unknown as Env, agentCtx(props));
  expect(res.status, `${method} → ${res.status}`).toBe(200);
  return readAnswer(res);
}

const tool = async (props: AgentProps, name: string, args: Record<string, unknown> = {}): Promise<ToolAnswer> =>
  toolAnswer(await rpc(props, "tools/call", { name, arguments: args }));

/** A tool call that must succeed; its JSON. */
async function okTool<T = Record<string, unknown>>(props: AgentProps, name: string, args: Record<string, unknown> = {}): Promise<T> {
  const a = await tool(props, name, args);
  if (a.isError) throw new Error(`${name} failed: ${a.text}`);
  return a.json as T;
}

type Ws = { workspaceId: string; projectId: string; owner: string; stub: Stub };

async function setup(): Promise<Ws> {
  const owner = uid("owner");
  const { workspaceId, projectId } = await createWorkspace(owner);
  return { workspaceId, projectId, owner, stub: workspaceStub(env, workspaceId) };
}

/** An open member link by the owner, written straight into D1; its token. */
async function openLink(ws: Ws): Promise<string> {
  const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");
  const token = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const hash = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token))));
  await env.DB.prepare(
    "INSERT INTO invites (id, workspace_id, token_hash, role, created_by, created_at, expires_at, used_count, max_uses, signups) VALUES (?, ?, ?, 'member', ?, ?, ?, 0, NULL, 0)",
  )
    .bind(crypto.randomUUID(), ws.workspaceId, hash, ws.owner, Date.now(), Date.now() + 86_400_000)
    .run();
  return token;
}

const agent = (ws: Ws, userId = ws.owner, scopes: Scope[] = ALL, clientName = CLIENT): AgentProps => ({ userId, workspaceId: ws.workspaceId, scopes, clientName });
const as = (userId: string, via: string | null = null): Actor => ({ userId, via });
const tx = (projectId: string | null, ...ops: Op[]): Transaction => ({ id: crypto.randomUUID(), projectId, ops });

/** `n` issues created by the owner through apply (logged), titled `Issue i`. Returns their keys and ids in order. */
async function createIssues(ws: Ws, n: number, projectId = ws.projectId): Promise<{ key: string; id: string }[]> {
  const out: { key: string; id: string }[] = [];
  for (let done = 0; done < n; done += TX_MAX_CREATES) {
    const ops: Op[] = Array.from({ length: Math.min(TX_MAX_CREATES, n - done) }, (_, i) => ({
      kind: "issue.create",
      issueId: crypto.randomUUID(),
      projectId,
      title: `Issue ${done + i + 1}`,
    }));
    const r = await okSubmit(ws.stub, as(ws.owner), tx(projectId, ...ops));
    out.push(...r.created.map((c) => ({ key: c.key, id: c.issueId })));
  }
  return out;
}

const sqlOf = <T>(ws: Ws, fn: (sql: SqlStorage) => T): Promise<T> => runInDurableObject(ws.stub, (_i, state) => fn(state.storage.sql));
const appliedCount = (ws: Ws) => sqlOf(ws, (sql) => sql.exec<{ n: number }>("SELECT count(*) AS n FROM applied_tx").one().n);

beforeEach(async () => {
  await resetQuota();
});
afterEach(() => {
  vi.restoreAllMocks();
});

// ---- through the provider, with a real token ----------------------------------------------------------------

const REDIRECT = "http://127.0.0.1:33418/callback";
let ipCount = 0;

async function entry(req: Request): Promise<Response> {
  const ctx = createExecutionContext();
  const res = await worker.fetch(new Request(req, { redirect: "manual" }) as Parameters<typeof worker.fetch>[0], env as unknown as Env, ctx);
  await waitOnExecutionContext(ctx);
  return res;
}

const b64url = (bytes: Uint8Array) => btoa(String.fromCharCode(...bytes)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");

/** An agent connected through the OAuth server for `scope`: registration, consent, approval and code exchange. */
async function connect(ws: Ws, scope: string): Promise<{ accessToken: string; scope: string }> {
  const { cookie } = await signIn(ws.owner);
  const registered = await entry(
    new Request(`${BASE}/register`, {
      method: "POST",
      headers: { "content-type": "application/json", "cf-connecting-ip": `2001:db8::a${(++ipCount).toString(16)}` },
      body: JSON.stringify({ redirect_uris: [REDIRECT], client_name: CLIENT, token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"] }),
    }),
  );
  expect(registered.status).toBe(201);
  const clientId = ((await registered.json()) as { client_id: string }).client_id;
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  const q = new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: REDIRECT, state: "st", scope, code_challenge: challenge, code_challenge_method: "S256", resource: `${BASE}/mcp` });
  const url = `${BASE}/authorize?${q}`;
  const approved = await entry(
    new Request(url, {
      method: "POST",
      headers: { cookie, origin: BASE, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ workspace: ws.workspaceId, decision: "approve" }).toString(),
    }),
  );
  expect(approved.status).toBe(302);
  const code = new URL(approved.headers.get("location")!).searchParams.get("code")!;
  const exchanged = await entry(
    new Request(`${BASE}/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: clientId, code_verifier: verifier, resource: `${BASE}/mcp` }).toString(),
    }),
  );
  expect(exchanged.status).toBe(200);
  const t = (await exchanged.json()) as { access_token: string; scope: string };
  return { accessToken: t.access_token, scope: t.scope };
}

describe("through the OAuth provider", () => {
  it("read-only token cannot call update_issue", async () => {
    installProviderMock();
    const ws = await setup();
    const [issue] = await createIssues(ws, 1);
    const { accessToken, scope } = await connect(ws, "read");
    expect(scope).toBe("read");
    const call = async (name: string, args: Record<string, unknown>) =>
      toolAnswer(await readAnswer(await entry(mcpRequest(BASE, "tools/call", { name, arguments: args }, { authorization: `Bearer ${accessToken}` }))));
    // Reading works: the token's props reached the tools.
    const read = await call("get_issue", { key: issue!.key });
    expect(read.isError, read.text).toBe(false);
    expect((read.json as { issue: { title: string } }).issue.title).toBe("Issue 1");
    const denied = await call("update_issue", { key: issue!.key, title: "Renamed" });
    expect(denied.isError).toBe(true);
    expect(denied.text).toMatch(/^forbidden: .*"write" scope/);
    expect((await call("delete_issue", { key: issue!.key })).text).toMatch(/"delete" scope/);
    const after = (await call("get_issue", { key: issue!.key })).json as { issue: { title: string; deletedAt: number | null } };
    expect(after.issue).toMatchObject({ title: "Issue 1", deletedAt: null });
    // tools/list lists every tool whatever the scopes, with its hints; the scope is enforced on the call.
    const listed = (await readAnswer(await entry(mcpRequest(BASE, "tools/list", {}, { authorization: `Bearer ${accessToken}` })))).result as {
      tools: { name: string; annotations: { readOnlyHint: boolean; destructiveHint: boolean } }[];
    };
    expect(listed.tools.map((t) => t.name)).toEqual(TOOLS.map((t) => t.name));
    expect(listed.tools).toHaveLength(18);
    expect(listed.tools.find((t) => t.name === "search_issues")!.annotations).toMatchObject({ readOnlyHint: true, destructiveHint: false });
    expect(listed.tools.find((t) => t.name === "delete_issue")!.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
  });
});

// ---- writes reach the sync path ---------------------------------------------------------------------------------

describe("writes", () => {
  it("update_issue via MCP reaches an open socket with via = client name", async () => {
    const ws = await setup();
    const [issue] = await createIssues(ws, 1);
    const sock = await openSocket(ws.workspaceId, (await signIn(ws.owner)).cookie);
    const current = await sqlOf(ws, (sql) => sql.exec<{ s: number }>("SELECT max(sync_id) AS s FROM sync_log").one().s);
    sock.send({ t: "hello", v: PROTOCOL_VERSION, object: ws.workspaceId, lastSyncId: current });
    await sock.next((m) => m.t === "caught-up");
    expect(await okTool(agent(ws), "update_issue", { key: issue!.key, title: "From the agent", priority: "high" })).toEqual({ key: issue!.key, id: issue!.id, moved: false });
    const m = await sock.next((msg) => msg.t === "changes" && msg.changes.length > 0);
    expect(m.t === "changes" && m.changes[0]).toMatchObject({
      entity: "issue",
      entityId: issue!.id,
      action: "update",
      actor: { userId: ws.owner, via: CLIENT },
      data: { title: "From the agent", priority: 2 },
    });
    sock.close();
    // The activity row names the agent too.
    const actors = await sqlOf(ws, (sql) => sql.exec<{ actor: string }>("SELECT actor FROM activity WHERE issue_id = ?", issue!.id).toArray());
    expect(actors.map((a) => JSON.parse(a.actor))).toContainEqual({ userId: ws.owner, via: CLIENT });
  });

  it("update_issue with labels sends only the difference", async () => {
    const ws = await setup();
    const [issue] = await createIssues(ws, 1);
    for (const name of ["Alpha", "Beta", "Gamma"]) await okTool(agent(ws), "create_label", { name });
    await okTool(agent(ws), "update_issue", { key: issue!.key, labels: ["Alpha", "Beta"] });
    const before = await appliedCount(ws);
    await okTool(agent(ws), "update_issue", { key: issue!.key, labels: ["beta", "Gamma"] });
    expect(await appliedCount(ws)).toBe(before + 1);
    const lastTx = await sqlOf(ws, (sql) =>
      sql
        .exec<{ entity: string; action: string; entity_id: string }>(
          "SELECT entity, action, entity_id FROM sync_log WHERE tx_id = (SELECT tx_id FROM sync_log ORDER BY sync_id DESC LIMIT 1) AND entity = 'issue_label' ORDER BY sync_id",
        )
        .toArray(),
    );
    const labels = await okTool<{ items: { id: string; name: string }[] }>(agent(ws), "list_labels");
    const idOf = (name: string) => labels.items.find((l) => l.name === name)!.id;
    // Gamma added and Alpha removed; Beta, already on, sends nothing.
    expect(lastTx).toEqual([
      { entity: "issue_label", action: "insert", entity_id: `${issue!.id}\u0000${idOf("Gamma")}` },
      { entity: "issue_label", action: "delete", entity_id: `${issue!.id}\u0000${idOf("Alpha")}` },
    ]);
    const got = await okTool<{ issue: { labels: { name: string }[] } }>(agent(ws), "get_issue", { key: issue!.key });
    expect(got.issue.labels.map((l) => l.name)).toEqual(["Beta", "Gamma"]);
    // The same set again changes nothing and sends no transaction.
    expect(await okTool(agent(ws), "update_issue", { key: issue!.key, labels: ["Gamma", "Beta"] })).toMatchObject({ unchanged: true });
    expect(await appliedCount(ws)).toBe(before + 1);
  });

  it("text splits transactions by TX_MAX_INDEXED_BYTES_SEVERAL; a text update goes alone (final review A-I2)", async () => {
    const op = (description: string, projectId = "p"): Op => ({ kind: "issue.create", issueId: crypto.randomUUID(), projectId, title: "t", description });
    const share = "d".repeat(TX_MAX_INDEXED_BYTES_SEVERAL / 4);
    // Four creates of a quarter each (plus a 1-byte title) are one byte too many for one transaction.
    expect(chunkOps([op(share), op(share), op(share), op(share)]).map((c) => c.length)).toEqual([3, 1]);
    // A create with more text than several ops may share goes alone, its label in the next transaction.
    const big = op("b".repeat(TX_MAX_INDEXED_BYTES_SEVERAL));
    const label: Op = { kind: "issue.addLabel", issueId: (big as { issueId: string }).issueId, labelId: "l" };
    expect(chunkOps([op("a"), big, label]).map((c) => c.map((o) => o.kind))).toEqual([["issue.create"], ["issue.create"], ["issue.addLabel"]]);
    const text: Op = { kind: "issue.update", issueId: "i", patch: { description: "x" } };
    const other: Op = { kind: "issue.update", issueId: "i", patch: { priority: 1 } };
    expect(chunkOps([other, text, label]).map((c) => c.length)).toEqual([1, 1, 1]);

    // The server refuses what the caps refuse, before any op runs.
    const ws = await setup();
    const two = [share, share, "x".repeat(TX_MAX_INDEXED_BYTES_SEVERAL / 2)].map((d) => op(d, ws.projectId));
    expect(await submit(ws.stub, as(ws.owner), tx(ws.projectId, ...two))).toMatchObject({ ok: false, code: "invalid", message: expect.stringMatching(/transaction of several ops/) });
    const [issue] = await createIssues(ws, 1);
    const long = "é".repeat(ISSUE_INDEXED_MAX_BYTES / 2);
    expect(await submit(ws.stub, as(ws.owner), tx(ws.projectId, { kind: "issue.update", issueId: issue!.id, patch: { description: long } }))).toMatchObject({
      ok: false,
      code: "invalid",
      message: expect.stringMatching(new RegExp(`at most ${ISSUE_INDEXED_MAX_BYTES.toLocaleString("en-US")} bytes`)),
    });
    // Through the tool: the refusal is the tool's error, which says what to do.
    const answer = await tool(agent(ws), "update_issue", { key: issue!.key, description: long });
    expect(answer.isError).toBe(true);
    expect(answer.text).toMatch(new RegExp(`^invalid: .*at most ${ISSUE_INDEXED_MAX_BYTES.toLocaleString("en-US")} bytes.*shorten the text`));
    await okTool(agent(ws), "update_issue", { key: issue!.key, description: "é".repeat(ISSUE_INDEXED_MAX_BYTES / 2 - 10) });
    // create_issue says it before any request, in the domain's words (the web app's too).
    const over = await tool(agent(ws), "create_issue", { project: "WEB", issues: [{ title: "Long", description: "x".repeat(ISSUE_TEXT_MAX_BYTES - 3) }] });
    expect(over.isError).toBe(true);
    expect(over.text).toBe(`invalid: "Long": ${issueTextTooLong(ISSUE_TEXT_MAX_BYTES + 1)}`);
  });

  it("create_issue refuses a call whose text needs more transactions than one charge, before sending anything (re-review)", async () => {
    const ws = await setup();
    await okTool(agent(ws), "create_label", { name: "Bug" });
    const issuesBefore = await sqlOf(ws, (sql) => sql.exec<{ n: number }>("SELECT count(*) AS n FROM issues").one().n);
    const long = "d".repeat(TX_MAX_INDEXED_BYTES_SEVERAL + 1);
    // Each long issue goes alone and its label after it: 6 issues, 12 transactions, over CHARGE_MAX.
    const six = Array.from({ length: 6 }, (_, i) => ({ title: `Long ${i}`, description: long, labels: ["Bug"] }));
    const r = await tool(agent(ws), "create_issue", { project: "WEB", issues: six });
    expect(r.isError).toBe(true);
    expect(r.text).toBe(
      `invalid: too much text for one call: send fewer issues per call (these 6 issues would need 12 transactions, an issue with more than ${TX_MAX_INDEXED_BYTES_SEVERAL} bytes of title and description goes alone and its labels after it; at most ${CHARGE_MAX} a call)`,
    );
    expect(r.text).not.toMatch(/a charge of/);
    expect(await sqlOf(ws, (sql) => sql.exec<{ n: number }>("SELECT count(*) AS n FROM issues").one().n)).toBe(issuesBefore);
    // Five fit: 10 transactions, each atomic.
    const five = await okTool<{ created: unknown[] }>(agent(ws), "create_issue", { project: "WEB", issues: six.slice(0, 5) });
    expect(five.created).toHaveLength(5);
  });

  it("a 25-issue change lands in three create transactions, or two update transactions", async () => {
    // Fix round 1: creates have their own cap per transaction (`TX_MAX_CREATES`, 10), updates the op cap (`TX_MAX_OPS`, 20).
    const creates: Op[] = Array.from({ length: 25 }, () => ({ kind: "issue.create", issueId: crypto.randomUUID(), projectId: "p", title: "t" }));
    expect(chunkOps(creates).map((c) => c.length)).toEqual([TX_MAX_CREATES, TX_MAX_CREATES, 5]);
    const updates: Op[] = Array.from({ length: 25 }, () => ({ kind: "issue.update", issueId: crypto.randomUUID(), patch: { priority: 1 } }));
    expect(chunkOps(updates).map((c) => c.length)).toEqual([TX_MAX_OPS, 5]);
    // A create and its labels stay within both caps: 10 creates with a label each is 20 ops, then the rest.
    const labelled: Op[] = creates.slice(0, 12).flatMap((c) => [c, { kind: "issue.addLabel", issueId: (c as { issueId: string }).issueId, labelId: "l" } as Op]);
    expect(chunkOps(labelled).map((c) => c.length)).toEqual([20, 4]);
    // The server holds every client to the create cap, MCP or not.
    const ws = await setup();
    const eleven: Op[] = Array.from({ length: TX_MAX_CREATES + 1 }, () => ({ kind: "issue.create", issueId: crypto.randomUUID(), projectId: ws.projectId, title: "t" }));
    expect(await submit(ws.stub, as(ws.owner), tx(ws.projectId, ...eleven))).toMatchObject({
      ok: false,
      code: "invalid",
      message: `transaction creates 11 issues; at most ${TX_MAX_CREATES} are allowed: send them in smaller transactions`,
    });
    expect((await submit(ws.stub, as(ws.owner), tx(ws.projectId, ...eleven.slice(0, TX_MAX_CREATES)))).ok).toBe(true);
  });

  it("create_issue takes at most TX_MAX_CREATES issues, in one transaction", async () => {
    const ws = await setup();
    const before = await appliedCount(ws);
    const issues = Array.from({ length: TX_MAX_CREATES }, (_, i) => ({ title: `Bulk ${i + 1}`, ...(i === 0 ? { state: "In Progress", assignee: "me", priority: "urgent" } : {}) }));
    const r = await okTool<{ created: { key: string; id: string }[] }>(agent(ws), "create_issue", { project: "web", issues });
    expect(r.created.map((c) => c.key)).toEqual(Array.from({ length: TX_MAX_CREATES }, (_, i) => `WEB-${i + 1}`));
    expect(await appliedCount(ws)).toBe(before + 1);
    const first = await okTool<{ issue: { state: { name: string }; assignee: { id: string }; priority: number } }>(agent(ws), "get_issue", { key: "WEB-1" });
    expect(first.issue).toMatchObject({ state: { name: "In Progress" }, assignee: { id: ws.owner }, priority: 1 });
    // One more issue is refused by the tool's schema, before anything is sent.
    const over = await rpc(agent(ws), "tools/call", { name: "create_issue", arguments: { project: "WEB", issues: [...issues, { title: "One too many" }] } });
    expect(over.error?.message ?? JSON.stringify(over.result)).toMatch(/issues/);
    // Issues and labels together fit one transaction (TX_MAX_OPS): 10 issues leave room for 10 labels.
    for (const name of ["A", "B"]) await okTool(agent(ws), "create_label", { name });
    const tooMany = await tool(agent(ws), "create_issue", { project: "WEB", issues: issues.map((i) => ({ title: i.title, labels: ["A", "B"] })) });
    expect(tooMany.text).toBe("invalid: these issues and labels need 30 operations; at most 20 fit in one call (10 issues leave room for 10 labels)");
    expect(await appliedCount(ws)).toBe(before + 3); // the two labels; nothing else
  });

  it("the startup warm-up runs without I/O and answers every request (I1 follow-up)", async () => {
    // Importing the module already ran it at startup without throwing; a second run answers the 4 requests again.
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    expect(await warmMessagePath()).toBe(4);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("a tool cannot send an op kind it does not declare (fix round 2)", () => {
    const ctx = { declared: ["issue.create", "issue.addLabel"] } as unknown as ToolContext;
    const create: Op = { kind: "issue.create", issueId: crypto.randomUUID(), projectId: "p", title: "t" };
    expect(() => assertDeclared(ctx, [create])).not.toThrow();
    expect(() => assertDeclared(ctx, [create, { kind: "issue.delete", issueId: "i" }])).toThrow("tool sends issue.delete, which it does not declare");
    // Every tool declares the ops its scope derives from, and none an agent may not send.
    for (const t of TOOLS) expect(t.ops.every((k) => !HTTP_ONLY_OPS.has(k)), t.name).toBe(true);
  });

  it("an MCP-built transaction cannot carry member.remove or attachment.add", async () => {
    for (const op of [
      { kind: "member.remove", userId: "someone" },
      { kind: "attachment.add", attachmentId: crypto.randomUUID(), issueId: "i", name: "a.png", contentType: "image/png", size: 1 },
    ] as Op[]) {
      const scope = op.kind === "member.remove" ? null : "p1";
      expect(() => buildTransaction(scope, [op])).toThrow(ToolError);
      expect(() => buildTransaction(scope, [op])).toThrow(/is not accepted on the socket/);
    }
    // And no tool declares either.
    for (const t of TOOLS) for (const kind of t.ops) expect(HTTP_ONLY_OPS.has(kind), `${t.name} ${kind}`).toBe(false);
  });

  it("a viewer's agent cannot write or delete", async () => {
    const ws = await setup();
    const [issue] = await createIssues(ws, 1);
    const viewer = uid("viewer");
    await addMember(ws.workspaceId, viewer, "viewer");
    const a = agent(ws, viewer); // a viewer may approve every scope on the consent page
    expect((await okTool<{ issue: { key: string } }>(a, "get_issue", { key: issue!.key })).issue.key).toBe(issue!.key);
    for (const [name, args] of [
      ["update_issue", { key: issue!.key, title: "x" }],
      ["create_issue", { project: "WEB", issues: [{ title: "x" }] }],
      ["add_comment", { key: issue!.key, body: "hi" }],
      ["delete_issue", { key: issue!.key }],
      ["archive_issue", { key: issue!.key }],
    ] as const) {
      const r = await tool(a, name, args);
      expect(r.isError, name).toBe(true);
      expect(r.text, name).toMatch(/^forbidden: .*not allowed/);
    }
    expect(await sqlOf(ws, (sql) => sql.exec("SELECT title, deleted_at, archived_at FROM issues WHERE id = ?", issue!.id).one())).toEqual({
      title: "Issue 1",
      deleted_at: null,
      archived_at: null,
    });
  });

  it("a removed member's agent gets not_found on reads and forbidden on writes", async () => {
    const ws = await setup();
    const [issue] = await createIssues(ws, 1);
    const member = uid("member");
    await addMember(ws.workspaceId, member, "member");
    const a = agent(ws, member);
    expect((await tool(a, "get_issue", { key: issue!.key })).isError).toBe(false);
    await okSubmit(ws.stub, as(ws.owner), tx(null, { kind: "member.remove", userId: member }));
    // Reads: every read RPC re-checks membership.
    for (const [name, args] of [
      ["get_issue", { key: issue!.key }],
      ["search_issues", { query: "" }],
      ["list_projects", {}],
      ["list_labels", {}],
      ["list_members", {}],
      ["list_workflow_states", {}],
    ] as const) {
      const r = await tool(a, name, args);
      expect(r.isError, name).toBe(true);
      expect(r.text, name).toMatch(/^not_found: /);
    }
    // Writes that name an issue or project stop at the lookup (not_found); the others reach apply, which refuses a
    // non-member (forbidden).
    expect((await tool(a, "update_issue", { key: issue!.key, title: "x" })).text).toMatch(/^not_found: /);
    expect((await tool(a, "delete_issue", { key: issue!.key })).text).toMatch(/^not_found: /);
    expect((await tool(a, "create_label", { name: "Ghost" })).text).toBe("forbidden: not a member of this workspace");
  });

  it("a member removed while their invite accept races the removal loses MCP access (final review A-I1)", async () => {
    const ws = await setup();
    const [issue] = await createIssues(ws, 1);
    const member = uid("member");
    const cookie = await addMember(ws.workspaceId, member, "member");
    const ownerCookie = (await signIn(ws.owner)).cookie;
    const a = agent(ws, member);
    expect((await tool(a, "get_issue", { key: issue!.key })).isError).toBe(false);
    // An open link the member accepts in a loop; their accept reads the D1 directory, then the removal lands before its
    // object call.
    const token = await openLink(ws);
    const ns = hookedObjects(env.WORKSPACE, { addMember: () => api("DELETE", `/api/w/${ws.workspaceId}/members/${member}`, ownerCookie) });
    const accepted = await app.fetch(
      new Request(`${BASE}/api/invites/${token}/accept`, { method: "POST", headers: { cookie, origin: BASE } }),
      { ...env, WORKSPACE: ns } as unknown as Env,
    );
    expect(accepted.status).toBe(410);
    expect(await ws.stub.memberRole(member)).toBeNull();
    expect((await tool(a, "get_issue", { key: issue!.key })).text).toMatch(/^not_found: /);
    expect((await tool(a, "list_projects", {})).text).toMatch(/^not_found: /);
    expect((await tool(a, "create_label", { name: "Ghost" })).text).toBe("forbidden: not a member of this workspace");
  });

  it("concurrent requests get separate servers", async () => {
    const a = await setup();
    const b = await setup();
    await okTool(agent(a), "create_project", { key: "ALPHA", name: "Alpha" });
    await okTool(agent(b), "create_project", { key: "BRAVO", name: "Bravo" });
    const keys = (r: { items: { key: string }[] }) => r.items.map((p) => p.key);
    const answers = await Promise.all(
      Array.from({ length: 12 }, (_, i) => (i % 2 === 0 ? a : b)).map(async (ws) => ({ ws, page: await okTool<{ items: { key: string }[] }>(agent(ws), "list_projects") })),
    );
    for (const { ws, page } of answers) expect(keys(page)).toEqual(ws === a ? ["ALPHA", "WEB"] : ["BRAVO", "WEB"]);
    // One server per request: every request connected its own instance.
    const servers: unknown[] = [];
    const connect = McpServer.prototype.connect;
    vi.spyOn(McpServer.prototype, "connect").mockImplementation(function (this: McpServer, transport) {
      servers.push(this);
      return connect.call(this, transport);
    });
    await Promise.all([a, b, a, b].map((ws) => okTool(agent(ws), "list_projects")));
    expect(servers).toHaveLength(4);
    expect(new Set(servers).size).toBe(4);
  });
});

// ---- deletes and rate limits -------------------------------------------------------------------------------------

describe("deletes", () => {
  it("delete_issue is soft", async () => {
    const ws = await setup();
    const [issue] = await createIssues(ws, 1);
    expect(await okTool(agent(ws), "delete_issue", { key: issue!.key })).toEqual({ key: issue!.key, deleted: true });
    const row = await sqlOf(ws, (sql) => sql.exec<{ deleted_at: number | null; deleted_by: string | null }>("SELECT deleted_at, deleted_by FROM issues WHERE id = ?", issue!.id).one());
    expect(row.deleted_at).toBeTypeOf("number");
    expect(row.deleted_by).toBe(ws.owner);
    expect((await tool(agent(ws), "get_issue", { key: issue!.key })).text).toMatch(/^not_found: issue WEB-1 not found/);
    expect((await okTool<{ issues: unknown[] }>(agent(ws), "search_issues", { query: "" })).issues).toEqual([]);
    expect((await tool(agent(ws), "update_issue", { key: issue!.key, title: "x" })).text).toMatch(/^not_found/);
  });

  it("restore_issue finds a deleted issue by key", async () => {
    const ws = await setup();
    const [issue] = await createIssues(ws, 1);
    await okTool(agent(ws), "delete_issue", { key: issue!.key });
    expect(await okTool(agent(ws), "restore_issue", { key: issue!.key.toLowerCase() })).toEqual({ key: issue!.key, deleted: false });
    expect((await okTool<{ issue: { deletedAt: number | null } }>(agent(ws), "get_issue", { key: issue!.key })).issue.deletedAt).toBeNull();
    // Restoring a live issue changes nothing.
    expect((await tool(agent(ws), "restore_issue", { key: issue!.key })).isError).toBe(false);
  });

  it("11th delete in a minute is rate limited", async () => {
    const ws = await setup();
    const issues = await createIssues(ws, AGENT_DELETES_PER_MINUTE + 2);
    // Writes do not count against the delete limit.
    for (let i = 0; i < 3; i++) await okTool(agent(ws), "add_comment", { key: issues[AGENT_DELETES_PER_MINUTE + 1]!.key, body: `note ${i}` });
    for (const issue of issues.slice(0, AGENT_DELETES_PER_MINUTE)) await okTool(agent(ws), "delete_issue", { key: issue.key });
    const over = await tool(agent(ws), "delete_issue", { key: issues[AGENT_DELETES_PER_MINUTE]!.key });
    expect(over.isError).toBe(true);
    expect(over.text).toMatch(/^rate_limited: at most 10 delete transactions a minute/);
    expect(await sqlOf(ws, (sql) => sql.exec("SELECT deleted_at FROM issues WHERE id = ?", issues[AGENT_DELETES_PER_MINUTE]!.id).one().deleted_at)).toBeNull();
    // Per (user, client): the same user through another agent, and writes, still go through.
    expect((await tool(agent(ws, ws.owner, ALL, "Other agent"), "delete_issue", { key: issues[AGENT_DELETES_PER_MINUTE]!.key })).isError).toBe(false);
    expect((await tool(agent(ws), "add_comment", { key: issues[AGENT_DELETES_PER_MINUTE + 1]!.key, body: "still writing" })).isError).toBe(false);
  });

  it("a call is charged per transaction and refused whole when its transactions do not fit", async () => {
    // Fix round 1 (decision 0008): an update_issue that moves and edits sends two transactions and takes both at once.
    const ws = await setup();
    const [issue, other] = await createIssues(ws, 2);
    await okTool(agent(ws), "create_project", { key: "API", name: "API" }); // write 1
    for (let i = 0; i < AGENT_WRITES_PER_MINUTE - 2; i++) await okTool(agent(ws), "add_comment", { key: other!.key, body: `n${i}` }); // writes 2-59
    const before = await appliedCount(ws);
    const both = await tool(agent(ws), "update_issue", { key: issue!.key, project: "API", title: "Moved" });
    expect(both.text).toBe(`rate_limited: at most ${AGENT_WRITES_PER_MINUTE} write transactions a minute per agent; this call needs 2: wait and try again`);
    expect(await appliedCount(ws)).toBe(before); // nothing applied, not even the move
    // The last transaction of the window still fits a one-transaction call.
    expect(await okTool(agent(ws), "update_issue", { key: issue!.key, project: "API" })).toMatchObject({ key: "API-1", moved: true });
    expect((await tool(agent(ws), "add_comment", { key: other!.key, body: "over" })).text).toMatch(/^rate_limited: /);
  });

  it("the limit survives an object restart", async () => {
    const ws = await setup();
    const issues = await createIssues(ws, AGENT_DELETES_PER_MINUTE + 1);
    for (const issue of issues.slice(0, AGENT_DELETES_PER_MINUTE)) await okTool(agent(ws), "archive_issue", { key: issue.key });
    await evictDurableObject(ws.stub);
    // The new instance rebuilds the agent's window from the last minute of applied_tx.
    expect((await tool(agent(ws), "delete_issue", { key: issues[AGENT_DELETES_PER_MINUTE]!.key })).text).toMatch(/^rate_limited: /);
    // Out of the window, the calls no longer count (their UUIDv7 ids are aged by hand, a minute and a second back).
    await sqlOf(ws, (sql) => {
      const old = uuidv7Prefix(Date.now() - 61_000);
      sql.exec("UPDATE applied_tx SET tx_id = ? || substr(tx_id, 14) WHERE json_extract(result, '$.a') IS NOT NULL", old);
    });
    await evictDurableObject(ws.stub);
    expect((await tool(agent(ws), "delete_issue", { key: issues[AGENT_DELETES_PER_MINUTE]!.key })).isError).toBe(false);
  });

  it("the warm start's key range ends a minute past now: ids dated later are not read", async () => {
    // A client makes its own transaction ids: one dated in the future would otherwise widen the scan and count.
    const ws = await setup();
    const issues = await createIssues(ws, AGENT_DELETES_PER_MINUTE + 1);
    for (const issue of issues.slice(0, AGENT_DELETES_PER_MINUTE)) await okTool(agent(ws), "archive_issue", { key: issue.key });
    const age = (ms: number) =>
      sqlOf(ws, (sql) => {
        sql.exec("UPDATE applied_tx SET tx_id = ? || substr(tx_id, 14) WHERE json_extract(result, '$.a') IS NOT NULL", uuidv7Prefix(Date.now() + ms));
      });
    // Within the bound (30 s ahead): still counted.
    await age(30_000);
    await evictDurableObject(ws.stub);
    expect((await tool(agent(ws), "delete_issue", { key: issues[AGENT_DELETES_PER_MINUTE]!.key })).text).toMatch(/^rate_limited: /);
    // Past it (an hour ahead): outside the range, not counted.
    await age(3_600_000);
    await evictDurableObject(ws.stub);
    expect((await tool(agent(ws), "delete_issue", { key: issues[AGENT_DELETES_PER_MINUTE]!.key })).isError).toBe(false);
  });
});

// ---- reads ---------------------------------------------------------------------------------------------------------

describe("reads", () => {
  it("search_issues pages 50", async () => {
    const ws = await setup();
    await addIssues(ws.workspaceId, ws.projectId, 120);
    type Page = { issues: { key: string }[]; nextCursor: string | null; capped: boolean };
    const seen = new Set<string>();
    let cursor: string | null = null;
    const sizes: number[] = [];
    do {
      const page: Page = await okTool<Page>(agent(ws), "search_issues", { query: "", ...(cursor === null ? {} : { cursor }) });
      sizes.push(page.issues.length);
      for (const i of page.issues) seen.add(i.key);
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(sizes).toEqual([50, 50, 20]);
    expect(seen.size).toBe(120);
    // A cursor is bound to its query: replayed on another, it is refused rather than paging from the wrong place.
    const first = await okTool<Page>(agent(ws), "search_issues", { query: "" });
    const other = await tool(agent(ws), "search_issues", { query: "issue", cursor: first.nextCursor });
    expect(other.text).toMatch(/^bad_cursor: /);
    expect((await tool(agent(ws), "search_issues", { query: "", cursor: "not a cursor!" })).text).toMatch(/^bad_cursor: /);
  });

  it("search_issues answers the query caps with what to reduce", async () => {
    const ws = await setup();
    const terms = (n: number) => Array.from({ length: n }, (_, i) => `w${i}`).join(" ");
    expect((await tool(agent(ws), "search_issues", { query: terms(13) })).text).toMatch(/^too_costly: Server search allows at most 12 terms\. Reduce/);
    expect((await tool(agent(ws), "search_issues", { query: "label: a label: b label: c" })).text).toMatch(/^too_costly: .*at most 2/);
    expect((await tool(agent(ws), "search_issues", { query: terms(33) })).text).toMatch(/^invalid query: .*at most 1000 characters and 32 terms/);
    expect((await tool(agent(ws), "search_issues", { query: "(state: Todo" })).text).toMatch(/^invalid query: .*\(at character \d+\)/);
  });

  it("free-text search_issues during the backfill is a tool error", async () => {
    const ws = await setup();
    await createIssues(ws, 3);
    await sqlOf(ws, (sql) => sql.exec("UPDATE meta SET value = ? WHERE key = ?", JSON.stringify({ upTo: 100, done: 0, day: "2026-01-01", rowsToday: 0 }), FTS_BACKFILL_KEY));
    const r = await tool(agent(ws), "search_issues", { query: "issue" });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/^index_building: the full-text index is still being built \(0% done\)\. Retry in a minute/);
    // Fields only still answer.
    expect((await okTool<{ issues: unknown[] }>(agent(ws), "search_issues", { query: "state: Todo" })).issues).toHaveLength(3);
  });

  it("an issue in an invisible project answers not_found", async () => {
    const ws = await setup();
    const member = uid("member");
    await addMember(ws.workspaceId, member, "member");
    const secret = await addProject(ws.workspaceId, "SEC", "private");
    await createIssues(ws, 1, secret);
    const a = agent(ws, member);
    for (const [name, args] of [
      ["get_issue", { key: "SEC-1" }],
      ["update_issue", { key: "SEC-1", title: "x" }],
      ["delete_issue", { key: "SEC-1" }],
      ["list_workflow_states", { project: "SEC" }],
    ] as const) {
      const r = await tool(a, name, args);
      expect(r.text, name).toMatch(/^not_found: (issue SEC-1|project SEC) not found/);
    }
    expect((await okTool<{ issues: unknown[] }>(a, "search_issues", { query: "" })).issues).toEqual([]);
    expect((await okTool<{ items: { key: string }[] }>(a, "list_projects")).items.map((p) => p.key)).toEqual(["WEB"]);
    // The owner sees it.
    expect((await okTool<{ issue: { key: string } }>(agent(ws), "get_issue", { key: "SEC-1" })).issue.key).toBe("SEC-1");
  });

  it("get_issue pages comments and activity, newest first", async () => {
    const ws = await setup();
    const [issue] = await createIssues(ws, 1);
    for (let i = 0; i < 55; i++) await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, { kind: "comment.create", commentId: crypto.randomUUID(), issueId: issue!.id, body: `c${i}` }));
    type Detail = { comments: { items: { body: string }[]; next: string | null } };
    const first = await okTool<Detail>(agent(ws), "get_issue", { key: issue!.key });
    expect(first.comments.items).toHaveLength(50);
    expect(first.comments.items[0]!.body).toBe("c54");
    const second = await okTool<Detail>(agent(ws), "get_issue", { key: issue!.key, comments_cursor: first.comments.next });
    expect(second.comments.items.map((c) => c.body)).toEqual(["c4", "c3", "c2", "c1", "c0"]);
    expect(second.comments.next).toBeNull();
    expect((await tool(agent(ws), "get_issue", { key: "WEB-99", comments_cursor: first.comments.next })).text).toMatch(/^bad_cursor: /);
  });
});

// ---- moves -------------------------------------------------------------------------------------------------------

describe("moving an issue", () => {
  it("update_issue with project moves the issue and keeps its id", async () => {
    const ws = await setup();
    await createIssues(ws, 2);
    const [issue] = await createIssues(ws, 1); // WEB-3
    await okTool(agent(ws), "create_project", { key: "API", name: "API" });
    await okTool(agent(ws), "create_label", { name: "Bug" });
    await okTool(agent(ws), "update_issue", { key: issue!.key, labels: ["Bug"], state: "Review" });
    await okTool(agent(ws), "add_comment", { key: issue!.key, body: "before the move" });
    const before = await appliedCount(ws);
    const moved = await okTool(agent(ws), "update_issue", { key: issue!.key, project: "api", title: "Moved" });
    expect(moved).toEqual({ key: "API-1", id: issue!.id, moved: true });
    expect(await appliedCount(ws)).toBe(before + 2); // the move, then the field update: two transactions
    const got = await okTool<{ issue: Record<string, unknown> & { labels: { name: string }[]; state: { name: string } }; comments: { items: { body: string }[] } }>(
      agent(ws),
      "get_issue",
      { key: "API-1" },
    );
    expect(got.issue).toMatchObject({ id: issue!.id, key: "API-1", projectKey: "API", title: "Moved", state: { name: "Review" } });
    expect(got.issue.labels.map((l) => l.name)).toEqual(["Bug"]);
    expect(got.comments.items.map((c) => c.body)).toEqual(["before the move"]);
    expect((await tool(agent(ws), "get_issue", { key: issue!.key })).text).toMatch(/^not_found/);
    // The children moved, and the log holds an insert under API and a delete under WEB for the issue and each child.
    const apiId = (await okTool<{ items: { id: string; key: string }[] }>(agent(ws), "list_projects")).items.find((p) => p.key === "API")!.id;
    await sqlOf(ws, (sql) => {
      for (const table of ["comments", "issue_labels", "activity"]) {
        expect(sql.exec(`SELECT DISTINCT project_id FROM ${table} WHERE issue_id = ?`, issue!.id).toArray(), table).toEqual([{ project_id: apiId }]);
      }
      const moveTx = sql.exec<{ tx_id: string }>("SELECT tx_id FROM sync_log WHERE entity = 'issue' AND entity_id = ? AND action = 'insert' ORDER BY sync_id DESC LIMIT 1", issue!.id).one().tx_id;
      const log = sql
        .exec<{ entity: string; action: string; project_id: string }>("SELECT entity, action, project_id FROM sync_log WHERE tx_id = ? ORDER BY sync_id", moveTx)
        .toArray();
      expect(log).toEqual([
        { entity: "issue", action: "insert", project_id: apiId },
        { entity: "comment", action: "insert", project_id: apiId },
        { entity: "issue_label", action: "insert", project_id: apiId },
        { entity: "issue", action: "delete", project_id: ws.projectId },
        { entity: "comment", action: "delete", project_id: ws.projectId },
        { entity: "issue_label", action: "delete", project_id: ws.projectId },
      ]);
    });
    // The next WEB issue keeps counting from WEB's counter: WEB-3's number is not reused.
    const next = await okTool<{ created: { key: string }[] }>(agent(ws), "create_issue", { project: "WEB", issues: [{ title: "After" }] });
    expect(next.created[0]!.key).toBe("WEB-4");
  });

  it("an issue.move writes at most ISSUE_MOVE_BASE + ISSUE_MOVE_PER_CHILD per child", async () => {
    const ws = await setup();
    const target = await addProject(ws.workspaceId, "API", "workspace");
    const state = await sqlOf(ws, (sql) => sql.exec<{ id: string }>("SELECT id FROM workflow_states WHERE project_id = ?", target).one().id);
    const label = crypto.randomUUID();
    await okSubmit(ws.stub, as(ws.owner), tx(null, { kind: "label.create", labelId: label, name: "L", color: "red" }));
    const measured: Record<string, number> = {};
    const shapes: [string, (id: string) => Op[], number][] = [
      ["bare", () => [], 0],
      ["comment", (id) => [{ kind: "comment.create", commentId: crypto.randomUUID(), issueId: id, body: "c" }], 1],
      ["label", (id) => [{ kind: "issue.addLabel", issueId: id, labelId: label }], 2], // the link and its activity row
      ["state", (id) => [{ kind: "issue.update", issueId: id, patch: { priority: 1 } }], 1], // one activity row
    ];
    for (const [name, children, n] of shapes) {
      const [issue] = await createIssues(ws, 1);
      const ops = children(issue!.id);
      if (ops.length > 0) await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, ...ops));
      const r = await okSubmit(ws.stub, as(ws.owner), tx(null, { kind: "issue.move", issueId: issue!.id, toProjectId: target, stateId: state }));
      measured[name] = r.rowsWritten;
      expect(r.rowsWritten, name).toBeLessThanOrEqual(ISSUE_MOVE_BASE + ISSUE_MOVE_PER_CHILD * n);
    }
    expect(measured.bare).toBe(ISSUE_MOVE_BASE);
  });

  it("a move over ISSUE_MOVE_MAX_CHILDREN is invalid", async () => {
    const ws = await setup();
    const [issue] = await createIssues(ws, 1);
    await okTool(agent(ws), "create_project", { key: "API", name: "API" });
    await sqlOf(ws, (sql) => {
      for (let i = 0; i <= ISSUE_MOVE_MAX_CHILDREN; i++) {
        sql.exec(
          "INSERT INTO activity (id, issue_id, project_id, actor, field, from_value, to_value, created_at) VALUES (?, ?, ?, '{}', 'priority', '0', '1', ?)",
          crypto.randomUUID(),
          issue!.id,
          ws.projectId,
          i,
        );
      }
    });
    const r = await tool(agent(ws), "update_issue", { key: issue!.key, project: "API" });
    expect(r.text).toBe(
      `invalid: ops[0] issue.move: issue ${issue!.id} has ${ISSUE_MOVE_MAX_CHILDREN + 1} comments, labels, attachments and activity entries; a move takes at most ${ISSUE_MOVE_MAX_CHILDREN}`,
    );
    expect(await sqlOf(ws, (sql) => sql.exec("SELECT project_id FROM issues WHERE id = ?", issue!.id).one().project_id)).toBe(ws.projectId);
  });

  it("a move over ISSUE_MOVE_MAX_BYTES of text is invalid; at it, the costliest text to escape fits one parameter (final review A-I3)", async () => {
    const ws = await setup();
    const [issue] = await createIssues(ws, 1);
    await okTool(agent(ws), "create_project", { key: "API", name: "API" });
    // Control characters: 1 byte each, 6 once JSON-escaped and 7 when the change list is escaped again for `json_each`.
    const title = await sqlOf(ws, (sql) => sql.exec<{ n: number }>("SELECT octet_length(title) + octet_length(description) AS n FROM issues WHERE id = ?", issue!.id).one().n);
    const room = ISSUE_MOVE_MAX_BYTES - title;
    const comment = (body: string) =>
      sqlOf(ws, (sql) =>
        sql.exec(
          "INSERT INTO comments (id, issue_id, project_id, author_id, via, body, created_at, updated_at) VALUES (?, ?, ?, ?, NULL, ?, 0, 0)",
          crypto.randomUUID(),
          issue!.id,
          ws.projectId,
          ws.owner,
          body,
        ),
      );
    const half = Math.floor(room / 2);
    await comment("\u0001".repeat(half));
    await comment("\u0001".repeat(room - half + 1)); // one byte over
    const r = await tool(agent(ws), "update_issue", { key: issue!.key, project: "API" });
    expect(r.text).toBe(`invalid: ops[0] issue.move: issue ${issue!.id} and its comments and attachments hold ${ISSUE_MOVE_MAX_BYTES + 1} bytes of text; a move takes at most ${ISSUE_MOVE_MAX_BYTES}`);
    await sqlOf(ws, (sql) => sql.exec("UPDATE comments SET body = substr(body, 2) WHERE length(body) = ?", room - half + 1));
    expect(await okTool(agent(ws), "update_issue", { key: issue!.key, project: "API" })).toMatchObject({ moved: true });
  });

  it("a deleted issue cannot be moved", async () => {
    const ws = await setup();
    const [issue] = await createIssues(ws, 1);
    const target = await addProject(ws.workspaceId, "API", "workspace");
    const state = await sqlOf(ws, (sql) => sql.exec<{ id: string }>("SELECT id FROM workflow_states WHERE project_id = ?", target).one().id);
    await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, { kind: "issue.delete", issueId: issue!.id }));
    const r = await submit(ws.stub, as(ws.owner), tx(null, { kind: "issue.move", issueId: issue!.id, toProjectId: target, stateId: state }));
    expect(r).toMatchObject({ ok: false, code: "invalid", message: expect.stringMatching(/is in the Trash/) });
    // And the tool does not find it.
    expect((await tool(agent(ws), "update_issue", { key: issue!.key, project: "API" })).text).toMatch(/^not_found/);
    // A move must be alone in its transaction, into a state of the target project.
    const [live] = await createIssues(ws, 1);
    const other = await submit(ws.stub, as(ws.owner), tx(null, { kind: "issue.move", issueId: live!.id, toProjectId: target, stateId: state }, { kind: "label.create", labelId: crypto.randomUUID(), name: "X", color: "red" }));
    expect(other).toMatchObject({ ok: false, code: "invalid", message: "issue.move must be alone in its transaction" });
    const wrongState = await sqlOf(ws, (sql) => sql.exec<{ id: string }>("SELECT id FROM workflow_states WHERE project_id = ? LIMIT 1", ws.projectId).one().id);
    expect(await submit(ws.stub, as(ws.owner), tx(null, { kind: "issue.move", issueId: live!.id, toProjectId: target, stateId: wrongState }))).toMatchObject({ ok: false, code: "invalid" });
  });
});

// ---- submit hardening --------------------------------------------------------------------------------------------

describe("submit", () => {
  it("submit refuses a transaction over TX_MAX_BYTES", async () => {
    const ws = await setup();
    const description = "x".repeat(100_000);
    const ops: Op[] = Array.from({ length: 9 }, () => ({ kind: "issue.create", issueId: crypto.randomUUID(), projectId: ws.projectId, title: "Big", description }));
    const r = await submit(ws.stub, as(ws.owner), tx(ws.projectId, ...ops));
    expect(r).toMatchObject({ ok: false, code: "invalid", message: expect.stringMatching(new RegExp(`^transaction is \\d+ bytes; at most ${TX_MAX_BYTES} are allowed$`)) });
    expect(await sqlOf(ws, (sql) => sql.exec("SELECT count(*) AS n FROM issues").one().n)).toBe(0);
    // Just under the cap passes this check: creates then meet the issue text cap (ISSUE_TEXT_MAX_BYTES in the domain's validation), and
    // comments, which no index holds, go through.
    expect(await submit(ws.stub, as(ws.owner), tx(ws.projectId, ...ops.slice(0, 7)))).toMatchObject({ ok: false, code: "invalid", message: expect.stringMatching(/^ops.0.description: /) });
    const [issue] = await createIssues(ws, 1);
    const comments: Op[] = Array.from({ length: 7 }, () => ({ kind: "comment.create", commentId: crypto.randomUUID(), issueId: issue!.id, body: description }));
    expect((await submit(ws.stub, as(ws.owner), tx(ws.projectId, ...comments))).ok).toBe(true);
  });

  it("a reused txId with a different body is answered conflict", async () => {
    const ws = await setup();
    const t = tx(ws.projectId, { kind: "issue.create", issueId: crypto.randomUUID(), projectId: ws.projectId, title: "First" });
    const first = await okSubmit(ws.stub, as(ws.owner), t);
    // The same transaction again is a replay with the same ack.
    expect(await okSubmit(ws.stub, as(ws.owner), t)).toMatchObject({ replay: true, created: first.created });
    // Another body, or another actor, under the same id: conflict, nothing written.
    const body = { ...t, ops: [{ ...t.ops[0]!, title: "Second" } as Op] };
    expect(await submit(ws.stub, as(ws.owner), body)).toMatchObject({ ok: false, code: "conflict", message: expect.stringMatching(/already applied with another actor or body/) });
    expect(await submit(ws.stub, as(ws.owner, CLIENT), t)).toMatchObject({ ok: false, code: "conflict" });
    expect(await sqlOf(ws, (sql) => sql.exec("SELECT title FROM issues").toArray())).toEqual([{ title: "First" }]);
  });
});

