// Task 2.3: attachments through the R2 binding, on Miniflare's local R2. Every guard the Worker enforces,
// the counted put, the after-commit delete, and the off switch.
import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import type { Attachment, Role } from "@filigree/domain";
import { PROTOCOL_VERSION, ROWS_WRITTEN_BUDGET, workspaceObjectName, type Actor, type Op, type Transaction } from "@filigree/sync";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/app";
import { attachmentKey, attachmentLimits, MAX_FILE_BYTES } from "../src/config/attachments";
import type { Env } from "../src/env";
import { readUsage } from "../src/quota/object";
import { quotaStub } from "../src/quota/stub";
import { applyTransaction } from "../src/workspace/apply";
import { workspaceStub } from "../src/workspace/cross-project";
import { Hub } from "../src/workspace/hub";
import {
  addIssues,
  addMember,
  addProject,
  createWorkspace,
  okSubmit,
  openSocket,
  ORIGIN,
  resetQuota,
  sampleFile,
  signIn,
  SIGNATURES,
  streamOf,
  submit,
  type Stub,
} from "./helpers";

const uid = (prefix: string) => `${prefix}-${crypto.randomUUID().slice(0, 8)}`;
const as = (userId: string): Actor => ({ userId, via: null });
const tx = (projectId: string | null, ...ops: Op[]): Transaction => ({ id: crypto.randomUUID(), projectId, ops });

type Ws = { workspaceId: string; projectId: string; issueId: string; owner: string; ownerCookie: string; stub: Stub };

async function setup(): Promise<Ws> {
  const owner = uid("owner");
  const { workspaceId, projectId } = await createWorkspace(owner);
  const [issueId] = await addIssues(workspaceId, projectId, 1);
  return { workspaceId, projectId, issueId: issueId!, owner, ownerCookie: (await signIn(owner)).cookie, stub: workspaceStub(env, workspaceId) };
}

async function member(ws: Ws, role: Role = "member"): Promise<{ id: string; cookie: string }> {
  const id = uid(role);
  return { id, cookie: await addMember(ws.workspaceId, id, role) };
}

type UploadOptions = {
  issueId?: string | undefined;
  name?: string | null;
  /** The `Content-Length` header; null sends none. Default: the body's length. */
  length?: number | null;
  type?: string;
  /** Sent as a stream with no known length instead of a buffer. */
  stream?: boolean;
  env?: EnvOverrides;
};

/** Bindings and vars to override for one request; `undefined` removes one (`FILES: undefined`: no R2). */
type EnvOverrides = { [K in keyof Env]?: Env[K] | undefined };
const envWith = (over: EnvOverrides = {}) => ({ ...env, ...over }) as unknown as Env;

async function upload(ws: Ws, cookie: string, bytes: Uint8Array, opts: UploadOptions = {}): Promise<Response> {
  const headers: Record<string, string> = { cookie, origin: ORIGIN, "content-type": opts.type ?? "application/octet-stream" };
  const name = opts.name === undefined ? "file.bin" : opts.name;
  if (name !== null) headers["x-filename"] = encodeURIComponent(name);
  const length = opts.length === undefined ? bytes.length : opts.length;
  if (length !== null) headers["content-length"] = String(length);
  const req = new Request(`${ORIGIN}/api/w/${ws.workspaceId}/issues/${opts.issueId ?? ws.issueId}/attachments`, {
    method: "POST",
    headers,
    body: opts.stream === true ? streamOf(bytes) : bytes,
  });
  return app.fetch(req, envWith(opts.env));
}

async function uploaded(ws: Ws, cookie: string, bytes: Uint8Array, opts: UploadOptions = {}): Promise<Attachment> {
  const res = await upload(ws, cookie, bytes, opts);
  if (res.status !== 201) throw new Error(`upload → ${res.status} ${await res.text()}`);
  return (await res.json()) as Attachment;
}

async function download(ws: Ws, cookie: string, attachmentId: string, opts: { range?: string; env?: EnvOverrides } = {}): Promise<Response> {
  const headers: Record<string, string> = { cookie };
  if (opts.range !== undefined) headers.range = opts.range;
  return app.fetch(new Request(`${ORIGIN}/api/w/${ws.workspaceId}/files/${attachmentId}`, { headers }), envWith(opts.env));
}

const usage = () => runInDurableObject(quotaStub(env), (_i, state) => readUsage(state.storage.sql, Date.now()));
const storedKeys = async (ws: Ws) => (await env.FILES!.list({ prefix: `${ws.workspaceId}/att/` })).objects.map((o) => o.key);
const attachmentRows = (ws: Ws) =>
  runInDurableObject(ws.stub, (_i, state) => state.storage.sql.exec<Record<string, SqlStorageValue>>("SELECT * FROM attachments").toArray());

const png = (size = 100) => sampleFile(SIGNATURES.png, size);

beforeEach(resetQuota);
// The `console.error` spies of the failure tests must not silence later tests.
afterEach(() => {
  vi.restoreAllMocks();
});

describe("upload and download", () => {
  it("upload then download round-trips the bytes", async () => {
    const ws = await setup();
    const bytes = png(70_000);
    // The declared type is advisory: the stored type is the sniffed one.
    const row = await uploaded(ws, ws.ownerCookie, bytes, { name: "Screenshot 1.png", type: "application/pdf" });
    expect(row).toMatchObject({
      issueId: ws.issueId,
      projectId: ws.projectId,
      name: "Screenshot 1.png",
      contentType: "image/png",
      size: 70_000,
      uploaderId: ws.owner,
      removedAt: null,
    });
    expect(await storedKeys(ws)).toEqual([attachmentKey(ws.workspaceId, row.id)]);
    expect((await usage()).storedBytes).toBe(70_000);
    // Logged, so other clients get it by fan-out.
    const log = await runInDurableObject(ws.stub, (_i, state) =>
      state.storage.sql.exec<{ entity: string; action: string }>("SELECT entity, action FROM sync_log WHERE entity_id = ?", row.id).toArray(),
    );
    expect(log).toEqual([{ entity: "attachment", action: "insert" }]);

    const res = await download(ws, ws.ownerCookie, row.id);
    expect(res.status).toBe(200);
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes);
  });

  it("stores every allowlisted type as sniffed", async () => {
    const ws = await setup();
    const cases = [
      [SIGNATURES.png, "image/png"],
      [SIGNATURES.jpeg, "image/jpeg"],
      [SIGNATURES.gif, "image/gif"],
      [SIGNATURES.webp, "image/webp"],
      [SIGNATURES.mp4, "video/mp4"],
      [SIGNATURES.webm, "video/webm"],
      [SIGNATURES.pdf, "application/pdf"],
    ] as const;
    for (const [signature, type] of cases) {
      expect((await uploaded(ws, ws.ownerCookie, sampleFile(signature, 200))).contentType, type).toBe(type);
    }
  });

  it("download sends nosniff, the sandbox CSP, the right Content-Disposition and immutable caching", async () => {
    const ws = await setup();
    const image = await uploaded(ws, ws.ownerCookie, png(), { name: "Diagram (final).png" });
    const pdf = await uploaded(ws, ws.ownerCookie, sampleFile(SIGNATURES.pdf, 300), { name: "Préface d'été.pdf" });

    const a = await download(ws, ws.ownerCookie, image.id);
    expect(Object.fromEntries(a.headers)).toMatchObject({
      "content-type": "image/png",
      "content-length": "100",
      "x-content-type-options": "nosniff",
      "content-security-policy": "sandbox; default-src 'none'",
      "content-disposition": "inline; filename*=UTF-8''Diagram%20%28final%29.png",
      "cache-control": "private, max-age=31536000, immutable",
    });
    const b = await download(ws, ws.ownerCookie, pdf.id);
    expect(b.headers.get("content-type")).toBe("application/pdf");
    expect(b.headers.get("content-disposition")).toBe("attachment; filename*=UTF-8''Pr%C3%A9face%20d%27%C3%A9t%C3%A9.pdf");
    expect(b.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("a name is stored and served without bidi characters, ending in its sniffed type's extension", async () => {
    const ws = await setup();
    // A real PDF named to run as a script, and one whose right-to-left override shows `invoicetab.pdf`.
    const bat = await uploaded(ws, ws.ownerCookie, sampleFile(SIGNATURES.pdf, 300), { name: "invoice.bat" });
    const rlo = await uploaded(ws, ws.ownerCookie, sampleFile(SIGNATURES.pdf, 300), { name: "invoice\u202efdp.bat" });
    const jpeg = await uploaded(ws, ws.ownerCookie, png(), { name: "Shot.PNG" });
    expect([bat.name, rlo.name, jpeg.name]).toEqual(["invoice.bat.pdf", "invoicefdp.bat.pdf", "Shot.PNG"]);
    expect((await download(ws, ws.ownerCookie, bat.id)).headers.get("content-disposition")).toBe("attachment; filename*=UTF-8''invoice.bat.pdf");
    expect((await download(ws, ws.ownerCookie, rlo.id)).headers.get("content-disposition")).toBe("attachment; filename*=UTF-8''invoicefdp.bat.pdf");
  });

  it("a Range request gets 206", async () => {
    const ws = await setup();
    const bytes = sampleFile(SIGNATURES.mp4, 5000);
    const row = await uploaded(ws, ws.ownerCookie, bytes, { name: "clip.mp4" });

    const mid = await download(ws, ws.ownerCookie, row.id, { range: "bytes=100-199" });
    expect(mid.status).toBe(206);
    expect(mid.headers.get("content-range")).toBe("bytes 100-199/5000");
    expect(mid.headers.get("content-length")).toBe("100");
    expect(new Uint8Array(await mid.arrayBuffer())).toEqual(bytes.slice(100, 200));

    const open = await download(ws, ws.ownerCookie, row.id, { range: "bytes=4990-" });
    expect(open.headers.get("content-range")).toBe("bytes 4990-4999/5000");
    expect(new Uint8Array(await open.arrayBuffer())).toEqual(bytes.slice(4990));
    const suffix = await download(ws, ws.ownerCookie, row.id, { range: "bytes=-3" });
    expect(new Uint8Array(await suffix.arrayBuffer())).toEqual(bytes.slice(4997));

    const past = await download(ws, ws.ownerCookie, row.id, { range: "bytes=5000-" });
    expect(past.status).toBe(416);
    expect(past.headers.get("content-range")).toBe("bytes */5000");
  });

  it("upload and download refuse an issue the caller cannot see", async () => {
    const ws = await setup();
    const b = await member(ws);
    const privateId = await addProject(ws.workspaceId, "SEC", "private", [ws.owner]);
    const [secretIssue] = await addIssues(ws.workspaceId, privateId, 1);
    const secret = await uploaded(ws, ws.ownerCookie, png(), { issueId: secretIssue });

    const up = await upload(ws, b.cookie, png(), { issueId: secretIssue });
    expect(up.status).toBe(404);
    expect((await download(ws, b.cookie, secret.id)).status).toBe(404);
    // A missing issue reads the same.
    expect((await upload(ws, b.cookie, png(), { issueId: crypto.randomUUID() })).status).toBe(404);
    // A non-member never reaches the object.
    const outsider = await signIn(uid("outsider"));
    expect((await upload(ws, outsider.cookie, png())).status).toBe(403);
    expect((await download(ws, outsider.cookie, secret.id)).status).toBe(403);
    expect(await storedKeys(ws)).toEqual([attachmentKey(ws.workspaceId, secret.id)]);
  });

  it("a viewer cannot upload", async () => {
    const ws = await setup();
    const viewer = await member(ws, "viewer");
    const res = await upload(ws, viewer.cookie, png());
    expect(res.status).toBe(403);
    expect(await storedKeys(ws)).toEqual([]);
    expect((await usage()).classAMonth).toBe(0);
    // A viewer still downloads.
    const row = await uploaded(ws, ws.ownerCookie, png());
    expect((await download(ws, viewer.cookie, row.id)).status).toBe(200);
  });

  it("a removed attachment is 404 and left out of the snapshot", async () => {
    const ws = await setup();
    const kept = await uploaded(ws, ws.ownerCookie, png());
    const gone = await uploaded(ws, ws.ownerCookie, png());
    await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, { kind: "attachment.remove", attachmentId: gone.id }));
    expect((await download(ws, ws.ownerCookie, gone.id)).status).toBe(404);

    const snapshot = await app.fetch(
      new Request(`${ORIGIN}/api/w/${ws.workspaceId}/snapshot`, { headers: { cookie: ws.ownerCookie, "x-filigree-protocol": String(PROTOCOL_VERSION) } }),
      env,
    );
    const page = (await snapshot.json()) as { entities: { entity: string; rows: { id: string }[] }[] };
    expect(page.entities.find((e) => e.entity === "attachment")?.rows.map((r) => r.id)).toEqual([kept.id]);
  });
});

describe("each guard refuses", () => {
  it("invalid X-Filename → 400", async () => {
    const ws = await setup();
    for (const name of [null, "", "a/b.png", "..\\evil.png", "tab\there.png", "x".repeat(256)]) {
      const res = await upload(ws, ws.ownerCookie, png(), { name });
      expect(res.status, JSON.stringify(name)).toBe(400);
      expect(await res.json()).toEqual({ error: "invalid_filename" });
    }
    // Not valid percent-encoding.
    const req = new Request(`${ORIGIN}/api/w/${ws.workspaceId}/issues/${ws.issueId}/attachments`, {
      method: "POST",
      headers: { cookie: ws.ownerCookie, origin: ORIGIN, "x-filename": "%E0%A4%A", "content-length": "100" },
      body: png(),
    });
    expect((await app.fetch(req, env)).status).toBe(400);
    expect(await storedKeys(ws)).toEqual([]);
  });

  it("missing Content-Length → 411", async () => {
    const ws = await setup();
    const res = await upload(ws, ws.ownerCookie, png(), { length: null, stream: true });
    expect(res.status).toBe(411);
    expect(await res.json()).toEqual({ error: "length_required" });
  });

  it("over MAX_FILE_BYTES → 413", async () => {
    const ws = await setup();
    // Refused on the header alone, before any body is read: the declared length is over the cap.
    const res = await upload(ws, ws.ownerCookie, png(), { length: MAX_FILE_BYTES + 1, stream: true });
    expect(res.status).toBe(413);
    expect(await res.json()).toEqual({ error: "too_large", maxBytes: MAX_FILE_BYTES });
    expect((await usage()).classAMonth).toBe(0);
  });

  it("SVG, HTML and a renamed executable → 415 (whatever the declared type)", async () => {
    const ws = await setup();
    const cases: [readonly number[], string, string][] = [
      [SIGNATURES.svg, "drawing.svg", "image/svg+xml"],
      [SIGNATURES.svg, "drawing.png", "image/png"],
      [SIGNATURES.html, "page.html", "text/html"],
      [SIGNATURES.html, "page.pdf", "application/pdf"],
      [SIGNATURES.exe, "photo.png", "image/png"],
      [SIGNATURES.matroska, "movie.webm", "video/webm"],
      [[], "empty.png", "image/png"],
    ];
    for (const [signature, name, type] of cases) {
      const res = await upload(ws, ws.ownerCookie, sampleFile(signature, Math.max(signature.length, signature.length === 0 ? 0 : 200)), { name, type });
      expect(res.status, name).toBe(415);
    }
    expect(await storedKeys(ws)).toEqual([]);
    expect((await usage()).classAMonth).toBe(0);
  });

  it.each([
    ["USER_UPLOADS_PER_HOUR", "user_uploads_per_hour"],
    ["DEPLOYMENT_UPLOADS_PER_DAY", "deployment_uploads_per_day"],
    ["MONTHLY_UPLOADS", "monthly_uploads"],
  ] as const)("each upload rate and monthly cap → 429 with its limit name: %s", async (variable, limit) => {
    const ws = await setup();
    const lowered = { [variable]: "1" };
    await uploaded(ws, ws.ownerCookie, png(), { env: lowered });
    const res = await upload(ws, ws.ownerCookie, png(), { env: lowered });
    expect(res.status).toBe(429);
    expect(await res.json()).toEqual({ error: "attachments_limit", limit });
    expect(await storedKeys(ws)).toHaveLength(1);
  });

  it("parallel uploads stop exactly at a cap", async () => {
    const ws = await setup();
    const lowered = { USER_UPLOADS_PER_HOUR: "3" };
    const answers = await Promise.all(Array.from({ length: 6 }, () => upload(ws, ws.ownerCookie, png(), { env: lowered })));
    expect(answers.map((r) => r.status).sort()).toEqual([201, 201, 201, 429, 429, 429]);
    expect(await storedKeys(ws)).toHaveLength(3);
    expect((await usage()).storedBytes).toBe(300);
  });

  it("MONTHLY_DOWNLOADS → 503 monthly_downloads (a ranged read counts as one)", async () => {
    const ws = await setup();
    const row = await uploaded(ws, ws.ownerCookie, png(1000));
    const lowered = { MONTHLY_DOWNLOADS: "2" };
    expect((await download(ws, ws.ownerCookie, row.id, { env: lowered })).status).toBe(200);
    expect((await download(ws, ws.ownerCookie, row.id, { range: "bytes=0-9", env: lowered })).status).toBe(206);
    const res = await download(ws, ws.ownerCookie, row.id, { env: lowered });
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "attachments_limit", limit: "monthly_downloads" });
  });

  it("over STORAGE_CAP_BYTES → 507", async () => {
    const ws = await setup();
    const lowered = { STORAGE_CAP_BYTES: "250" };
    await uploaded(ws, ws.ownerCookie, png(200), { env: lowered });
    const res = await upload(ws, ws.ownerCookie, png(51), { env: lowered });
    expect(res.status).toBe(507);
    expect(await res.json()).toEqual({ error: "attachments_limit", limit: "storage" });
    // What fits still goes in.
    await uploaded(ws, ws.ownerCookie, png(50), { env: lowered });
    expect((await usage()).storedBytes).toBe(250);
  });

  it("a var lowers a cap but cannot raise it", async () => {
    expect(attachmentLimits({})).toEqual({
      maxFileBytes: 10 * 1024 * 1024,
      storageCapBytes: 8 * 1024 ** 3,
      monthlyUploads: 500_000,
      monthlyDownloads: 5_000_000,
      userUploadsPerHour: 30,
      deploymentUploadsPerDay: 300,
    });
    const limits = attachmentLimits({
      USER_UPLOADS_PER_HOUR: "5",
      DEPLOYMENT_UPLOADS_PER_DAY: "100000",
      MONTHLY_UPLOADS: 400,
      MAX_FILE_BYTES: "99999999999",
      STORAGE_CAP_BYTES: "1.5",
      MONTHLY_DOWNLOADS: "-1",
    });
    expect(limits).toEqual({
      maxFileBytes: 10 * 1024 * 1024,
      storageCapBytes: 8 * 1024 ** 3,
      monthlyUploads: 400,
      monthlyDownloads: 5_000_000,
      userUploadsPerHour: 5,
      deploymentUploadsPerDay: 300,
    });
    for (const invalid of ["", " 5", "5 ", "0x10", "1e3", "abc", null, -3, 2.5]) {
      expect(attachmentLimits({ USER_UPLOADS_PER_HOUR: invalid }).userUploadsPerHour, String(invalid)).toBe(30);
    }
    // Through the route: a lowered file cap is enforced.
    const ws = await setup();
    expect((await upload(ws, ws.ownerCookie, png(100), { env: { MAX_FILE_BYTES: "99" } })).status).toBe(413);
    expect((await upload(ws, ws.ownerCookie, png(100), { env: { MAX_FILE_BYTES: "100" } })).status).toBe(201);
  });

  it("a var of 0 switches that path off", async () => {
    const ws = await setup();
    const row = await uploaded(ws, ws.ownerCookie, png());
    for (const variable of ["USER_UPLOADS_PER_HOUR", "DEPLOYMENT_UPLOADS_PER_DAY", "MONTHLY_UPLOADS"]) {
      expect((await upload(ws, ws.ownerCookie, png(), { env: { [variable]: "0" } })).status, variable).toBe(429);
    }
    expect((await upload(ws, ws.ownerCookie, png(), { env: { STORAGE_CAP_BYTES: "0" } })).status).toBe(507);
    expect((await upload(ws, ws.ownerCookie, png(), { env: { MAX_FILE_BYTES: "0" } })).status).toBe(413);
    expect((await download(ws, ws.ownerCookie, row.id, { env: { MONTHLY_DOWNLOADS: "0" } })).status).toBe(503);
    expect(await storedKeys(ws)).toHaveLength(1);
  });
});

describe("failures", () => {
  it("a body longer than Content-Length aborts the put (no object, reservation released)", async () => {
    const ws = await setup();
    const longer = await upload(ws, ws.ownerCookie, png(5000), { length: 1000, stream: true });
    expect(longer.status).toBe(400);
    expect(await longer.json()).toEqual({ error: "length_mismatch" });
    // Shorter fails the same way.
    const shorter = await upload(ws, ws.ownerCookie, png(500), { length: 1000, stream: true });
    expect(shorter.status).toBe(400);
    expect(await storedKeys(ws)).toEqual([]);
    expect(await attachmentRows(ws)).toEqual([]);
    const u = await usage();
    expect(u.storedBytes).toBe(0);
    // The attempts still count against the rate limits.
    expect([u.classAMonth, u.uploadsDay]).toEqual([2, 2]);
  });

  it("a failed put deletes the key and releases", async () => {
    const ws = await setup();
    const real = env.FILES!;
    const deleted: string[] = [];
    const failing = {
      put: async (key: string, value: ReadableStream) => {
        // R2 may have stored the object before the error reaches the Worker.
        await real.put(key, value);
        throw new Error("R2 is down");
      },
      delete: async (key: string) => {
        deleted.push(key);
        await real.delete(key);
      },
    } as unknown as R2Bucket;
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await upload(ws, ws.ownerCookie, png(3000), { env: { FILES: failing } });
    expect(res.status).toBe(502);
    expect(deleted).toHaveLength(1);
    expect(deleted[0]).toMatch(new RegExp(`^${ws.workspaceId}/att/[0-9a-f-]{36}$`));
    expect(await storedKeys(ws)).toEqual([]);
    expect(await attachmentRows(ws)).toEqual([]);
    expect((await usage()).storedBytes).toBe(0);
  });

  it("a put that fails without reading the body still answers", async () => {
    const ws = await setup();
    const failing = { put: () => Promise.reject(new Error("refused")), delete: () => Promise.resolve() } as unknown as R2Bucket;
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await upload(ws, ws.ownerCookie, png(200_000), { env: { FILES: failing }, stream: true });
    expect(res.status).toBe(502);
    expect((await usage()).storedBytes).toBe(0);
  });

  it("a failed reserve releases nothing", async () => {
    const ws = await setup();
    const release = vi.fn();
    const lost = { getByName: () => ({ reserve: () => Promise.reject(new Error("answer lost")), release }) };
    vi.spyOn(console, "error").mockImplementation(() => {});
    const res = await upload(ws, ws.ownerCookie, png(), { env: { QUOTA: lost as unknown as Env["QUOTA"] } });
    expect(res.status).toBe(503);
    expect(release).not.toHaveBeenCalled();
    expect(await storedKeys(ws)).toEqual([]);
  });

  it("a failed add deletes the object and releases the reservation", async () => {
    const ws = await setup();
    const real = env.WORKSPACE;
    const refusing = {
      getByName: (name: string) => {
        const stub = real.getByName(name);
        return {
          uploadTarget: (userId: string, issueId: string) => stub.uploadTarget(userId, issueId),
          downloadTarget: (userId: string, attachmentId: string) => stub.downloadTarget(userId, attachmentId),
          hostOfProject: (projectId: string) => stub.hostOfProject(projectId),
          submit: async () => ({ ok: false, code: "conflict", message: "something changed" }),
        };
      },
    };
    const res = await upload(ws, ws.ownerCookie, png(400), { env: { WORKSPACE: refusing as unknown as Env["WORKSPACE"] } });
    expect(res.status).toBe(409);
    expect(await storedKeys(ws)).toEqual([]);
    expect((await usage()).storedBytes).toBe(0);

    // A lost answer whose add did not commit is cleaned up the same way.
    const throwing = {
      getByName: (name: string) => {
        const stub = real.getByName(name);
        return {
          uploadTarget: (userId: string, issueId: string) => stub.uploadTarget(userId, issueId),
          downloadTarget: (userId: string, attachmentId: string) => stub.downloadTarget(userId, attachmentId),
          hostOfProject: (projectId: string) => stub.hostOfProject(projectId),
          submit: () => Promise.reject(new Error("answer lost")),
        };
      },
    };
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect((await upload(ws, ws.ownerCookie, png(400), { env: { WORKSPACE: throwing as unknown as Env["WORKSPACE"] } })).status).toBe(500);
    expect(await storedKeys(ws)).toEqual([]);
    expect((await usage()).storedBytes).toBe(0);
  });
});

describe("the ops", () => {
  it("attachment.add over the socket is invalid", async () => {
    const ws = await setup();
    const sock = await openSocket(ws.workspaceId, ws.ownerCookie);
    sock.send({ t: "hello", v: PROTOCOL_VERSION, object: workspaceObjectName(ws.workspaceId), lastSyncId: 0 });
    await sock.next((m) => m.t === "caught-up");
    const t = tx(ws.projectId, { kind: "attachment.add", attachmentId: crypto.randomUUID(), issueId: ws.issueId, name: "x.png", contentType: "image/png", size: 10 });
    sock.sendRaw(JSON.stringify({ t: "tx", tx: t }));
    expect(await sock.next((m) => m.t === "reject")).toMatchObject({ t: "reject", txId: t.id, code: "invalid" });
    expect(await attachmentRows(ws)).toEqual([]);
    sock.close();
  });

  it("without the FILES binding, attachment.add is invalid", async () => {
    const ws = await setup();
    const t = tx(ws.projectId, { kind: "attachment.add", attachmentId: crypto.randomUUID(), issueId: ws.issueId, name: "x.png", contentType: "image/png", size: 10 });
    const [off, on] = await runInDurableObject(ws.stub, (_i, state) => [
      applyTransaction(state.storage, as(ws.owner), t, Date.now(), undefined, { attachments: false }),
      applyTransaction(state.storage, as(ws.owner), { ...t, id: crypto.randomUUID() }, Date.now(), undefined, { attachments: true }),
    ]);
    expect(off).toMatchObject({ ok: false, code: "invalid" });
    expect(on).toMatchObject({ ok: true });
  });

  it("without the FILES binding the hub's commit refuses attachment.add (the wiring, not only apply's option)", async () => {
    const ws = await setup();
    const add = () =>
      tx(ws.projectId, { kind: "attachment.add", attachmentId: crypto.randomUUID(), issueId: ws.issueId, name: "x.png", contentType: "image/png", size: 10 });
    const [off, on] = await runInDurableObject(ws.stub, (_i, state) => [
      new Hub(state, {}).commit(as(ws.owner), add()),
      new Hub(state, { FILES: env.FILES! }).commit(as(ws.owner), add()),
    ]);
    expect(off).toMatchObject({ ok: false, code: "invalid" });
    expect(on).toMatchObject({ ok: true });
  });

  it("a step after the commit that throws never takes the answer away", async () => {
    const ws = await setup();
    const admin = await member(ws, "admin");
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    // Demoting an admin revokes their invite links after the commit; here that step throws.
    const demote = tx(null, { kind: "member.setRole", userId: admin.id, role: "member" });
    const result = await runInDurableObject(ws.stub, (_i, state) =>
      new Hub(state, {}, () => {
        throw new Error("D1 is down");
      }).commit(as(ws.owner), demote),
    );
    expect(result).toMatchObject({ ok: true, invitersDemoted: [admin.id] });
    expect(spy.mock.calls.some((args) => String(args[0]).includes("revoking a demoted inviter's links failed"))).toBe(true);
  });

  it("attachment.remove deletes the object and subtracts its bytes, on the socket path", async () => {
    const ws = await setup();
    const b = await member(ws);
    const kept = await uploaded(ws, ws.ownerCookie, png(300));
    const gone = await uploaded(ws, ws.ownerCookie, png(700));
    expect((await usage()).storedBytes).toBe(1000);

    // A member removes another member's file: any role that may edit the issue.
    const sock = await openSocket(ws.workspaceId, b.cookie);
    sock.send({ t: "hello", v: PROTOCOL_VERSION, object: workspaceObjectName(ws.workspaceId), lastSyncId: 0 });
    await sock.next((m) => m.t === "caught-up");
    const t = tx(ws.projectId, { kind: "attachment.remove", attachmentId: gone.id });
    sock.send({ t: "tx", tx: t });
    expect(await sock.next((m) => m.t === "ack" || m.t === "reject")).toMatchObject({ t: "ack", txId: t.id });
    sock.close();

    await vi.waitFor(async () => {
      expect(await storedKeys(ws)).toEqual([attachmentKey(ws.workspaceId, kept.id)]);
      expect((await usage()).storedBytes).toBe(300);
    });
    const row = (await attachmentRows(ws)).find((r) => r.id === gone.id);
    expect(row?.removed_at).toEqual(expect.any(Number));
  });

  it("attachment.remove deletes the object and subtracts its bytes, on the submit path", async () => {
    const ws = await setup();
    const gone = await uploaded(ws, ws.ownerCookie, png(700));
    const t = tx(ws.projectId, { kind: "attachment.remove", attachmentId: gone.id });
    await okSubmit(ws.stub, as(ws.owner), t);
    await vi.waitFor(async () => {
      expect(await storedKeys(ws)).toEqual([]);
      expect((await usage()).storedBytes).toBe(0);
    });
    // Again: a no-op, nothing subtracted twice.
    await okSubmit(ws.stub, as(ws.owner), tx(ws.projectId, { kind: "attachment.remove", attachmentId: gone.id }));
    await okSubmit(ws.stub, as(ws.owner), t); // a replay
    expect((await usage()).storedBytes).toBe(0);
  });

  it("a viewer removes only what they uploaded", async () => {
    const ws = await setup();
    const viewer = await member(ws, "viewer");
    const theirs = await uploaded(ws, ws.ownerCookie, png());
    const r = await submit(ws.stub, as(viewer.id), tx(ws.projectId, { kind: "attachment.remove", attachmentId: theirs.id }));
    expect(r).toMatchObject({ ok: false, code: "forbidden" });
  });

  it("rows written stay in budget (both ops)", async () => {
    const ws = await setup();
    const attachmentId = crypto.randomUUID();
    const add = tx(ws.projectId, { kind: "attachment.add", attachmentId, issueId: ws.issueId, name: "a.png", contentType: "image/png", size: 10 });
    const remove = tx(ws.projectId, { kind: "attachment.remove", attachmentId });
    const again = tx(ws.projectId, { kind: "attachment.remove", attachmentId });
    const rows = await runInDurableObject(ws.stub, (_i, state) =>
      [add, remove, again].map((t) => {
        const r = applyTransaction(state.storage, as(ws.owner), t, Date.now(), undefined, { attachments: true });
        if (!r.ok) throw new Error(r.message);
        return r.rowsWritten;
      }),
    );
    expect(rows).toEqual([ROWS_WRITTEN_BUDGET["attachment.add"], ROWS_WRITTEN_BUDGET["attachment.remove"], 1]);
    expect([ROWS_WRITTEN_BUDGET["attachment.add"], ROWS_WRITTEN_BUDGET["attachment.remove"]]).toEqual([4, 3]);
  });
});

describe("the off switch", () => {
  it("without the FILES binding, upload, download and avatar routes return 501 attachments_disabled", async () => {
    const ws = await setup();
    const row = await uploaded(ws, ws.ownerCookie, png());
    const off = { FILES: undefined };
    const requests = [
      upload(ws, ws.ownerCookie, png(), { env: off }),
      download(ws, ws.ownerCookie, row.id, { env: off }),
      app.fetch(
        new Request(`${ORIGIN}/api/me/avatar`, { method: "PUT", headers: { cookie: ws.ownerCookie, origin: ORIGIN, "content-length": "100" }, body: png() }),
        envWith(off),
      ),
      app.fetch(new Request(`${ORIGIN}/api/avatars/${ws.owner}?v=1`, { headers: { cookie: ws.ownerCookie } }), envWith(off)),
    ];
    for (const res of await Promise.all(requests)) {
      expect(res.status).toBe(501);
      expect(await res.json()).toEqual({ error: "attachments_disabled" });
    }
  });
});
