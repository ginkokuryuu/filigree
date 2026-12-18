// The paged first-load snapshot (decision 0002), served by the object's `fetch` and passed through
// by the Worker. Pages walk entities in a fixed order, each by its primary key, and are bounded by
// rows scanned (`SNAPSHOT_PAGE_SIZE` per page, visible or not) and by bytes (`CHANGES_MAX_BYTES`
// of serialised rows). Rows are filtered to the caller's visible projects one by one in JS, so every
// statement is split-decomposable (decision 0004 rule 2) and stays on its primary key.
//
// Task 2.11: a page is written straight into UTF-8 bytes (json-bytes.ts) from raw rows (arrays in the SELECT's
// column order), each row serialised once into the isolate's one page buffer, which `new Response` copies: no row
// object, row string, joined string or per-row byte copy. A 250-issue page (about 180 kB) allocated about 1 MB of
// JavaScript heap before, and the collections that garbage set off put single staging calls over the 7 ms line.
// The bytes are what `JSON.stringify` of `rowToEntity`'s entities gave (test/snapshot-golden.test.ts).
import type { Role } from "@filigree/domain";
import {
  CHANGES_MAX_BYTES,
  projectObjectName,
  SNAPSHOT_ACTIVE_MS,
  SNAPSHOT_COMMENTS_PER_ISSUE,
  SNAPSHOT_PAGE_SIZE,
  workspaceObjectName,
  type EntityName,
} from "@filigree/sync";
import { z } from "zod";
import { JsonBytes } from "./json-bytes";
import { BOOLEAN_FIELDS, ENTITY_COLUMNS, ENTITY_TABLE } from "./rows";
import { TABLE_PLACEMENT } from "./schema";
import { visibleProjectIds } from "./visibility";

/** A row as `raw()` reads it: the values in the order of the entity's `ENTITY_COLUMNS`. */
type RawRow = SqlStorageValue[];

/** How one entity is paged: its key (1.2's entity identity) and the project that decides who sees a row. */
type EntityScan = {
  entity: EntityName;
  /** `<key> > ? ORDER BY <key> LIMIT ?`; bindings are `bind(afterId)` then the limit. */
  sql: string;
  bind: (afterId: string | null) => (string | number)[];
  key: (row: RawRow) => string;
  /**
   * The column that holds the row's project; -1 for a row every member may see (`member`, `label` and
   * `saved_search`, the workspace-wide entities; see `seenBy`).
   */
  project: number;
  /** Workspace entities are sent only by an object whose `meta.role` is `"workspace"` (decision 0004). */
  workspaceEntity: boolean;
  /** `{"entity":"<entity>","rows":[`, the group's opening. */
  group: string;
  /** Per column: its JSON key with what goes before it (`{"id":`, `,"projectId":`, …). */
  keys: readonly string[];
  /** Per column: a boolean field, stored as INTEGER 0 or 1 (`BOOLEAN_FIELDS`). */
  booleans: readonly boolean[];
  /** Rows left out though visible (a removed attachment); they still count as scanned. */
  skip?: (row: RawRow) => boolean;
  /** Whether `userId` may see the row, beyond its project (a private saved search: its owner only); scanned either way. */
  seenBy?: (row: RawRow, userId: string) => boolean;
};

const columnsOf = (entity: EntityName): string[] => Object.values(ENTITY_COLUMNS[entity]);

/** The index of `column` in a raw row of `entity`. */
function at(entity: EntityName, column: string): number {
  const i = columnsOf(entity).indexOf(column);
  if (i < 0) throw new Error(`${entity} has no column ${column}`);
  return i;
}

/**
 * Paged by the table's primary key, `columns` (1.2's entity identity): `(k1, k2, …) > (?, ?, …)`. The
 * cursor's `afterId` is the identity, the key's values joined with `\u0000`. `numeric` key columns are
 * bound as numbers, so an INTEGER column compares as one. `project` is the column that holds the row's
 * project, null for a workspace-wide entity.
 */
function byKey(entity: EntityName, columns: readonly string[], project: string | null, numeric: readonly string[] = []): EntityScan {
  const table = ENTITY_TABLE[entity];
  const where =
    columns.length === 1 ? `${columns[0]} > ?` : `(${columns.join(", ")}) > (${columns.map(() => "?").join(", ")})`;
  const keyAt = columns.map((column) => at(entity, column));
  const fields = Object.keys(ENTITY_COLUMNS[entity]);
  const booleanFields = BOOLEAN_FIELDS[entity] ?? [];
  return {
    entity,
    sql: `SELECT ${columnsOf(entity).join(", ")} FROM ${table} WHERE ${where} ORDER BY ${columns.join(", ")} LIMIT ?`,
    bind: (afterId) => {
      const parts = afterId === null ? [] : afterId.split("\u0000");
      return columns.map((column, i) => {
        const part = parts[i] ?? "";
        if (!numeric.includes(column)) return part;
        const n = Number(part);
        return Number.isFinite(n) ? n : 0;
      });
    },
    key: (row) => keyAt.map((i) => String(row[i])).join("\u0000"),
    project: project === null ? -1 : at(entity, project),
    workspaceEntity: TABLE_PLACEMENT[table] === "workspace",
    group: `{"entity":${JSON.stringify(entity)},"rows":[`,
    keys: fields.map((field, i) => `${i === 0 ? "{" : ","}${JSON.stringify(field)}:`),
    booleans: fields.map((field) => booleanFields.includes(field)),
  };
}

const REMOVED_AT = at("attachment", "removed_at");
const OWNER_ID = at("saved_search", "owner_id");
const SHARED = at("saved_search", "shared");
const ISSUE_STATE_ID = at("issue", "state_id");
const ISSUE_UPDATED_AT = at("issue", "updated_at");
const ISSUE_DELETED_AT = at("issue", "deleted_at");
const ISSUE_ARCHIVED_AT = at("issue", "archived_at");
const ISSUE_LABEL_ISSUE_ID = at("issue_label", "issue_id");
const ATTACHMENT_ISSUE_ID = at("attachment", "issue_id");

const COMMENT_SCAN_INDEX = 7; // index of "comment" in SCANS
const COMMENT_COLUMNS = columnsOf("comment").join(", ");
const COMMENT_ISSUES_SQL =
  "SELECT id, project_id, deleted_at, archived_at, state_id, updated_at FROM issues WHERE id > ? ORDER BY id LIMIT ?";
const COMMENT_LATEST_SQL = `SELECT ${COMMENT_COLUMNS} FROM comments WHERE issue_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`;
const COMMENT_RESUME_SQL = `SELECT ${COMMENT_COLUMNS} FROM comments WHERE issue_id = ? AND (created_at < ? OR (created_at = ? AND id < ?)) ORDER BY created_at DESC, id DESC LIMIT ?`;
const COMMENT_ID_COL = at("comment", "id");
const COMMENT_CREATED_AT_COL = at("comment", "created_at");

/**
 * Whether an issue is included in partial-sync snapshots (Task 4.1):
 * - every deleted issue not yet purged (archived or not), so Trash works locally and `issue.restore` applies;
 * - otherwise, not archived AND (updated within `SNAPSHOT_ACTIVE_MS` OR not in a `completed`/`canceled` state).
 */
export function isIncludedIssue(
  deletedAt: SqlStorageValue,
  archivedAt: SqlStorageValue,
  stateId: SqlStorageValue,
  updatedAt: SqlStorageValue,
  cutoff: number,
  closedStates: ReadonlySet<string>,
): boolean {
  if (deletedAt !== null) return true;
  if (archivedAt !== null) return false;
  return Number(updatedAt) >= cutoff || !closedStates.has(String(stateId));
}

/**
 * The fixed walk order. A cursor's `entityIndex` indexes this list, so new entities are only ever
 * appended (a reordering would send a live cursor to another entity).
 */
const SCANS: readonly EntityScan[] = [
  byKey("member", ["user_id"], null),
  byKey("project", ["id"], "id"),
  byKey("project_member", ["project_id", "user_id"], "project_id"),
  byKey("workflow_state", ["id"], "project_id"),
  byKey("issue", ["id"], "project_id"),
  // Task 2.1.
  byKey("label", ["id"], null),
  byKey("issue_label", ["issue_id", "label_id"], "project_id"),
  byKey("comment", ["id"], "project_id"),
  // Snapshot-only: never logged (decision 0003, rule 9); the client derives later lines from changes.
  byKey("activity", ["issue_id", "created_at", "id"], "project_id", ["created_at"]),
  // Task 2.3. A removed attachment is left out: clients that saw it got the `removedAt` update.
  { ...byKey("attachment", ["id"], "project_id"), skip: (row) => row[REMOVED_AT] !== null },
  // Task 3.7. Its owner's, or everyone's when shared.
  { ...byKey("saved_search", ["id"], null), seenBy: (row, userId) => row[OWNER_ID] === userId || row[SHARED] === 1 },
];

/** Each entity's page statement, exported for the query-plan test. */
export const PAGE_SQL = Object.fromEntries(SCANS.map((s) => [s.entity, s.sql])) as Record<EntityName, string>;
/** The issue page statement (looked up by entity: scans are appended after it). */
export const ISSUE_PAGE_SQL = PAGE_SQL.issue;

const snapshotCursor = z.object({
  syncId: z.number().int().nonnegative(),
  entityIndex: z.number().int().nonnegative().max(SCANS.length - 1),
  afterId: z.string().nullable(),
  /** Page 1's 180-day active cutoff (ms), kept stable across pages of one snapshot (Task 4.1). */
  cutoff: z.number().int().optional(),
});
export type SnapshotCursor = z.infer<typeof snapshotCursor>;

const encoder = new TextEncoder();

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

/**
 * `body`: the page, a `SnapshotPage` (1.2) as UTF-8 JSON. It is a view of the isolate's page writer (json-bytes.ts),
 * valid only until the next page is built: copy it or hand it to `new Response` (which copies) at once.
 */
export type SnapshotResult =
  | { ok: true; body: Uint8Array; rowsRead: number }
  | { ok: false; status: 400 | 403; error: string };

/**
 * Cap per-issue comment queries in a single snapshot page so a run of 0–1 comment issues never crosses
 * the 7 ms p99 CPU budget with 100+ JS→SQLite calls in one invocation (staging CPU gate 2026-12-18).
 */
const MAX_COMMENT_ISSUE_QUERIES = 25;
/** The isolate's page writer: a page is built synchronously, so one at a time. */
const out = new JsonBytes();

/**
 * One snapshot page for `userId`, serialised as a `SnapshotPage` (1.2). `object` and `syncId` are set
 * on the first page only; later pages carry page 1's `syncId` in their cursor. `rowsRead` sums the page's scan
 * statements only (the bound the plan sets), not the lookups that decide visibility.
 */
export function buildSnapshotPage(sql: SqlStorage, userId: string, req: SnapshotRequest, now = Date.now()): SnapshotResult {
  const member = sql.exec<{ role: Role }>("SELECT role FROM members WHERE user_id = ?", userId).toArray()[0];
  if (!member) return { ok: false, status: 403, error: "forbidden" };

  let cursor: SnapshotCursor | null = null;
  if (req.cursor !== null) {
    cursor = decodeCursor(req.cursor);
    if (!cursor) return { ok: false, status: 400, error: "bad_cursor" };
  }

  const meta = sql
    .exec<{ sync_id: number; workspace_id: string | null; role: string | null; project_id: string | null }>(
      `SELECT (SELECT COALESCE(MAX(sync_id), 0) FROM sync_log) AS sync_id,
              (SELECT value FROM meta WHERE key = 'workspace_id') AS workspace_id,
              (SELECT value FROM meta WHERE key = 'role') AS role,
              (SELECT value FROM meta WHERE key = 'project_id') AS project_id`,
    )
    .one();
  const syncId = cursor?.syncId ?? meta.sync_id;
  const cutoff = cursor?.cutoff ?? now - SNAPSHOT_ACTIVE_MS;

  // Completed/canceled workflow state IDs: small table (tens of rows), read once per page.
  const closedStates = new Set(
    sql
      .exec<{ id: string }>("SELECT id FROM workflow_states WHERE category IN ('completed', 'canceled')")
      .toArray()
      .map((s) => s.id),
  );
  // Memoized per-page lookup for child tables (`issue_label`, `attachment`) so we skip children of omitted issues.
  const includedCache = new Map<string, boolean>();
  const issueIncludedById = (issueId: string): boolean => {
    const cached = includedCache.get(issueId);
    if (cached !== undefined) return cached;
    const row = sql
      .exec<{ deleted_at: number | null; archived_at: number | null; state_id: string; updated_at: number }>(
        "SELECT deleted_at, archived_at, state_id, updated_at FROM issues WHERE id = ?",
        issueId,
      )
      .toArray()[0];
    const ok = row !== undefined && isIncludedIssue(row.deleted_at, row.archived_at, row.state_id, row.updated_at, cutoff, closedStates);
    includedCache.set(issueId, ok);
    return ok;
  };

  // null: no filtering (an owner or admin with no `projects` filter sees every project).
  let visible: Set<string> | null = null;
  if (req.projects !== null || (member.role !== "owner" && member.role !== "admin")) {
    visible = new Set(visibleProjectIds(sql, userId, member.role));
    if (req.projects !== null) {
      const wanted = new Set(req.projects);
      for (const id of visible) if (!wanted.has(id)) visible.delete(id);
    }
  }
  // Task 4.1 (user ruling 2026-12-18): `activity` is omitted from snapshots and loaded on demand via `/history`.
  const sendsScan = (scan: EntityScan): boolean =>
    scan.entity !== "activity" &&
    (meta.role === "workspace" || !scan.workspaceEntity) &&
    (req.projects === null || scan.project >= 0);

  const first = cursor === null;
  const object =
    first && meta.workspace_id !== null
      ? meta.role === "project" && meta.project_id !== null
        ? projectObjectName(meta.workspace_id, meta.project_id)
        : workspaceObjectName(meta.workspace_id)
      : null;
  out.start();
  out.ascii(`{"object":`);
  out.value(object);
  out.ascii(`,"syncId":${first ? syncId : null},"entities":[`);

  let budget = SNAPSHOT_PAGE_SIZE;
  let bytes = 0;
  let included = 0;
  let groups = 0;
  let rowsRead = 0;
  let next: SnapshotCursor | null = null;

  /** Writes one raw row into `out`, returning false (and rolling back `out.pos`) if it exceeds `CHANGES_MAX_BYTES`. */
  const emitRow = (scan: EntityScan, row: RawRow, inGroup: boolean): boolean => {
    const { keys, booleans } = scan;
    const mark = out.pos;
    if (inGroup) out.ascii(",");
    else out.ascii(groups > 0 ? `,${scan.group}` : scan.group);
    const rowStart = out.pos;
    for (let c = 0; c < keys.length; c++) {
      out.ascii(keys[c]!);
      out.value(booleans[c] ? row[c] === 1 : row[c]);
    }
    out.ascii("}");
    const size = out.pos - rowStart + (included > 0 ? 1 : 0);
    if (included > 0 && bytes + size > CHANGES_MAX_BYTES) {
      out.pos = mark;
      return false;
    }
    if (!inGroup) groups++;
    bytes += size;
    included++;
    return true;
  };

  scans: for (let i = cursor?.entityIndex ?? 0; i < SCANS.length; i++) {
    const scan = SCANS[i]!;
    if (!sendsScan(scan)) continue;
    const startAfter = i === cursor?.entityIndex ? cursor.afterId : null;

    // Task 4.1: comments are capped at the latest `SNAPSHOT_COMMENTS_PER_ISSUE` (20) per included issue,
    // walked by `issues.id` using `comments_issue_created (issue_id, created_at)` so older comments are never scanned.
    if (i === COMMENT_SCAN_INDEX) {
      let inGroup = false;
      let stopped = false;
      let resumeAfter: string | null = startAfter;
      let resumeIssueId = "";
      let resumeMid: { issueId: string; createdAt: number; commentId: string; emitted: number } | null = null;
      if (startAfter !== null) {
        const parts = startAfter.split("\u0000");
        if (parts.length === 4) {
          resumeMid = {
            issueId: parts[0]!,
            createdAt: Number(parts[1]),
            commentId: parts[2]!,
            emitted: Number(parts[3]),
          };
          resumeIssueId = resumeMid.issueId;
        } else {
          resumeIssueId = startAfter;
        }
      }

      const emitCommentsFor = (
        issueId: string,
        alreadyEmitted: number,
        afterComment: { createdAt: number; commentId: string } | null,
      ): boolean => {
        const remaining = SNAPSHOT_COMMENTS_PER_ISSUE - alreadyEmitted;
        if (remaining <= 0) return true;
        const limit = Math.min(remaining, budget);
        if (limit <= 0) return false;
        const cResult =
          afterComment === null
            ? sql.exec(COMMENT_LATEST_SQL, issueId, limit)
            : sql.exec(COMMENT_RESUME_SQL, issueId, afterComment.createdAt, afterComment.createdAt, afterComment.commentId, limit);
        let emitted = alreadyEmitted;
        let lastCreatedAt = afterComment?.createdAt ?? 0;
        let lastCommentId = afterComment?.commentId ?? "";
        let fetched = 0;
        for (const crow of cResult.raw()) {
          fetched++;
          if (!emitRow(scan, crow, inGroup)) {
            stopped = true;
            if (emitted > 0) resumeAfter = `${issueId}\u0000${lastCreatedAt}\u0000${lastCommentId}\u0000${emitted}`;
            rowsRead += cResult.rowsRead;
            return false;
          }
          inGroup = true;
          emitted++;
          lastCreatedAt = Number(crow[COMMENT_CREATED_AT_COL]);
          lastCommentId = String(crow[COMMENT_ID_COL]);
        }
        rowsRead += cResult.rowsRead;
        // Deduct actual rows read by the comment query (at least 1 for the index probe) so total `rowsRead` stays ≤ SNAPSHOT_PAGE_SIZE.
        budget = Math.max(0, budget - Math.max(1, fetched, cResult.rowsRead));
        // If we hit `budget` before exhausting the issue's 20-comment cap, resume mid-issue on the next page.
        if (budget === 0 && fetched === limit && emitted < SNAPSHOT_COMMENTS_PER_ISSUE) {
          resumeAfter = `${issueId}\u0000${lastCreatedAt}\u0000${lastCommentId}\u0000${emitted}`;
          return false;
        }
        return true;
      };

      if (resumeMid !== null) {
        if (!emitCommentsFor(resumeMid.issueId, resumeMid.emitted, { createdAt: resumeMid.createdAt, commentId: resumeMid.commentId })) {
          if (inGroup) out.ascii("]}");
          next = { syncId, entityIndex: i, afterId: resumeAfter, cutoff };
          break scans;
        }
        resumeAfter = resumeMid.issueId;
      }

      if (budget > 0) {
        // Fast path: if the workspace has no comments at all (e.g. `perf` seed), skip the entire comment scan in 1 probe.
        if (startAfter === null && sql.exec("SELECT 1 FROM comments LIMIT 1").toArray().length === 0) {
          continue;
        }
        let commentQueries = 0;
        const iResult = sql.exec(COMMENT_ISSUES_SQL, resumeIssueId, budget);
        for (const irow of iResult.raw()) {
          const issueId = String(irow[0]);
          const projectId = String(irow[1]);
          budget--;
          const want =
            (visible === null || visible.has(projectId)) &&
            isIncludedIssue(irow[2]!, irow[3]!, irow[4]!, irow[5]!, cutoff, closedStates);
          if (want) {
            if (budget === 0 || commentQueries >= MAX_COMMENT_ISSUE_QUERIES) {
              // We scanned this issue row but hit our per-page budget or query cap: resume at this issue next page
              // by leaving `resumeAfter` at the previous issue.
              stopped = true;
              break;
            }
            commentQueries++;
            if (!emitCommentsFor(issueId, 0, null)) {
              stopped = true;
              break;
            }
          }
          resumeAfter = issueId;
          if (budget === 0) break;
        }
        rowsRead += iResult.rowsRead;
      }

      if (inGroup) out.ascii("]}");
      if (stopped || budget === 0) {
        next = { syncId, entityIndex: i, afterId: resumeAfter, cutoff };
        break scans;
      }
      continue;
    }

    const result = sql.exec(scan.sql, ...scan.bind(startAfter), budget);
    let last: RawRow | null = null;
    let inGroup = false;
    let scanned = 0;
    let stopped = false;
    // Row by row, so the byte cap stops the read itself.
    for (const row of result.raw()) {
      const visibleRow =
        (scan.project < 0 || visible === null || visible.has(String(row[scan.project]))) &&
        scan.skip?.(row) !== true &&
        scan.seenBy?.(row, userId) !== false &&
        (scan.entity === "issue"
          ? isIncludedIssue(row[ISSUE_DELETED_AT]!, row[ISSUE_ARCHIVED_AT]!, row[ISSUE_STATE_ID]!, row[ISSUE_UPDATED_AT]!, cutoff, closedStates)
          : scan.entity === "issue_label"
            ? issueIncludedById(String(row[ISSUE_LABEL_ISSUE_ID]))
            : scan.entity === "attachment"
              ? issueIncludedById(String(row[ATTACHMENT_ISSUE_ID]))
              : true);
      if (visibleRow) {
        if (!emitRow(scan, row, inGroup)) {
          stopped = true;
          break;
        }
        inGroup = true;
      }
      scanned++;
      last = row;
    }
    rowsRead += result.rowsRead;
    if (inGroup) out.ascii("]}");
    budget -= scanned;
    // Stopped by bytes or by the scan budget: resume after the last row consumed. Otherwise this
    // entity is exhausted and the page moves on to the next one.
    if (stopped || budget === 0) {
      next = { syncId, entityIndex: i, afterId: last === null ? startAfter : scan.key(last), cutoff };
      break scans;
    }
  }

  out.ascii(`],"nextCursor":`);
  out.value(next === null ? null : encodeCursor(next));
  out.ascii("}");
  return { ok: true, body: out.output(), rowsRead };
}

/** `GET …/snapshot?cursor=&projects=` for `userId`, as a pass-through `Response`. */
export function snapshotResponse(sql: SqlStorage, userId: string, url: URL, now = Date.now()): Response {
  const projects = url.searchParams.get("projects");
  const result = buildSnapshotPage(
    sql,
    userId,
    {
      cursor: url.searchParams.get("cursor"),
      projects: projects === null ? null : projects.split(",").filter((id) => id !== ""),
    },
    now,
  );
  if (!result.ok) return Response.json({ error: result.error }, { status: result.status });
  return new Response(result.body, {
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "private, no-store" },
  });
}
