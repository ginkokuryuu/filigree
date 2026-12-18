// Shared worker-test helpers. A plain module of exported helpers; later tasks add theirs here.
import { evictDurableObject, runInDurableObject } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import type { Role } from "@filigree/domain";
import { parseServerMessage, type Actor, type ClientMessage, type ServerMessage, type Transaction } from "@filigree/sync";
import { createDevSession } from "../src/auth/session";
import type { ApplyResult } from "../src/workspace/apply";
import { quotaStub } from "../src/quota/stub";
import { workspaceStub } from "../src/workspace/cross-project";
import type { WorkspaceObject } from "../src/workspace/object";

/** The origin every test request is made against (the Worker's own origin). */
export const ORIGIN = "https://filigree.test";

export type Stub = DurableObjectStub<WorkspaceObject>;

/** A verified user `userId` (created if missing) with a fresh session. `cookie` is the `Cookie` header value. */
export async function signIn(userId: string): Promise<{ cookie: string }> {
  const { token } = await createDevSession(env.DB, userId);
  return { cookie: `__Host-filigree_session=${token}` };
}

/** Inserts a verified user if missing (no session). */
export async function ensureUser(userId: string): Promise<void> {
  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO user (id, name, email, email_verified, image, created_at, updated_at) VALUES (?, ?, ?, 1, NULL, ?, ?) ON CONFLICT (id) DO NOTHING",
  )
    .bind(userId, userId, `${userId}@dev.invalid`, now, now)
    .run();
}

/**
 * A new workspace owned by `owner`: the D1 directory rows (`workspaces`, `workspace_memberships`)
 * and the object's `init`, whose first project has the key `WEB`.
 */
export async function createWorkspace(owner: string): Promise<{ workspaceId: string; projectId: string; projectKey: string }> {
  const workspaceId = crypto.randomUUID();
  const projectKey = "WEB";
  await ensureUser(owner);
  await env.DB.batch([
    env.DB.prepare("INSERT INTO workspaces (id, name, slug, created_by, created_at) VALUES (?, ?, ?, ?, ?)").bind(
      workspaceId,
      `Workspace ${workspaceId}`,
      workspaceId,
      owner,
      Date.now(),
    ),
    env.DB.prepare("INSERT INTO workspace_memberships (workspace_id, user_id) VALUES (?, ?)").bind(workspaceId, owner),
  ]);
  const stub = workspaceStub(env, workspaceId);
  await stub.init({
    workspaceId,
    owner: { userId: owner, name: owner, image: null },
    firstProject: { key: projectKey, name: "Web" },
  });
  const projectId = await runInDurableObject(
    stub,
    (_instance, state) =>
      state.storage.sql.exec<{ id: string }>("SELECT id FROM projects WHERE key = ?", projectKey).one().id,
  );
  return { workspaceId, projectId, projectKey };
}

/**
 * A workspace member written straight into the D1 directory and the object's `members` table (no
 * sync_log, no visibility refresh). Returns their session cookie.
 */
export async function addMember(workspaceId: string, userId: string, role: Role = "member"): Promise<string> {
  await ensureUser(userId);
  await env.DB.prepare("INSERT INTO workspace_memberships (workspace_id, user_id) VALUES (?, ?)")
    .bind(workspaceId, userId)
    .run();
  await runInDurableObject(workspaceStub(env, workspaceId), (_instance, state) => {
    state.storage.sql.exec(
      "INSERT INTO members (user_id, role, name, image, joined_at) VALUES (?, ?, ?, NULL, 0)",
      userId,
      role,
      userId,
    );
  });
  return (await signIn(userId)).cookie;
}

/** A project with its counter, one unstarted state and the given project members (no sync_log). Returns its id. */
export async function addProject(
  workspaceId: string,
  key: string,
  visibility: "workspace" | "private",
  memberIds: readonly string[] = [],
): Promise<string> {
  const projectId = crypto.randomUUID();
  await runInDurableObject(workspaceStub(env, workspaceId), (_instance, state) => {
    const sql = state.storage.sql;
    sql.exec(
      "INSERT INTO projects (id, key, name, visibility, created_at, archived_at) VALUES (?, ?, ?, ?, 0, NULL)",
      projectId,
      key,
      key,
      visibility,
    );
    sql.exec("INSERT INTO counters (project_id, issue_counter) VALUES (?, 0)", projectId);
    sql.exec(
      "INSERT INTO workflow_states (id, project_id, name, category, position) VALUES (?, ?, 'Todo', 'unstarted', 0)",
      crypto.randomUUID(),
      projectId,
    );
    for (const userId of memberIds) {
      sql.exec("INSERT INTO project_members (project_id, user_id) VALUES (?, ?)", projectId, userId);
    }
  });
  return projectId;
}

/** `n` issues in `projectId` with random ids, written straight into `issues` (no sync_log). Returns their ids. */
export async function addIssues(
  workspaceId: string,
  projectId: string,
  n: number,
  description: (i: number) => string = () => "",
): Promise<string[]> {
  return runInDurableObject(workspaceStub(env, workspaceId), (_instance, state) => {
    const sql = state.storage.sql;
    const start = sql.exec<{ n: number }>("SELECT COALESCE(MAX(number), 0) AS n FROM issues WHERE project_id = ?", projectId).one().n;
    const ids: string[] = [];
    for (let i = 0; i < n; i++) {
      const id = crypto.randomUUID();
      sql.exec(
        `INSERT INTO issues (id, project_id, number, title, description, state_id, assignee_id, creator_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, 'state', NULL, 'creator', 0, 0)`,
        id,
        projectId,
        start + i + 1,
        `Issue ${start + i + 1}`,
        description(i),
      );
      ids.push(id);
    }
    return ids;
  });
}

// `Change.data` is typed as JSON scalars (Task 3.10), so the stub's result types as `ApplyResult` without a cast.
export const submit = (stub: Stub, actor: Actor, t: Transaction): Promise<ApplyResult> => stub.submit(actor, t);

export async function okSubmit(stub: Stub, actor: Actor, t: Transaction) {
  const r = await submit(stub, actor, t);
  if (!r.ok) throw new Error(`expected ok, got ${r.code}: ${r.message}`);
  return r;
}

/**
 * A request to the Worker's entry point as the web app makes it: the session cookie when given, and
 * `Origin` on every non-GET request (requireSameOrigin). `body` is sent as JSON.
 */
export function api(method: "GET" | "POST" | "DELETE", path: string, cookie: string | null = null, body?: unknown): Promise<Response> {
  const headers: Record<string, string> = {};
  if (cookie !== null) headers.cookie = cookie;
  if (method !== "GET") headers.origin = ORIGIN;
  if (body !== undefined) headers["content-type"] = "application/json";
  return exports.default.fetch(
    new Request(`${ORIGIN}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }), redirect: "manual" }),
  );
}

/** One call a `countingD1` binding saw: the method, and the SQL of its statement(s). */
export type D1Call = { kind: "first" | "all" | "raw" | "run" | "batch"; sql: string[] };

/**
 * A D1 binding that records every round trip it makes (`calls`), for tests that pin a route's I/O shape.
 * `shape()` gives "read" for a statement read or a batch of SELECTs only, `write:<method>` for anything else.
 */
export function countingD1(target: D1Database): { db: D1Database; calls: D1Call[]; shape: () => string[]; reset: () => void } {
  const calls: D1Call[] = [];
  function instrument(stmt: D1PreparedStatement, sql: string): D1PreparedStatement {
    const s = stmt as unknown as Record<string, (...args: unknown[]) => unknown>;
    for (const kind of ["first", "all", "raw", "run"] as const) {
      const original = s[kind]!.bind(stmt);
      s[kind] = (...args: unknown[]) => {
        calls.push({ kind, sql: [sql] });
        return original(...args);
      };
    }
    const bind = s.bind!.bind(stmt);
    s.bind = (...args: unknown[]) => instrument(bind(...args) as D1PreparedStatement, sql);
    Object.defineProperty(stmt, "sqlText", { value: sql });
    return stmt;
  }
  const db = new Proxy(target, {
    get(t, prop) {
      if (prop === "prepare") return (sql: string) => instrument(t.prepare(sql), sql);
      if (prop === "batch") {
        return (stmts: D1PreparedStatement[]) => {
          calls.push({ kind: "batch", sql: stmts.map((s) => (s as unknown as { sqlText: string }).sqlText) });
          return t.batch(stmts);
        };
      }
      const value = Reflect.get(t, prop) as unknown;
      return typeof value === "function" ? value.bind(t) : value;
    },
  });
  return {
    db,
    calls,
    shape: () => calls.map((c) => (c.kind !== "run" && c.sql.every((s) => /^\s*SELECT\b/i.test(s)) ? "read" : `write:${c.kind}`)),
    reset: () => void calls.splice(0),
  };
}

/** A workspace object namespace that records the name of every RPC method called on its stubs (`rpcs`). */
export function countingObjects(target: DurableObjectNamespace<WorkspaceObject>): { ns: DurableObjectNamespace<WorkspaceObject>; rpcs: string[] } {
  const rpcs: string[] = [];
  const wrap = (stub: Stub): Stub =>
    new Proxy(stub, {
      get(t, prop) {
        const value = Reflect.get(t, prop) as unknown;
        if (typeof prop !== "string" || typeof value !== "function") return value;
        return (...args: unknown[]) => {
          rpcs.push(prop);
          return Reflect.apply(value, t, args) as unknown; // not `.apply`: the stub would send it as an RPC
        };
      },
    });
  const ns = new Proxy(target, {
    get(t, prop) {
      if (prop === "getByName") return (...args: Parameters<typeof t.getByName>) => wrap(t.getByName(...args));
      const value = Reflect.get(t, prop) as unknown;
      return typeof value === "function" ? value.bind(t) : value;
    },
  });
  return { ns, rpcs };
}

/**
 * A workspace object namespace whose stubs run `before[method]` (once, the first time) before forwarding that RPC: a test
 * drives an interleaving, such as a removal landing between a route's D1 read and its object call.
 */
export function hookedObjects(
  target: DurableObjectNamespace<WorkspaceObject>,
  before: Record<string, () => Promise<unknown>>,
): DurableObjectNamespace<WorkspaceObject> {
  const pending = new Map(Object.entries(before));
  const wrap = (stub: Stub): Stub =>
    new Proxy(stub, {
      get(t, prop) {
        const value = Reflect.get(t, prop) as unknown;
        if (typeof prop !== "string" || typeof value !== "function") return value;
        return async (...args: unknown[]) => {
          const hook = pending.get(prop);
          pending.delete(prop);
          if (hook !== undefined) await hook();
          return Reflect.apply(value, t, args) as unknown;
        };
      },
    });
  return new Proxy(target, {
    get(t, prop) {
      if (prop === "getByName") return (...args: Parameters<typeof t.getByName>) => wrap(t.getByName(...args));
      const value = Reflect.get(t, prop) as unknown;
      return typeof value === "function" ? value.bind(t) : value;
    },
  });
}

export type UpgradeOptions = {
  /** The `Origin` header; null sends none. Default: `ORIGIN`. */
  origin?: string | null;
  headers?: Record<string, string>;
  /** The upgrade URL's query, without `?`. */
  query?: string;
};

/** `GET /api/w/:workspaceId/sync` with `Upgrade: websocket`, through the Worker's entry point. */
export function syncUpgrade(workspaceId: string, cookie: string, opts: UpgradeOptions = {}): Promise<Response> {
  const origin = opts.origin === undefined ? ORIGIN : opts.origin;
  return exports.default.fetch(
    new Request(`${ORIGIN}/api/w/${workspaceId}/sync${opts.query === undefined ? "" : `?${opts.query}`}`, {
      headers: { upgrade: "websocket", cookie, ...(origin === null ? {} : { origin }), ...opts.headers },
    }),
  );
}

/** Opens a sync socket; throws unless the upgrade succeeds. */
export async function openSocket(workspaceId: string, cookie: string, opts: UpgradeOptions = {}): Promise<TestSocket> {
  const res = await syncUpgrade(workspaceId, cookie, opts);
  if (res.status !== 101 || !res.webSocket) throw new Error(`upgrade failed: ${res.status} ${await res.text()}`);
  return new TestSocket(res.webSocket);
}

const DEFAULT_TIMEOUT_MS = 5_000;

/**
 * The client end of a sync socket. Every frame is buffered as it arrives, so a test never misses
 * one that came before it started waiting; `next` consumes the buffer in order.
 */
export class TestSocket {
  /** Every frame received, in order, raw. */
  readonly frames: string[] = [];
  /** Resolves when the socket closes. */
  readonly closed: Promise<{ code: number; reason: string }>;
  private readonly queue: string[] = [];
  private closeInfo: { code: number; reason: string } | null = null;
  private wake: (() => void) | null = null;

  constructor(private readonly ws: WebSocket) {
    let resolveClosed!: (info: { code: number; reason: string }) => void;
    this.closed = new Promise((resolve) => (resolveClosed = resolve));
    ws.accept();
    ws.addEventListener("message", (e) => {
      const raw = typeof e.data === "string" ? e.data : new TextDecoder().decode(e.data as ArrayBuffer);
      this.frames.push(raw);
      this.queue.push(raw);
      this.wake?.();
    });
    ws.addEventListener("close", (e) => {
      this.closeInfo = { code: e.code, reason: e.reason };
      resolveClosed(this.closeInfo);
      this.wake?.();
    });
  }

  send(msg: ClientMessage): void {
    this.ws.send(JSON.stringify(msg));
  }

  sendRaw(frame: string): void {
    this.ws.send(frame);
  }

  close(): void {
    this.ws.close(1000, "done");
  }

  /** The next buffered frame matching `predicate`; earlier non-matching frames are skipped (they stay in `frames`). */
  async nextRaw(predicate: (raw: string) => boolean = () => true, timeoutMs = DEFAULT_TIMEOUT_MS): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      while (this.queue.length > 0) {
        const raw = this.queue.shift()!;
        if (predicate(raw)) return raw;
      }
      if (this.closeInfo) throw new Error(`socket closed (${this.closeInfo.code} ${this.closeInfo.reason}) while waiting`);
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`timed out after ${timeoutMs} ms; received: ${this.frames.map((f) => f.slice(0, 120)).join(" | ")}`);
      }
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, remaining);
        this.wake = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      this.wake = null;
    }
  }

  /** The next message matching `predicate` (default: the next message). */
  async next(predicate?: (m: ServerMessage) => boolean, timeoutMs?: number): Promise<ServerMessage> {
    const raw = await this.nextRaw((r) => !predicate || predicate(parseServerMessage(r)), timeoutMs);
    return parseServerMessage(raw);
  }
}

// --- files (Task 2.3) ---

const ascii = (s: string): number[] => [...s].map((ch) => ch.charCodeAt(0));

/** The first bytes of each allowlisted type, and of files that must be refused. */
export const SIGNATURES = {
  png: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  jpeg: [0xff, 0xd8, 0xff, 0xe0],
  gif: ascii("GIF89a"),
  webp: [...ascii("RIFF"), 0x24, 0, 0, 0, ...ascii("WEBPVP8 ")],
  mp4: [0, 0, 0, 0x18, ...ascii("ftypisom"), 0, 0, 2, 0],
  webm: [0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0xf7, 0x81, 0x01, 0x42, 0x82, 0x84, ...ascii("webm")],
  pdf: ascii("%PDF-1.7\n"),
  svg: ascii('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
  html: ascii("<!doctype html><html><script>alert(1)</script></html>"),
  exe: [0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00],
  matroska: [0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x88, ...ascii("matroska")],
} as const;

/** `size` bytes: `signature`, then a repeating filler. */
export function sampleFile(signature: readonly number[], size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  for (let i = 0; i < size; i++) bytes[i] = i < signature.length ? signature[i]! : (i * 7) % 251;
  return bytes;
}

/** A stream of `bytes` in chunks of `chunk`, with no known length. */
export function streamOf(bytes: Uint8Array, chunk = 64): ReadableStream<Uint8Array> {
  let at = 0;
  return new ReadableStream({
    pull(controller) {
      if (at >= bytes.length) {
        controller.close();
        return;
      }
      controller.enqueue(bytes.slice(at, at + chunk));
      at += chunk;
    },
  });
}

/**
 * Zeroes the deployment's quota object, which every test in a file shares (its storage is not reset
 * between tests), and evicts it so no in-memory download count carries over.
 */
export async function resetQuota(): Promise<void> {
  const stub = quotaStub(env);
  await runInDurableObject(stub, (_i, state) => {
    const sql = state.storage.sql;
    sql.exec("UPDATE usage SET stored_bytes = 0, reserved_total = 0, month = '', class_a_month = 0, class_b_month = 0, day = '', uploads_day = 0");
    sql.exec("DELETE FROM user_uploads");
    sql.exec("UPDATE registrations SET day = '', count = 0");
    // The next daily sweep a day away, so no test runs one unless it asks.
    sql.exec("UPDATE sweep SET due_at = ?, running = 0, cursor = NULL, listed_bytes = 0, reserved_at_start = 0, pages = 0", Date.now() + 86_400_000);
    return state.storage.deleteAlarm();
  });
  await evictDurableObject(stub);
}

/** Back to the shape before version 11 (Phase 3 final review): no removed-member tombstones (and no v12-v14 changes). */
export function undoV11(sql: SqlStorage): void {
  sql.exec("DROP TABLE IF EXISTS import_jobs");
  sql.exec("DROP TABLE IF EXISTS access_outbox");
  sql.exec("DROP TABLE IF EXISTS notify_outbox");
  try {
    sql.exec("ALTER TABLE projects DROP COLUMN host");
  } catch {
    // Already absent on older schemas.
  }
  sql.exec("DROP INDEX IF EXISTS issues_archived");
  sql.exec("DROP TABLE removed_members");
}

/** Back to the shape before version 10 (Task 3.7): no saved searches, no `sync_log.audience` (and nothing of version 11). */
export function undoV10(sql: SqlStorage): void {
  undoV11(sql);
  sql.exec("DROP TABLE saved_searches");
  sql.exec("ALTER TABLE sync_log DROP COLUMN audience");
}

/** Back to the shape before version 9 (Task 3.4): no FTS5 index, no triggers, no backfill state (and nothing of version 10). */
export function undoV9(sql: SqlStorage): void {
  undoV10(sql);
  for (const t of ["issues_fts_insert", "issues_fts_delete", "issues_fts_update"]) sql.exec(`DROP TRIGGER ${t}`);
  sql.exec("DROP TABLE issues_fts");
  sql.exec("DELETE FROM meta WHERE key = 'fts_backfill'");
}
