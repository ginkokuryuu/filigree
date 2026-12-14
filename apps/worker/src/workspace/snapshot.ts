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
  bind: (afterId: string | null) => (string | number)[];
  key: (row: ColumnRow) => string;
  /** null: seen by every member (`member`, `label` and `saved_search`, the workspace-wide entities; see `seenBy`). */
  project: ((row: ColumnRow) => string) | null;
  /** Workspace entities are sent only by an object whose `meta.role` is `"workspace"` (decision 0004). */
  workspaceEntity: boolean;
  /** Rows left out though visible (a removed attachment); they still count as scanned. */
  skip?: (row: ColumnRow) => boolean;
  /** Whether `userId` may see the row, beyond its project (a private saved search: its owner only); scanned either way. */
  seenBy?: (row: ColumnRow, userId: string) => boolean;
};

const columnsOf = (entity: EntityName): string => Object.values(ENTITY_COLUMNS[entity]).join(", ");
const str = (v: SqlStorageValue): string => String(v);
const byProjectId = (row: ColumnRow): string => str(row.project_id!);

/**
 * Paged by the table's primary key, `columns` (1.2's entity identity): `(k1, k2, …) > (?, ?, …)`. The
 * cursor's `afterId` is the identity, the key's values joined with `\u0000`. `numeric` key columns are
 * bound as numbers, so an INTEGER column compares as one.
 */
function byKey(
  entity: EntityName,
  columns: readonly string[],
  project: ((row: ColumnRow) => string) | null,
  numeric: readonly string[] = [],
): EntityScan {
  const table = ENTITY_TABLE[entity];
  const where =
    columns.length === 1 ? `${columns[0]} > ?` : `(${columns.join(", ")}) > (${columns.map(() => "?").join(", ")})`;
  return {
    entity,
    sql: `SELECT ${columnsOf(entity)} FROM ${table} WHERE ${where} ORDER BY ${columns.join(", ")} LIMIT ?`,
    bind: (afterId) => {
      const parts = afterId === null ? [] : afterId.split("\u0000");
      return columns.map((column, i) => {
        const part = parts[i] ?? "";
        if (!numeric.includes(column)) return part;
        const n = Number(part);
        return Number.isFinite(n) ? n : 0;
      });
    },
    key: (row) => columns.map((column) => str(row[column]!)).join("\u0000"),
    project,
    workspaceEntity: TABLE_PLACEMENT[table] === "workspace",
  };
}

/**
 * The fixed walk order. A cursor's `entityIndex` indexes this list, so new entities are only ever
 * appended (a reordering would send a live cursor to another entity).
 */
const SCANS: readonly EntityScan[] = [
  byKey("member", ["user_id"], null),
  byKey("project", ["id"], (row) => str(row.id!)),
  byKey("project_member", ["project_id", "user_id"], byProjectId),
  byKey("workflow_state", ["id"], byProjectId),
  byKey("issue", ["id"], byProjectId),
  // Task 2.1.
  byKey("label", ["id"], null),
  byKey("issue_label", ["issue_id", "label_id"], byProjectId),
  byKey("comment", ["id"], byProjectId),
  // Snapshot-only: never logged (decision 0003, rule 9); the client derives later lines from changes.
  byKey("activity", ["issue_id", "created_at", "id"], byProjectId, ["created_at"]),
  // Task 2.3. A removed attachment is left out: clients that saw it got the `removedAt` update.
  { ...byKey("attachment", ["id"], byProjectId), skip: (row) => row.removed_at !== null },
  // Task 3.7. Its owner's, or everyone's when shared.
  { ...byKey("saved_search", ["id"], null), seenBy: (row, userId) => row.owner_id === userId || row.shared === 1 },
];

/** Each entity's page statement, exported for the query-plan test. */
export const PAGE_SQL = Object.fromEntries(SCANS.map((s) => [s.entity, s.sql])) as Record<EntityName, string>;
/** The issue page statement (looked up by entity: scans are appended after it). */
export const ISSUE_PAGE_SQL = PAGE_SQL.issue;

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
      if (
        (projectId === undefined || visible === null || visible.has(projectId)) &&
        scan.skip?.(row) !== true &&
        scan.seenBy?.(row, userId) !== false
      ) {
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
