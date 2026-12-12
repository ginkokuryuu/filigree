// The paged first-load snapshot (decision 0002), served by the object's `fetch` and passed through
// by the Worker. Pages walk entities in a fixed order, each by its primary key, and are bounded by
// rows scanned (`SNAPSHOT_PAGE_SIZE` per page, visible or not) and by bytes (`CHANGES_MAX_BYTES`
// of serialised rows). Rows are filtered to the caller's visible projects one by one in JS, so every
// statement is split-decomposable (decision 0004 rule 2) and stays on its primary key.
import type { Role } from "@filigree/domain";
import { CHANGES_MAX_BYTES, SNAPSHOT_PAGE_SIZE, workspaceObjectName, type EntityName } from "@filigree/sync";
import { z } from "zod";
import { ENTITY_COLUMNS, ENTITY_TABLE, rowToEntity, type ColumnRow } from "./rows";
import { TABLE_PLACEMENT } from "./schema";
import { visibleProjectIds } from "./visibility";

/** How one entity is paged: its key (1.2's entity identity) and the project that decides who sees a row. */
type EntityScan = {
  entity: EntityName;
  /** `<key> > ? ORDER BY <key> LIMIT ?`; bindings are `bind(afterId)` then the limit. */
  sql: string;
  bind: (afterId: string | null) => string[];
  key: (row: ColumnRow) => string;
  /** null: seen by every member (only `member`). */
  project: ((row: ColumnRow) => string) | null;
  /** Workspace entities are sent only by an object whose `meta.role` is `"workspace"` (decision 0004). */
  workspaceEntity: boolean;
};

const columnsOf = (entity: EntityName): string => Object.values(ENTITY_COLUMNS[entity]).join(", ");
const str = (v: SqlStorageValue): string => String(v);

function byId(entity: "project" | "workflow_state" | "issue", project: (row: ColumnRow) => string): EntityScan {
  const table = ENTITY_TABLE[entity];
  return {
    entity,
    sql: `SELECT ${columnsOf(entity)} FROM ${table} WHERE id > ? ORDER BY id LIMIT ?`,
    bind: (afterId) => [afterId ?? ""],
    key: (row) => str(row.id!),
    project,
    workspaceEntity: TABLE_PLACEMENT[table] === "workspace",
  };
}

/** The fixed walk order. A cursor's `entityIndex` indexes this list. */
const SCANS: readonly EntityScan[] = [
  {
    entity: "member",
    sql: `SELECT ${columnsOf("member")} FROM members WHERE user_id > ? ORDER BY user_id LIMIT ?`,
    bind: (afterId) => [afterId ?? ""],
    key: (row) => str(row.user_id!),
    project: null,
    workspaceEntity: TABLE_PLACEMENT.members === "workspace",
  },
  byId("project", (row) => str(row.id!)),
  {
    entity: "project_member",
    sql: `SELECT ${columnsOf("project_member")} FROM project_members
          WHERE (project_id, user_id) > (?, ?) ORDER BY project_id, user_id LIMIT ?`,
    bind: (afterId) => {
      if (afterId === null) return ["", ""];
      const sep = afterId.indexOf("\u0000");
      return sep < 0 ? [afterId, ""] : [afterId.slice(0, sep), afterId.slice(sep + 1)];
    },
    key: (row) => `${str(row.project_id!)}\u0000${str(row.user_id!)}`,
    project: (row) => str(row.project_id!),
    workspaceEntity: TABLE_PLACEMENT.project_members === "workspace",
  },
  byId("workflow_state", (row) => str(row.project_id!)),
  byId("issue", (row) => str(row.project_id!)),
];

/** The issue page statement, exported for the query-plan test. */
export const ISSUE_PAGE_SQL = SCANS[SCANS.length - 1]!.sql;

const snapshotCursor = z.object({
  syncId: z.number().int().nonnegative(),
  entityIndex: z.number().int().nonnegative().max(SCANS.length - 1),
  afterId: z.string().nullable(),
});
export type SnapshotCursor = z.infer<typeof snapshotCursor>;

const encoder = new TextEncoder();
const byteLength = (s: string): number => encoder.encode(s).byteLength;

/** base64url of the cursor's JSON (opaque to the client). */
export function encodeCursor(c: SnapshotCursor): string {
  const bytes = encoder.encode(JSON.stringify(c));
  return btoa(String.fromCharCode(...bytes))
    .replace(/=+$/, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

export function decodeCursor(raw: string): SnapshotCursor | null {
  try {
    const bin = atob(raw.replace(/-/g, "+").replace(/_/g, "/"));
    const json = new TextDecoder().decode(Uint8Array.from(bin, (ch) => ch.charCodeAt(0)));
    const parsed = snapshotCursor.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export type SnapshotRequest = {
  /** null: the first page. */
  cursor: string | null;
  /** The 1.11 backfill filter; null: every visible project, plus members. */
  projects: readonly string[] | null;
};

export type SnapshotResult =
  | { ok: true; json: string; rowsRead: number }
  | { ok: false; status: 400 | 403; error: string };

/**
 * One snapshot page for `userId`, serialised as a `SnapshotPage` (1.2). `object` and `syncId` are set
 * on the first page only; later pages carry page 1's `syncId` in their cursor. `rowsRead` sums the page's scan
 * statements only (the bound the plan sets), not the lookups that decide visibility.
 */
export function buildSnapshotPage(sql: SqlStorage, userId: string, req: SnapshotRequest): SnapshotResult {
  const member = sql.exec<{ role: Role }>("SELECT role FROM members WHERE user_id = ?", userId).toArray()[0];
  if (!member) return { ok: false, status: 403, error: "forbidden" };

  let cursor: SnapshotCursor | null = null;
  if (req.cursor !== null) {
    cursor = decodeCursor(req.cursor);
    if (!cursor) return { ok: false, status: 400, error: "bad_cursor" };
  }

  const meta = sql
    .exec<{ sync_id: number; workspace_id: string | null; role: string | null }>(
      `SELECT (SELECT COALESCE(MAX(sync_id), 0) FROM sync_log) AS sync_id,
              (SELECT value FROM meta WHERE key = 'workspace_id') AS workspace_id,
              (SELECT value FROM meta WHERE key = 'role') AS role`,
    )
    .one();
  const syncId = cursor?.syncId ?? meta.sync_id;

  // null: no filtering (an owner or admin with no `projects` filter sees every project).
  let visible: Set<string> | null = null;
  if (req.projects !== null || (member.role !== "owner" && member.role !== "admin")) {
    visible = new Set(visibleProjectIds(sql, userId, member.role));
    if (req.projects !== null) {
      const wanted = new Set(req.projects);
      for (const id of visible) if (!wanted.has(id)) visible.delete(id);
    }
  }
  const sendsScan = (scan: EntityScan): boolean =>
    (meta.role === "workspace" || !scan.workspaceEntity) && (req.projects === null || scan.project !== null);

  const groups: { entity: EntityName; rows: string[] }[] = [];
  let budget = SNAPSHOT_PAGE_SIZE;
  let bytes = 0;
  let included = 0;
  let rowsRead = 0;
  let next: SnapshotCursor | null = null;

  scans: for (let i = cursor?.entityIndex ?? 0; i < SCANS.length; i++) {
    const scan = SCANS[i]!;
    if (!sendsScan(scan)) continue;
    let afterId = i === cursor?.entityIndex ? cursor.afterId : null;
    const rows: string[] = [];
    const result = sql.exec<ColumnRow>(scan.sql, ...scan.bind(afterId), budget);
    let scanned = 0;
    let stopped = false;
    // Row by row, so the byte cap stops the read itself.
    for (const row of result) {
      const projectId = scan.project?.(row);
      if (projectId === undefined || visible === null || visible.has(projectId)) {
        const json = JSON.stringify(rowToEntity(scan.entity, row));
        const size = byteLength(json) + (included > 0 ? 1 : 0);
        if (included > 0 && bytes + size > CHANGES_MAX_BYTES) {
          stopped = true;
          break;
        }
        rows.push(json);
        bytes += size;
        included++;
      }
      scanned++;
      afterId = scan.key(row);
    }
    rowsRead += result.rowsRead;
    if (rows.length > 0) groups.push({ entity: scan.entity, rows });
    budget -= scanned;
    // Stopped by bytes or by the scan budget: resume after the last row consumed. Otherwise this
    // entity is exhausted and the page moves on to the next one.
    if (stopped || budget === 0) {
      next = { syncId, entityIndex: i, afterId };
      break scans;
    }
  }

  const first = cursor === null;
  const object = first && meta.workspace_id !== null ? workspaceObjectName(meta.workspace_id) : null;
  const entities = groups.map((g) => `{"entity":${JSON.stringify(g.entity)},"rows":[${g.rows.join(",")}]}`).join(",");
  const json =
    `{"object":${JSON.stringify(object)},"syncId":${first ? syncId : null},` +
    `"entities":[${entities}],"nextCursor":${next === null ? null : JSON.stringify(encodeCursor(next))}}`;
  return { ok: true, json, rowsRead };
}

/** `GET …/snapshot?cursor=&projects=` for `userId`, as a pass-through `Response`. */
export function snapshotResponse(sql: SqlStorage, userId: string, url: URL): Response {
  const projects = url.searchParams.get("projects");
  const result = buildSnapshotPage(sql, userId, {
    cursor: url.searchParams.get("cursor"),
    projects: projects === null ? null : projects.split(",").filter((id) => id !== ""),
  });
  if (!result.ok) return Response.json({ error: result.error }, { status: result.status });
  return new Response(result.json, {
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "private, no-store" },
  });
}
