// The invite flow the measuring scripts drive (invite-flow.ts): never a token in what it reports, and a link a
// failed run created is revoked.
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { inviteFlow, redactTokens, type Send } from "./invite-flow.ts";

const WS = "ws-1";
const LINK_ID = "11111111-2222-3333-4444-555555555555";
const TOKEN = "T".repeat(20) + "_-" + "a".repeat(21); // 43 characters of the token alphabet
const ORIGIN = "https://filigree.example";

type Sent = { method: string; path: string };

/** A fake Worker: the create, accept and remove answers, each overridable. */
function fakeSend(overrides: Partial<Record<"create" | "accept" | "remove" | "revoke", () => Response | Promise<Response>>> = {}) {
  const sent: Sent[] = [];
  const send: Send = async (method, path) => {
    sent.push({ method, path });
    if (method === "POST" && path === `/api/w/${WS}/invites`) {
      return overrides.create ? overrides.create() : Response.json({ url: `${ORIGIN}/invite/${TOKEN}`, id: LINK_ID }, { status: 201 });
    }
    if (method === "POST" && path === `/api/invites/${TOKEN}/accept`) {
      return overrides.accept ? overrides.accept() : Response.json({ workspaceId: WS, slug: "w" });
    }
    if (method === "DELETE" && path === `/api/w/${WS}/members/invitee`) {
      return overrides.remove ? overrides.remove() : Response.json({ ok: true });
    }
    if (method === "DELETE" && path === `/api/w/${WS}/invites/${LINK_ID}`) {
      return overrides.revoke ? overrides.revoke() : Response.json({ ok: true });
    }
    return new Response("unexpected", { status: 599 });
  };
  return { send, sent };
}

const run = (send: Send, steps: string[] = []) =>
  inviteFlow({
    send,
    workspaceId: WS,
    ownerToken: "owner-session",
    inviteeToken: "invitee-session",
    inviteeId: "invitee",
    around: (step, go) => {
      steps.push(step);
      return go();
    },
  });

const revoked = (sent: Sent[]) => sent.some((s) => s.method === "DELETE" && s.path === `/api/w/${WS}/invites/${LINK_ID}`);

describe("invite flow", () => {
  it("creates, accepts and removes, and revokes nothing on success", async () => {
    const { send, sent } = fakeSend();
    const steps: string[] = [];
    expect(await run(send, steps)).toEqual({ ok: true });
    expect(steps).toEqual(["create", "accept", "remove"]);
    expect(revoked(sent)).toBe(false);
  });

  it("a failing accept reports no token and revokes the link", async () => {
    // The worst case: an error body that echoes the request path.
    const { send, sent } = fakeSend({ accept: () => new Response(`upstream failed on /api/invites/${TOKEN}/accept`, { status: 500 }) });
    const result = await run(send);
    expect(result.ok).toBe(false);
    const message = result.ok ? "" : result.message;
    expect(message).not.toContain(TOKEN);
    expect(message).toContain("500");
    expect(message).toContain("/api/invites/<redacted>/accept");
    expect(revoked(sent)).toBe(true);
  });

  it("an accept that throws, or joins the wrong workspace, reports no token and revokes the link", async () => {
    for (const accept of [
      () => Promise.reject(new TypeError(`fetch failed for ${ORIGIN}/api/invites/${TOKEN}/accept`)),
      () => Response.json({ workspaceId: "other", slug: TOKEN }),
    ]) {
      const { send, sent } = fakeSend({ accept });
      const result = await run(send);
      expect(result.ok).toBe(false);
      expect(JSON.stringify(result)).not.toContain(TOKEN);
      expect(revoked(sent)).toBe(true);
    }
  });

  it("a failed removal revokes the link; a failed revocation is reported, still without the token", async () => {
    const { send, sent } = fakeSend({ remove: () => new Response("no", { status: 500 }), revoke: () => new Response(TOKEN, { status: 500 }) });
    const result = await run(send);
    expect(result.ok).toBe(false);
    const message = result.ok ? "" : result.message;
    expect(message).toMatch(/revoking it failed/);
    expect(message).not.toContain(TOKEN);
    expect(revoked(sent)).toBe(true);
  });

  it("a failed create reports no token; an answer without an id cannot be revoked and says so", async () => {
    const failed = fakeSend({ create: () => new Response(`bad ${TOKEN}`, { status: 500 }) });
    const r1 = await run(failed.send);
    expect(JSON.stringify(r1)).not.toContain(TOKEN);
    const noId = fakeSend({ create: () => Response.json({ url: `${ORIGIN}/invite/${TOKEN}` }, { status: 201 }) });
    const r2 = await run(noId.send);
    expect(r2.ok).toBe(false);
    expect(JSON.stringify(r2)).not.toContain(TOKEN);
    expect(noId.sent.map((s) => s.method + " " + s.path)).toEqual([`POST /api/w/${WS}/invites`]);
  });

  it("redactTokens hides every token-shaped run, and nothing shorter", () => {
    expect(redactTokens(`a ${TOKEN} b ${TOKEN}`)).toBe("a <redacted> b <redacted>");
    expect(redactTokens("11111111-2222-3333-4444-555555555555")).toBe("11111111-2222-3333-4444-555555555555");
  });
});

/** Answers measure-invite.ts as the Worker would, except that the accept fails with a body echoing its path. */
function fakeWorker(calls: string[]) {
  return (req: IncomingMessage, res: ServerResponse) => {
    const path = req.url ?? "";
    calls.push(`${req.method} ${path}`);
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (path === "/api/dev/session") return json(201, { cookie: "s".repeat(43) });
    if (req.method === "DELETE" && path.startsWith("/api/w/ws-1/members/")) return json(404, { error: "not_found" });
    if (req.method === "POST" && path === "/api/w/ws-1/invites") return json(201, { url: `http://${req.headers.host}/invite/${TOKEN}`, id: LINK_ID });
    if (req.method === "POST" && path.startsWith("/api/invites/")) return json(500, { error: "internal", path });
    if (req.method === "DELETE" && path === `/api/w/ws-1/invites/${LINK_ID}`) return json(200, { ok: true });
    if (path === "/api/auth/sign-out") return json(200, { ok: true });
    return json(599, { error: "unexpected" });
  };
}

describe("measure-invite.ts", () => {
  it("a failing accept prints no token, revokes the link and signs both sessions out", async () => {
    const calls: string[] = [];
    const server = createServer(fakeWorker(calls));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as { port: number };
    try {
      const script = fileURLToPath(new URL("./measure-invite.ts", import.meta.url));
      // `spawn`, not `spawnSync`: the fake Worker runs in this process, and a sync spawn would block it.
      const { status, stdout, stderr } = await new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
        const child = spawn(process.execPath, [script, "--url", `http://127.0.0.1:${port}`, "--workspace", "ws-1", "--user", "owner", "--runs", "1", "--gap-ms", "0"], {
          env: { ...process.env, DEV_ENDPOINTS_KEY: "test-key" },
        });
        let out = "";
        let err = "";
        child.stdout.on("data", (d: Buffer) => (out += d));
        child.stderr.on("data", (d: Buffer) => (err += d));
        child.on("close", (code: number | null) => resolve({ status: code, stdout: out, stderr: err }));
      });
      expect(status).toBe(1);
      expect(stdout + stderr).not.toContain(TOKEN);
      expect(stdout + stderr).not.toContain("s".repeat(43));
      expect(stderr).toContain("<redacted>");
      expect(calls).toContain(`DELETE /api/w/ws-1/invites/${LINK_ID}`);
      expect(calls.filter((c) => c === "POST /api/auth/sign-out")).toHaveLength(2);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }, 30_000);
});

