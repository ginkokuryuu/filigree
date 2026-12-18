// Task 4.3 (decision 0004): mirror propagation (P2), 300 s MIRROR_LEASE, and project-host notification outbox.
// Every mirrored table (`members`, `projects`, `project_members`, `labels`) has the exact same schema in both
// WorkspaceObject and ProjectObject so apply/reads/search SQL runs unchanged in either object.
import type { Label, Member, Project, ProjectMember, WorkflowState } from "@filigree/domain";
import { MIRROR_LEASE_MS, type Actor, type NotificationKind, type ObjectName } from "@filigree/sync";
import type { MirrorRow } from "./apply";

export type MirrorTable = "members" | "projects" | "project_members" | "labels";

export type MirrorOp =
  | { table: "members"; action: "upsert"; row: Member }
  | { table: "members"; action: "delete"; userId: string }
  | { table: "projects"; action: "upsert"; row: Project }
  | { table: "projects"; action: "delete"; projectId: string }
  | { table: "project_members"; action: "upsert"; row: ProjectMember }
  | { table: "project_members"; action: "delete"; projectId: string; userId: string }
  | { table: "labels"; action: "upsert"; row: Label }
  | { table: "labels"; action: "delete"; labelId: string };

export type AccessOutboxEntry = { seq: number; op: MirrorOp };

export type MirrorState = { seq: number; leaseUntil: number };

export type MirrorDeltaResponse = { rows: AccessOutboxEntry[]; latestSeq: number };

export type MirrorLookupRequest = { userIds: string[]; labelIds: string[] };
export type MirrorLookupResponse = { members: Member[]; labels: Label[] };

export type NotifyDeliveryItem = {
  id: string;
  userId: string;
  projectId: string;
  issueId: string;
  kind: NotificationKind;
  actor: Actor;
  createdAt: number;
};

export type NotifyOutboxEntry = { seq: number; items: NotifyDeliveryItem[] };

export type ProjectInitOptions = {
  workspaceId: string;
  project: Project;
  workflowStates: WorkflowState[];
  members: Member[];
  projectMembers: ProjectMember[];
  labels: Label[];
  mirrorSeq: number;
};

const MIRROR_STATE_KEY = "mirror_state";
const OUTBOX_SEQ_PREFIX = "outbox_seq:";
const NOTIFY_SEQ_PREFIX = "notify_seq:";

/** Lists all dedicated project hosts (`projects.host IS NOT NULL`) in this workspace object. */
export function hostedProjects(sql: SqlStorage): { projectId: string; host: ObjectName }[] {
  return sql
    .exec<{ id: string; host: string }>("SELECT id, host FROM projects WHERE host IS NOT NULL ORDER BY id")
    .toArray()
    .map((r) => ({ projectId: r.id, host: r.host }));
}

function nextOutboxSeq(sql: SqlStorage, host: ObjectName): number {
  const key = `${OUTBOX_SEQ_PREFIX}${host}`;
  const cur = Number(sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", key).toArray()[0]?.value ?? "0");
  const next = cur + 1;
  sql.exec("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", key, String(next));
  return next;
}

export function currentOutboxSeq(sql: SqlStorage, host: ObjectName): number {
  const key = `${OUTBOX_SEQ_PREFIX}${host}`;
  return Number(sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", key).toArray()[0]?.value ?? "0");
}

/**
 * Workspace side (called inside the committing transaction from `onMirrorChanged`):
 * snapshots the current state of each changed mirrored row and appends gap-free `access_outbox` rows
 * for every affected project host. Returns the affected host names.
 */
export function enqueueMirrorChanges(sql: SqlStorage, rows: readonly MirrorRow[]): ObjectName[] {
  if (rows.length === 0) return [];
  const hosts = hostedProjects(sql);
  if (hosts.length === 0) return [];

  const hostByProject = new Map(hosts.map((h) => [h.projectId, h.host]));
  const allHosts = hosts.map((h) => h.host);
  const affected = new Set<ObjectName>();

  const append = (targetHosts: readonly ObjectName[], op: MirrorOp) => {
    const payload = JSON.stringify(op);
    for (const host of targetHosts) {
      const seq = nextOutboxSeq(sql, host);
      sql.exec("INSERT INTO access_outbox (host, seq, payload) VALUES (?, ?, ?)", host, seq, payload);
      affected.add(host);
    }
  };

  for (const r of rows) {
    switch (r.table) {
      case "members": {
        if (r.userId === undefined) break;
        const m = sql
          .exec<{ user_id: string; role: Member["role"]; name: string; image: string | null; joined_at: number }>(
            "SELECT user_id, role, name, image, joined_at FROM members WHERE user_id = ?",
            r.userId,
          )
          .toArray()[0];
        append(
          allHosts,
          m
            ? { table: "members", action: "upsert", row: { userId: m.user_id, role: m.role, name: m.name, image: m.image, joinedAt: m.joined_at } }
            : { table: "members", action: "delete", userId: r.userId },
        );
        break;
      }
      case "labels": {
        if (r.labelId === undefined) break;
        const l = sql
          .exec<{ id: string; name: string; color: Label["color"]; archived_at: number | null }>(
            "SELECT id, name, color, archived_at FROM labels WHERE id = ?",
            r.labelId,
          )
          .toArray()[0];
        append(
          allHosts,
          l
            ? { table: "labels", action: "upsert", row: { id: l.id, name: l.name, color: l.color, archivedAt: l.archived_at } }
            : { table: "labels", action: "delete", labelId: r.labelId },
        );
        break;
      }
      case "projects": {
        if (r.projectId === undefined) break;
        const host = hostByProject.get(r.projectId);
        if (host === undefined) break;
        const p = sql
          .exec<{
            id: string;
            key: string;
            name: string;
            visibility: Project["visibility"];
            created_at: number;
            archived_at: number | null;
            color: Project["color"];
            host: string | null;
          }>("SELECT id, key, name, visibility, created_at, archived_at, color, host FROM projects WHERE id = ?", r.projectId)
          .toArray()[0];
        append(
          [host],
          p
            ? {
                table: "projects",
                action: "upsert",
                row: {
                  id: p.id,
                  key: p.key,
                  name: p.name,
                  visibility: p.visibility,
                  createdAt: p.created_at,
                  archivedAt: p.archived_at,
                  color: p.color,
                  host: p.host,
                },
              }
            : { table: "projects", action: "delete", projectId: r.projectId },
        );
        break;
      }
      case "project_members": {
        if (r.projectId === undefined || r.userId === undefined) break;
        const host = hostByProject.get(r.projectId);
        if (host === undefined) break;
        const exists =
          sql.exec("SELECT 1 AS x FROM project_members WHERE project_id = ? AND user_id = ?", r.projectId, r.userId).toArray().length > 0;
        append(
          [host],
          exists
            ? { table: "project_members", action: "upsert", row: { projectId: r.projectId, userId: r.userId } }
            : { table: "project_members", action: "delete", projectId: r.projectId, userId: r.userId },
        );
        break;
      }
    }
  }
  return [...affected];
}

/** Workspace side: reads pending `access_outbox` rows for `host` after `afterSeq`, plus `latestSeq`. */
export function readMirrorDelta(sql: SqlStorage, host: ObjectName, afterSeq: number): MirrorDeltaResponse {
  const rows = sql
    .exec<{ seq: number; payload: string }>(
      "SELECT seq, payload FROM access_outbox WHERE host = ? AND seq > ? ORDER BY seq",
      host,
      afterSeq,
    )
    .toArray()
    .map((r) => ({ seq: r.seq, op: JSON.parse(r.payload) as MirrorOp }));
  return { rows, latestSeq: currentOutboxSeq(sql, host) };
}

/** Workspace side: deletes confirmed `access_outbox` rows for `host` up to `seq`. */
export function ackMirrorHost(sql: SqlStorage, host: ObjectName, seq: number): void {
  sql.exec("DELETE FROM access_outbox WHERE host = ? AND seq <= ?", host, seq);
}

/** Workspace side: hosts that still have undelivered `access_outbox` rows (for alarm retries). */
export function pendingMirrorHosts(sql: SqlStorage): ObjectName[] {
  return sql
    .exec<{ host: string }>("SELECT DISTINCT host FROM access_outbox ORDER BY host")
    .toArray()
    .map((r) => r.host);
}

/** Workspace side: point lookup for absent workspace IDs (`mirrorRows` fallback). */
export function lookupMirrorRows(sql: SqlStorage, req: MirrorLookupRequest): MirrorLookupResponse {
  const members: Member[] =
    req.userIds.length === 0
      ? []
      : sql
          .exec<{ user_id: string; role: Member["role"]; name: string; image: string | null; joined_at: number }>(
            "SELECT user_id, role, name, image, joined_at FROM members WHERE user_id IN (SELECT value FROM json_each(?))",
            JSON.stringify(req.userIds),
          )
          .toArray()
          .map((m) => ({ userId: m.user_id, role: m.role, name: m.name, image: m.image, joinedAt: m.joined_at }));
  const labels: Label[] =
    req.labelIds.length === 0
      ? []
      : sql
          .exec<{ id: string; name: string; color: Label["color"]; archived_at: number | null }>(
            "SELECT id, name, color, archived_at FROM labels WHERE id IN (SELECT value FROM json_each(?))",
            JSON.stringify(req.labelIds),
          )
          .toArray()
          .map((l) => ({ id: l.id, name: l.name, color: l.color, archivedAt: l.archived_at }));
  return { members, labels };
}

// ---- ProjectObject side ----

export function readMirrorState(sql: SqlStorage): MirrorState {
  const raw = sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", MIRROR_STATE_KEY).toArray()[0]?.value;
  if (raw === undefined) return { seq: 0, leaseUntil: 0 };
  return JSON.parse(raw) as MirrorState;
}

export function writeMirrorState(sql: SqlStorage, state: MirrorState): void {
  sql.exec(
    "INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
    MIRROR_STATE_KEY,
    JSON.stringify(state),
  );
}

function applyOneMirrorOp(sql: SqlStorage, op: MirrorOp): MirrorRow {
  switch (op.table) {
    case "members":
      if (op.action === "upsert") {
        const m = op.row;
        sql.exec(
          `INSERT INTO members (user_id, role, name, image, joined_at) VALUES (?, ?, ?, ?, ?)
           ON CONFLICT (user_id) DO UPDATE SET role = excluded.role, name = excluded.name, image = excluded.image, joined_at = excluded.joined_at`,
          m.userId,
          m.role,
          m.name,
          m.image,
          m.joinedAt,
        );
        return { table: "members", userId: m.userId };
      }
      sql.exec("DELETE FROM members WHERE user_id = ?", op.userId);
      return { table: "members", userId: op.userId };
    case "labels":
      if (op.action === "upsert") {
        const l = op.row;
        sql.exec(
          `INSERT INTO labels (id, name, color, archived_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET name = excluded.name, color = excluded.color, archived_at = excluded.archived_at`,
          l.id,
          l.name,
          l.color,
          l.archivedAt,
        );
        return { table: "labels", labelId: l.id };
      }
      sql.exec("DELETE FROM labels WHERE id = ?", op.labelId);
      return { table: "labels", labelId: op.labelId };
    case "projects":
      if (op.action === "upsert") {
        const p = op.row;
        sql.exec(
          `INSERT INTO projects (id, key, name, visibility, created_at, archived_at, color, host) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (id) DO UPDATE SET key = excluded.key, name = excluded.name, visibility = excluded.visibility,
             archived_at = excluded.archived_at, color = excluded.color, host = excluded.host`,
          p.id,
          p.key,
          p.name,
          p.visibility,
          p.createdAt,
          p.archivedAt,
          p.color,
          p.host ?? null,
        );
        return { table: "projects", projectId: p.id };
      }
      sql.exec("DELETE FROM projects WHERE id = ?", op.projectId);
      return { table: "projects", projectId: op.projectId };
    case "project_members":
      if (op.action === "upsert") {
        sql.exec(
          "INSERT OR IGNORE INTO project_members (project_id, user_id) VALUES (?, ?)",
          op.row.projectId,
          op.row.userId,
        );
        return { table: "project_members", projectId: op.row.projectId, userId: op.row.userId };
      }
      sql.exec("DELETE FROM project_members WHERE project_id = ? AND user_id = ?", op.projectId, op.userId);
      return { table: "project_members", projectId: op.projectId, userId: op.userId };
  }
}

/**
 * ProjectObject side: applies mirror entries strictly in `seq` order.
 * - If any entry has `seq > state.seq + 1` (a gap), applies nothing and returns `{ gap: true, seq: state.seq, touched: [] }`.
 * - Old resends (`seq <= state.seq`) are ignored.
 * - Renews `leaseUntil = now + MIRROR_LEASE_MS` ONLY when the result is gap-free (`newSeq === latestSeq`).
 */
export function applyMirrorBatch(
  storage: DurableObjectStorage,
  entries: readonly AccessOutboxEntry[],
  latestSeq: number,
  now: number,
): { gap: boolean; seq: number; touched: MirrorRow[] } {
  const sql = storage.sql;
  return storage.transactionSync(() => {
    const state = readMirrorState(sql);
    const sorted = [...entries].sort((a, b) => a.seq - b.seq);
    const fresh = sorted.filter((e) => e.seq > state.seq);
    if (fresh.length > 0 && fresh[0]!.seq > state.seq + 1) {
      return { gap: true, seq: state.seq, touched: [] };
    }
    let seq = state.seq;
    const touched: MirrorRow[] = [];
    for (const e of fresh) {
      if (e.seq !== seq + 1) {
        return { gap: true, seq, touched };
      }
      touched.push(applyOneMirrorOp(sql, e.op));
      seq = e.seq;
    }
    // Only a gap-free confirmation (`seq === latestSeq`) renews the lease!
    if (seq === latestSeq) {
      writeMirrorState(sql, { seq, leaseUntil: now + MIRROR_LEASE_MS });
    } else if (seq > state.seq) {
      writeMirrorState(sql, { seq, leaseUntil: state.leaseUntil });
    }
    return { gap: false, seq, touched };
  });
}

/** ProjectObject side: writes fallback rows pulled via `mirrorRows` (only inserts missing rows). */
export function insertPulledMirrors(storage: DurableObjectStorage, data: MirrorLookupResponse): void {
  if (data.members.length === 0 && data.labels.length === 0) return;
  const sql = storage.sql;
  storage.transactionSync(() => {
    for (const m of data.members) {
      sql.exec(
        "INSERT OR IGNORE INTO members (user_id, role, name, image, joined_at) VALUES (?, ?, ?, ?, ?)",
        m.userId,
        m.role,
        m.name,
        m.image,
        m.joinedAt,
      );
    }
    for (const l of data.labels) {
      sql.exec(
        "INSERT OR IGNORE INTO labels (id, name, color, archived_at) VALUES (?, ?, ?, ?)",
        l.id,
        l.name,
        l.color,
        l.archivedAt,
      );
    }
  });
}

// ---- Notification outbox (ProjectObject → WorkspaceObject) ----

export function enqueueNotifyOutbox(sql: SqlStorage, items: readonly NotifyDeliveryItem[]): number {
  if (items.length === 0) return 0;
  const maxSeq = sql.exec<{ m: number }>("SELECT COALESCE(MAX(seq), 0) AS m FROM notify_outbox").one().m;
  const lastStored = Number(sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'notify_outbox_seq'").toArray()[0]?.value ?? "0");
  const next = Math.max(maxSeq, lastStored) + 1;
  sql.exec("INSERT INTO meta (key, value) VALUES ('notify_outbox_seq', ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", String(next));
  sql.exec("INSERT INTO notify_outbox (seq, items) VALUES (?, ?)", next, JSON.stringify(items));
  return next;
}

export function readNotifyOutbox(sql: SqlStorage): NotifyOutboxEntry[] {
  return sql
    .exec<{ seq: number; items: string }>("SELECT seq, items FROM notify_outbox ORDER BY seq")
    .toArray()
    .map((r) => ({ seq: r.seq, items: JSON.parse(r.items) as NotifyDeliveryItem[] }));
}

export function ackNotifyOutbox(sql: SqlStorage, seq: number): void {
  sql.exec("DELETE FROM notify_outbox WHERE seq <= ?", seq);
}

/** Workspace side: applies notification batches from `host` strictly in `seq` order, ignoring resends. */
export function applyHostNotifications(
  storage: DurableObjectStorage,
  host: ObjectName,
  entries: readonly NotifyOutboxEntry[],
): { appliedSeq: number; written: NotifyDeliveryItem[] } {
  const sql = storage.sql;
  const key = `${NOTIFY_SEQ_PREFIX}${host}`;
  return storage.transactionSync(() => {
    let seq = Number(sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = ?", key).toArray()[0]?.value ?? "0");
    const written: NotifyDeliveryItem[] = [];
    for (const entry of [...entries].sort((a, b) => a.seq - b.seq)) {
      if (entry.seq <= seq) continue;
      for (const item of entry.items) {
        sql.exec(
          `INSERT OR IGNORE INTO notifications (id, user_id, project_id, issue_id, kind, actor, created_at, read_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, NULL)`,
          item.id,
          item.userId,
          item.projectId,
          item.issueId,
          item.kind,
          JSON.stringify(item.actor),
          item.createdAt,
        );
        written.push(item);
      }
      seq = entry.seq;
    }
    sql.exec("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value", key, String(seq));
    return { appliedSeq: seq, written };
  });
}
