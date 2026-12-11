// Spike 0.7: snapshot paging and catch-up batches under the Free plan's 10 ms CPU per invocation.
// Throwaway code, deployed as its own Worker (`filigree-spike-snapshot`) and deleted afterwards.
//
// Shapes mirror the plan:
// - Snapshot (Task 1.8): HTTP GET through the Worker to the Durable Object, paged by primary key,
//   `SELECT ... WHERE id > ? ORDER BY id LIMIT ?`, serialised as JSON. Two Worker variants:
//   `/snapshot` (the object serialises, the Worker passes the Response through) and `/snapshot-rpc`
//   (the object returns the page over RPC, the Worker serialises).
// - Catch-up (Task 1.7): a `pull` message on a hibernatable WebSocket; the object reads `CATCHUP_BATCH`
//   sync_log rows after the cursor, filtered by the socket attachment's visible projects, and sends one
//   `changes` message. Only the object runs for a WebSocket message, so only its CPU counts.
//
// CPU per invocation is read from `wrangler tail --format json` (`cpuTime`), cross-checked with the GraphQL
// Analytics API, and in a last run also from a Tail Worker (tail/index.ts). scripts/tailparse.ts and the Tail
// Worker join every trace item to its request through the `SPIKE {...}` log line below.
import { DurableObject } from "cloudflare:workers";

interface SpikeEnv extends Omit<Env, "SNAP"> {
  SNAP: DurableObjectNamespace<SnapshotObject>;
  SPIKE_KEY: string;
}

// Snapshot entity order from Task 1.8. The spike only loads `issues`, so measured cursors sit in entity 4.
const ENTITY_ORDER = ["member", "project", "project_member", "workflow_state", "issue"] as const;
const ISSUE_ENTITY_INDEX = 4;

/** One line scripts/tailparse.ts reads from the tail: `SPIKE {"role","label","rid",...}`. */
function mark(fields: Record<string, string | number | boolean>): void {
  console.log(`SPIKE ${JSON.stringify(fields)}`);
}

type IssueRow = {
  id: string;
  project_id: string;
  number: number;
  title: string;
  description: string;
  state_id: string;
  assignee_id: string | null;
  creator_id: string;
  created_at: number;
  updated_at: number;
};

type SyncLogInput = {
  tx_id: string;
  actor: string;
  entity: string;
  entity_id: string;
  project_id: string | null;
  action: "insert" | "update" | "delete";
  data: string;
  created_at: number;
};

export type SnapshotPage = {
  syncId: number | null;
  entities: { entity: string; rows: Record<string, SqlStorageValue>[] }[];
  nextCursor: string | null;
};

type Attachment = { visibleProjectIds: string[] };
type PullMessage = { t: "pull"; after: number; limit: number; label: string; rid: string };

// Task 1.5 v1 schema for the two tables the spike pages over.
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS issues(id TEXT PRIMARY KEY, project_id TEXT, number INTEGER, title TEXT, description TEXT,
     state_id TEXT, assignee_id TEXT, creator_id TEXT, created_at INTEGER, updated_at INTEGER, UNIQUE(project_id, number))`,
  `CREATE INDEX IF NOT EXISTS issues_project_state_assignee ON issues(project_id, state_id, assignee_id)`,
  `CREATE INDEX IF NOT EXISTS issues_assignee_state ON issues(assignee_id, state_id)`,
  `CREATE INDEX IF NOT EXISTS issues_updated_at ON issues(updated_at)`,
  `CREATE TABLE IF NOT EXISTS sync_log(sync_id INTEGER PRIMARY KEY AUTOINCREMENT, tx_id TEXT, actor TEXT, entity TEXT,
     entity_id TEXT, project_id TEXT, action TEXT, data TEXT, created_at INTEGER)`,
];

const ISSUE_COLS = "id, project_id, number, title, description, state_id, assignee_id, creator_id, created_at, updated_at";
const marks = (n: number) => Array(n).fill("?").join(",");
// `+project_id` keeps SQLite on the primary-key index (checked with /admin/explain): without it the planner
// may pick issues(project_id, ...) for the IN filter and then sort the whole project, which grows with table size.
const ISSUE_PAGE_SQL = (n: number) =>
  `SELECT ${ISSUE_COLS} FROM issues WHERE id > ? AND +project_id IN (${marks(n)}) ORDER BY id LIMIT ?`;
const ISSUE_PAGE_SQL_NAIVE = (n: number) =>
  `SELECT ${ISSUE_COLS} FROM issues WHERE id > ? AND project_id IN (${marks(n)}) ORDER BY id LIMIT ?`;
// Stand-in for a member who sees only some projects: every loaded issue belongs to one project, so the spike
// keeps 1 row in `mod` (by issue number) to make SQLite step over rows it does not return, as it would over
// issues of projects the member cannot see.
const ISSUE_PAGE_SQL_SPARSE = (n: number) =>
  `SELECT ${ISSUE_COLS} FROM issues WHERE id > ? AND +project_id IN (${marks(n)}) AND number % ? = 0 ORDER BY id LIMIT ?`;
const CATCHUP_SQL = (n: number) =>
  `SELECT sync_id, tx_id, actor, entity, entity_id, project_id, action, data FROM sync_log
   WHERE sync_id > ? AND (project_id IS NULL OR project_id IN (${marks(n)}))
   ORDER BY sync_id LIMIT ?`;

export class SnapshotObject extends DurableObject<SpikeEnv> {
  sql = this.ctx.storage.sql;

  // ---- paging (what Tasks 1.7 / 1.8 will do) ----

  snapshotPage(cursor: string | null, limit: number, visible: string[], variant: "pk" | "naive" | "sparse" = "pk", mod = 1): SnapshotPage {
    const cur = cursor
      ? (JSON.parse(atob(cursor)) as { entityIndex: number; afterId: string })
      : { entityIndex: ISSUE_ENTITY_INDEX, afterId: "" };
    // syncId is only on the first page (Task 1.8).
    const syncId = cursor
      ? null
      : ((this.sql.exec("SELECT max(sync_id) AS s FROM sync_log").one().s as number | null) ?? 0);
    const rows =
      variant === "sparse"
        ? this.sql.exec(ISSUE_PAGE_SQL_SPARSE(visible.length), cur.afterId, ...visible, mod, limit).toArray()
        : this.sql
            .exec(variant === "naive" ? ISSUE_PAGE_SQL_NAIVE(visible.length) : ISSUE_PAGE_SQL(visible.length), cur.afterId, ...visible, limit)
            .toArray();
    const last = rows.at(-1);
    const nextCursor =
      rows.length === limit && last ? btoa(JSON.stringify({ entityIndex: cur.entityIndex, afterId: last.id })) : null;
    return { syncId, entities: [{ entity: ENTITY_ORDER[ISSUE_ENTITY_INDEX], rows }], nextCursor };
  }

  /** One `changes` message (Task 1.2 `ServerMessage`), serialised. */
  catchup(after: number, limit: number, visible: string[]): { body: string; items: number; more: boolean } {
    const rows = this.sql.exec(CATCHUP_SQL(visible.length), after, ...visible, limit + 1).toArray();
    const more = rows.length > limit;
    if (more) rows.pop();
    const changes = rows.map((r) => ({
      syncId: r.sync_id,
      txId: r.tx_id,
      actor: JSON.parse(r.actor as string) as unknown,
      entity: r.entity,
      entityId: r.entity_id,
      projectId: r.project_id,
      action: r.action,
      data: JSON.parse(r.data as string) as unknown,
    }));
    return { body: JSON.stringify({ t: "changes", changes, more }), items: changes.length, more };
  }

  /** RPC variant: the object returns the page as a structured-clone value and the Worker serialises it. */
  snapshotPageRpc(label: string, rid: string, cursor: string | null, limit: number, visible: string[]): SnapshotPage {
    mark({ role: "do", label, rid });
    const page = this.snapshotPage(cursor, limit, visible);
    mark({ role: "do-done", label, rid, rows: page.entities[0]?.rows.length ?? 0 });
    return page;
  }

  // ---- WebSocket catch-up (hibernation API, as Task 1.7) ----

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    const msg = JSON.parse(typeof message === "string" ? message : new TextDecoder().decode(message)) as PullMessage;
    mark({ role: "do", label: msg.label, rid: msg.rid });
    const { visibleProjectIds } = ws.deserializeAttachment() as Attachment;
    const { body, items, more } = this.catchup(msg.after, msg.limit, visibleProjectIds);
    ws.send(body);
    mark({ role: "do-done", label: msg.label, rid: msg.rid, rows: items, bytes: body.length, more });
  }

  override async webSocketClose(ws: WebSocket, code: number): Promise<void> {
    ws.close(code === 1005 ? 1000 : code, "bye");
  }

  // ---- HTTP entry (the Worker forwards the request unchanged) ----

  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const q = url.searchParams;
    const label = q.get("label") ?? "unlabelled";
    const rid = q.get("rid") ?? "";
    mark({ role: "do", label, rid });
    const visible = (q.get("visible") ?? "").split(",").filter(Boolean);
    const limit = Number(q.get("limit") ?? "0");

    if (url.pathname === "/ws") {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair) as [WebSocket, WebSocket];
      this.ctx.acceptWebSocket(server);
      server.serializeAttachment({ visibleProjectIds: visible } satisfies Attachment);
      return new Response(null, { status: 101, webSocket: client });
    }
    if (url.pathname === "/snapshot" || url.pathname === "/snapshot-naive" || url.pathname === "/snapshot-sparse") {
      const variant = url.pathname === "/snapshot" ? "pk" : url.pathname === "/snapshot-naive" ? "naive" : "sparse";
      const page = this.snapshotPage(q.get("cursor"), limit, visible, variant, Number(q.get("mod") ?? "1"));
      const body = JSON.stringify(page);
      mark({ role: "do-done", label, rid, rows: page.entities[0]?.rows.length ?? 0, bytes: body.length });
      return new Response(body, { headers: { "content-type": "application/json" } });
    }
    if (url.pathname === "/admin/setup") {
      let written = 0;
      for (const s of SCHEMA) written += this.sql.exec(s).rowsWritten;
      return Response.json({ rowsWritten: written });
    }
    if (url.pathname === "/admin/load-issues") {
      const rows = (await request.json()) as IssueRow[];
      let written = 0;
      this.ctx.storage.transactionSync(() => {
        for (const r of rows) {
          written += this.sql.exec(
            `INSERT INTO issues(${ISSUE_COLS}) VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO NOTHING`,
            r.id, r.project_id, r.number, r.title, r.description, r.state_id, r.assignee_id, r.creator_id, r.created_at, r.updated_at,
          ).rowsWritten;
        }
      });
      mark({ role: "do-done", label, rid, rows: rows.length, written });
      return Response.json({ inserted: rows.length, rowsWritten: written });
    }
    if (url.pathname === "/admin/load-synclog") {
      const rows = (await request.json()) as SyncLogInput[];
      let written = 0;
      this.ctx.storage.transactionSync(() => {
        for (const r of rows) {
          written += this.sql.exec(
            `INSERT INTO sync_log(tx_id, actor, entity, entity_id, project_id, action, data, created_at) VALUES (?,?,?,?,?,?,?,?)`,
            r.tx_id, r.actor, r.entity, r.entity_id, r.project_id, r.action, r.data, r.created_at,
          ).rowsWritten;
        }
      });
      mark({ role: "do-done", label, rid, rows: rows.length, written });
      return Response.json({ inserted: rows.length, rowsWritten: written });
    }
    if (url.pathname === "/admin/stats") {
      const issues = this.sql.exec("SELECT count(*) AS n, avg(length(title) + length(description)) AS textBytes FROM issues").one();
      const log = this.sql.exec("SELECT count(*) AS n, min(sync_id) AS lo, max(sync_id) AS hi FROM sync_log").one();
      const actions = this.sql
        .exec("SELECT action, count(*) AS n, avg(length(data)) AS dataBytes FROM sync_log GROUP BY action")
        .toArray();
      return Response.json({ issues, syncLog: log, actions, databaseSize: this.sql.databaseSize });
    }
    if (url.pathname === "/admin/explain") {
      const plan = (s: string, ...p: SqlStorageValue[]) => this.sql.exec(`EXPLAIN QUERY PLAN ${s}`, ...p).toArray();
      return Response.json({
        snapshot: plan(ISSUE_PAGE_SQL(visible.length), "", ...visible, 500),
        snapshotNaive: plan(ISSUE_PAGE_SQL_NAIVE(visible.length), "", ...visible, 500),
        snapshotSparse: plan(ISSUE_PAGE_SQL_SPARSE(visible.length), "", ...visible, 8, 500),
        catchup: plan(CATCHUP_SQL(visible.length), 0, ...visible, 500),
      });
    }
    return new Response("not found", { status: 404 });
  }
}

export default {
  async fetch(request: Request, env: SpikeEnv): Promise<Response> {
    if (!env.SPIKE_KEY || request.headers.get("x-spike-key") !== env.SPIKE_KEY) {
      return new Response("forbidden", { status: 403 });
    }
    const url = new URL(request.url);
    const q = url.searchParams;
    const label = q.get("label") ?? "unlabelled";
    const rid = q.get("rid") ?? "";
    mark({ role: "worker", label, rid });
    const stub = env.SNAP.getByName("spike-workspace");

    if (url.pathname === "/snapshot-rpc") {
      const visible = (q.get("visible") ?? "").split(",").filter(Boolean);
      const page = await stub.snapshotPageRpc(label, rid, q.get("cursor"), Number(q.get("limit") ?? "0"), visible);
      const body = JSON.stringify(page);
      mark({ role: "worker-done", label, rid, bytes: body.length });
      return new Response(body, { headers: { "content-type": "application/json" } });
    }
    // Everything else (including the /ws upgrade): the object answers; the Worker passes the Response through.
    return stub.fetch(request);
  },
} satisfies ExportedHandler<SpikeEnv>;
