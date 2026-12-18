// Dedicated per-project Durable Object (Task 4.3, decision 0004, decision 0009).
// Runs the same WORKSPACE_MIGRATIONS with `meta.role = "project"`, so all project-scope apply, read,
// snapshot, search, and housekeeping code runs unchanged.
//
// Invariants (decision 0004):
// - Uninitialized guard: runs NO migration in constructor and answers 404 until `WorkspaceObject` calls `initProject`.
// - Mirror (P2): keeps read-only mirrors of `members`, `labels`, its `projects` row, and its `project_members` rows.
// - Lease (Review Focus #3): `MIRROR_LEASE_MS = 300 s`. Only a gap-free confirmation (`seq === latestSeq`) renews it.
//   After expiry, confirms via `mirrorDelta` before admitting connections, applying transactions, or fanning out;
//   if the workspace object is unreachable, fails closed.
// - Pull-on-miss fallback: before `hub.commit`, pulls absent `assigneeId`/`labelId` rows via `mirrorRows`.
// - Notifications: writes to `notify_outbox` and pushes to `WorkspaceObject.receiveNotifications`, retrying on alarm.
import { can, canSeeProject, type AttachmentType, type Role } from "@filigree/domain";
import type { QueryNode } from "@filigree/query";
import {
  describeZodError,
  MIRROR_LEASE_MS,
  projectObjectName,
  transaction,
  TX_MAX_BYTES,
  type Actor,
  type Transaction,
} from "@filigree/sync";
import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env";
import { IsolateStart, markRoute } from "../route-mark";
import type { ApplyResult } from "../workspace/apply";
import { fetchMirrorDelta, fetchMirrorRows, pushHostNotifications } from "../workspace/cross-project";
import { ftsBackfillNext, ftsBackfillStep } from "../workspace/fts-backfill";
import {
  deletePurgedAttachments,
  HOUSEKEEP_RETRY_MS,
  housekeepNext,
  housekeepStep,
  liveAttachmentIdsIn,
  type HousekeepResult,
} from "../workspace/housekeep";
import { ACTOR_HEADER, armAtOrBefore, Hub, parseActorHeader } from "../workspace/hub";
import { migrate } from "../workspace/migrate";
import {
  ackNotifyOutbox,
  applyMirrorBatch,
  insertPulledMirrors,
  readMirrorState,
  readNotifyOutbox,
  writeMirrorState,
  type AccessOutboxEntry,
  type ProjectInitOptions,
} from "../workspace/mirror";
import type { DownloadTarget, UploadTarget } from "../workspace/object";
import {
  issueByKey,
  issueHistory,
  LIST_CURSOR_MAX,
  listStatesFor,
  lookup,
  type IssueByKeyOptions,
  type IssueDetail,
  type IssueHistoryOptions,
  type IssueHistoryPage,
  type ListPage,
  type Lookup,
  type ReadRefusal,
  type Resolved,
  type StateView,
} from "../workspace/reads";
import { WORKSPACE_MIGRATIONS } from "../workspace/schema";
import {
  facetsHost,
  searchHost,
  type FacetCount,
  type FacetRefusal,
  type HostFacetOptions,
  type HostSearchOptions,
  type HostSearchPage,
  type SearchRefusal,
} from "../workspace/search";
import { snapshotResponse } from "../workspace/snapshot";

const isolateStart = new IsolateStart();
const JOB_RETRY_MS = 10 * 60_000;
const NOTIFY_RETRY_MS = 5_000;
const NOT_A_MEMBER: ReadRefusal = { error: "not_found", message: "workspace not found, or you are no longer a member of it" };
const listCursor = (c: unknown): string | null => (typeof c === "string" && c.length > 0 && c.length <= LIST_CURSOR_MAX ? c : null);

function jsonBytes(value: unknown): number | null {
  try {
    const json = JSON.stringify(value);
    if (json === undefined) return null;
    return new TextEncoder().encode(json).byteLength;
  } catch {
    return null;
  }
}

async function runJob(name: string, job: () => number | null | Promise<number | null>): Promise<number | null> {
  try {
    return await job();
  } catch (e) {
    console.error(`project object alarm job "${name}" failed`, e);
    return Date.now() + JOB_RETRY_MS;
  }
}

export class ProjectObject extends DurableObject<Env> {
  private readonly hub: Hub;
  private initialized = false;
  private workspaceId: string | null = null;
  private projectId: string | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.hub = new Hub(ctx, env, () => {}, () => {
      this.ctx.waitUntil(this.drainNotifyOutbox());
    });
    // Decision 0004: an uninitialized project object runs NO migration until `initProject` is called.
    void ctx.blockConcurrencyWhile(async () => {
      const hasMeta =
        ctx.storage.sql
          .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'")
          .toArray().length > 0;
      if (!hasMeta) return;
      const ws = ctx.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'workspace_id'").toArray()[0]?.value;
      const proj = ctx.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'project_id'").toArray()[0]?.value;
      if (ws === undefined || proj === undefined) return;
      this.initialized = true;
      this.workspaceId = ws;
      this.projectId = proj;
      migrate(ctx.storage, WORKSPACE_MIGRATIONS);
      const backfill = ftsBackfillNext(ctx.storage.sql);
      if (backfill !== null) await armAtOrBefore(ctx.storage, backfill);
      const hk = housekeepNext(ctx.storage.sql);
      if (hk !== null) await armAtOrBefore(ctx.storage, hk);
    });
  }

  private get objectName(): string {
    return projectObjectName(this.workspaceId!, this.projectId!);
  }

  /**
   * Initializes this project object (called by `WorkspaceObject` when creating a hosted project).
   * Idempotent: if already initialized for the same `(workspaceId, projectId)`, returns ok.
   */
  async initProject(opts: ProjectInitOptions): Promise<{ ok: true }> {
    markRoute(this.env, "project rpc initProject", isolateStart.next());
    if (this.initialized) {
      if (this.workspaceId !== opts.workspaceId || this.projectId !== opts.project.id) {
        throw new Error(`project object already initialized for ${this.workspaceId}:${this.projectId}`);
      }
      return { ok: true };
    }
    const storage = this.ctx.storage;
    migrate(storage, WORKSPACE_MIGRATIONS);
    const now = Date.now();
    storage.transactionSync(() => {
      const sql = storage.sql;
      sql.exec(
        "INSERT OR REPLACE INTO meta (key, value) VALUES ('workspace_id', ?), ('role', 'project'), ('project_id', ?), ('pruned_floor', '0')",
        opts.workspaceId,
        opts.project.id,
      );
      writeMirrorState(sql, { seq: opts.mirrorSeq, leaseUntil: now + MIRROR_LEASE_MS });
      for (const m of opts.members) {
        sql.exec(
          "INSERT OR REPLACE INTO members (user_id, role, name, image, joined_at) VALUES (?, ?, ?, ?, ?)",
          m.userId,
          m.role,
          m.name,
          m.image,
          m.joinedAt,
        );
      }
      for (const l of opts.labels) {
        sql.exec(
          "INSERT OR REPLACE INTO labels (id, name, color, archived_at) VALUES (?, ?, ?, ?)",
          l.id,
          l.name,
          l.color,
          l.archivedAt,
        );
      }
      const p = opts.project;
      sql.exec(
        "INSERT OR REPLACE INTO projects (id, key, name, visibility, created_at, archived_at, color, host) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        p.id,
        p.key,
        p.name,
        p.visibility,
        p.createdAt,
        p.archivedAt,
        p.color,
        p.host ?? projectObjectName(opts.workspaceId, p.id),
      );
      for (const pm of opts.projectMembers) {
        sql.exec("INSERT OR IGNORE INTO project_members (project_id, user_id) VALUES (?, ?)", pm.projectId, pm.userId);
      }
      sql.exec("INSERT OR IGNORE INTO counters (project_id, issue_counter) VALUES (?, 0)", p.id);
      for (const s of opts.workflowStates) {
        sql.exec(
          "INSERT OR REPLACE INTO workflow_states (id, project_id, name, category, position) VALUES (?, ?, ?, ?, ?)",
          s.id,
          s.projectId,
          s.name,
          s.category,
          s.position,
        );
      }
    });
    this.initialized = true;
    this.workspaceId = opts.workspaceId;
    this.projectId = opts.project.id;
    return { ok: true };
  }

  /**
   * Ensures this host's mirror lease (`MIRROR_LEASE_MS`, 300 s) is current. Inside the lease it makes no RPC.
   * When expired, confirms with `WorkspaceObject.mirrorDelta`; if unreachable, returns false (fail closed).
   */
  private async ensureLease(now = Date.now()): Promise<boolean> {
    if (!this.initialized || this.workspaceId === null || this.projectId === null) return false;
    const state = readMirrorState(this.ctx.storage.sql);
    if (now <= state.leaseUntil) return true;
    try {
      const delta = await fetchMirrorDelta(this.env, this.workspaceId, this.objectName, state.seq);
      const applied = applyMirrorBatch(this.ctx.storage, delta.rows, delta.latestSeq, now);
      if (applied.touched.length > 0) this.hub.onMirrorChanged(applied.touched);
      return !applied.gap && applied.seq === delta.latestSeq;
    } catch (e) {
      console.error("filigree: project object mirror lease confirmation failed (failing closed)", this.objectName, e);
      return false;
    }
  }

  /** Pull-on-miss fallback (decision 0004): pulls any referenced user/label IDs absent from the local mirror. */
  private async pullMissingMirrors(actor: Actor, tx: Transaction): Promise<void> {
    if (!this.initialized || this.workspaceId === null) return;
    const sql = this.ctx.storage.sql;
    const userIds = new Set<string>([actor.userId]);
    const labelIds = new Set<string>();
    for (const op of tx.ops) {
      if (op.kind === "issue.create" && op.assigneeId) userIds.add(op.assigneeId);
      if (op.kind === "issue.update" && op.patch.assigneeId) userIds.add(op.patch.assigneeId);
      if (op.kind === "issue.addLabel") labelIds.add(op.labelId);
    }
    const missingUsers: string[] = [];
    for (const u of userIds) {
      if (sql.exec("SELECT 1 FROM members WHERE user_id = ?", u).toArray().length === 0) missingUsers.push(u);
    }
    const missingLabels: string[] = [];
    for (const l of labelIds) {
      if (sql.exec("SELECT 1 FROM labels WHERE id = ?", l).toArray().length === 0) missingLabels.push(l);
    }
    if (missingUsers.length === 0 && missingLabels.length === 0) return;
    try {
      const data = await fetchMirrorRows(this.env, this.workspaceId, { userIds: missingUsers, labelIds: missingLabels });
      insertPulledMirrors(this.ctx.storage, data);
    } catch (e) {
      console.error("filigree: pullMissingMirrors failed", this.objectName, e);
    }
  }

  /** Receives pushed mirror updates from `WorkspaceObject`. Fills any gap via `mirrorDelta` before applying. */
  async syncAccess(entries: AccessOutboxEntry[], latestSeq: number, now = Date.now()): Promise<{ seq: number }> {
    markRoute(this.env, "project rpc syncAccess", isolateStart.next());
    if (!this.initialized || this.workspaceId === null) return { seq: 0 };
    const first = applyMirrorBatch(this.ctx.storage, entries, latestSeq, now);
    if (first.touched.length > 0) this.hub.onMirrorChanged(first.touched);
    if (!first.gap) return { seq: first.seq };
    // Gap detected: pull missing delta from workspace object and apply in strict seq order.
    const delta = await fetchMirrorDelta(this.env, this.workspaceId, this.objectName, first.seq);
    if (delta.rows.length === 0) return { seq: first.seq };
    const filled = applyMirrorBatch(this.ctx.storage, delta.rows, Math.max(latestSeq, delta.latestSeq), now);
    if (filled.touched.length > 0) this.hub.onMirrorChanged(filled.touched);
    return { seq: filled.seq };
  }

  /** Pushes pending `notify_outbox` entries to `WorkspaceObject`, deleting acked rows; arms alarm on failure. */
  private async drainNotifyOutbox(): Promise<number | null> {
    if (!this.initialized || this.workspaceId === null) return null;
    const entries = readNotifyOutbox(this.ctx.storage.sql);
    if (entries.length === 0) return null;
    try {
      const { appliedSeq } = await pushHostNotifications(this.env, this.workspaceId, this.objectName, entries);
      ackNotifyOutbox(this.ctx.storage.sql, appliedSeq);
      return readNotifyOutbox(this.ctx.storage.sql).length > 0 ? Date.now() + NOTIFY_RETRY_MS : null;
    } catch (e) {
      console.error("filigree: pushing notify_outbox to workspace object failed", this.objectName, e);
      const retryAt = Date.now() + NOTIFY_RETRY_MS;
      await armAtOrBefore(this.ctx.storage, retryAt);
      return retryAt;
    }
  }

  override async fetch(request: Request): Promise<Response> {
    const start = isolateStart.next();
    if (!this.initialized) return Response.json({ error: "not_found" }, { status: 404 });
    if (!(await this.ensureLease())) return Response.json({ error: "mirror_lease_expired" }, { status: 503 });
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname.endsWith("/snapshot")) {
      markRoute(this.env, "project object GET /snapshot", start);
      const actor = parseActorHeader(request.headers.get(ACTOR_HEADER));
      if (!actor) return Response.json({ error: "bad_actor" }, { status: 400 });
      return snapshotResponse(this.ctx.storage.sql, actor.userId, url);
    }
    markRoute(this.env, "project object GET /sync", start);
    return this.hub.accept(request);
  }

  override async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    if (!this.initialized) return;
    if (!(await this.ensureLease())) {
      try {
        ws.close(1013, "mirror lease expired");
      } catch {
        // already closed
      }
      return;
    }
    this.hub.message(ws, message, isolateStart.next());
  }

  override webSocketClose(ws: WebSocket): void {
    markRoute(this.env, "project ws close", isolateStart.next());
    if (this.initialized) this.hub.closed(ws);
  }

  override async alarm(): Promise<void> {
    markRoute(this.env, "project alarm", isolateStart.next());
    if (!this.initialized) return;
    const wants = [
      await runJob("session expiry", () => this.hub.alarm()),
      await runJob("fts backfill", () => ftsBackfillStep(this.ctx.storage)),
      await runJob("housekeeping", () => this.housekeepAlarmStep()),
      await runJob("notify outbox", () => this.drainNotifyOutbox()),
    ];
    const next = wants.reduce<number | null>((min, t) => (t !== null && (min === null || t < min) ? t : min), null);
    if (next !== null) await this.ctx.storage.setAlarm(next);
  }

  /** Task 4.8: schema version (`meta.schema_version`) and issue count for upgrade health checks. */
  async schemaHealth(): Promise<{ schemaVersion: number; issueCount: number }> {
    markRoute(this.env, "project rpc schemaHealth", isolateStart.next());
    const sql = this.ctx.storage.sql;
    const ver = Number(sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'schema_version'").toArray()[0]?.value ?? "0");
    const count = sql.exec<{ n: number }>("SELECT COUNT(*) AS n FROM issues").one().n;
    return { schemaVersion: ver, issueCount: count };
  }

  /** Sign-out: closes every socket opened under that session with 4401 (the session ended). */
  async closeSessionSockets(sessionId: string): Promise<void> {
    markRoute(this.env, "project rpc closeSessionSockets", isolateStart.next());
    this.hub.closeSession(sessionId);
  }

  async submit(actor: Actor, tx: Transaction): Promise<ApplyResult> {
    markRoute(this.env, "project rpc submit", isolateStart.next());
    if (!this.initialized || tx.projectId !== this.projectId) {
      return { ok: false, code: "moved", message: "project is not hosted by this object" };
    }
    const bytes = jsonBytes(tx);
    if (bytes === null || bytes > TX_MAX_BYTES) {
      return { ok: false, code: "invalid", message: bytes === null ? "transaction is not JSON" : `transaction is ${bytes} bytes; at most ${TX_MAX_BYTES} are allowed` };
    }
    const parsed = transaction.safeParse(tx);
    if (!parsed.success) return { ok: false, code: "invalid", message: describeZodError(parsed.error) };
    if (!(await this.ensureLease())) {
      return { ok: false, code: "rate_limited", message: "project host could not confirm permissions; try again" };
    }
    await this.pullMissingMirrors(actor, parsed.data);
    return this.hub.commit(actor, parsed.data);
  }

  async search(actor: Actor, ast: QueryNode, opts: HostSearchOptions): Promise<HostSearchPage | SearchRefusal> {
    markRoute(this.env, "project rpc search", isolateStart.next());
    if (!this.initialized) return { error: "forbidden" };
    if (!(await this.ensureLease())) return { error: "forbidden" };
    const role = this.roleOf(actor.userId);
    if (role === null) return { error: "forbidden" };
    return searchHost(this.ctx.storage.sql, actor, role, ast, opts);
  }

  async facets(actor: Actor, ast: QueryNode, opts: HostFacetOptions): Promise<{ counts: FacetCount[] } | FacetRefusal> {
    markRoute(this.env, "project rpc facets", isolateStart.next());
    if (!this.initialized) return { error: "forbidden" };
    if (!(await this.ensureLease())) return { error: "forbidden" };
    const role = this.roleOf(actor.userId);
    if (role === null) return { error: "forbidden" };
    return facetsHost(this.ctx.storage.sql, actor, role, ast, opts);
  }

  async issueByKey(userId: string, key: string, opts: IssueByKeyOptions = {}): Promise<IssueDetail | ReadRefusal> {
    markRoute(this.env, "project rpc issueByKey", isolateStart.next());
    if (!this.initialized || !(await this.ensureLease())) return NOT_A_MEMBER;
    const role = this.roleOf(userId);
    if (role === null) return NOT_A_MEMBER;
    return issueByKey(this.ctx.storage.sql, userId, role, key, opts);
  }

  async issueHistory(userId: string, key: string, opts: IssueHistoryOptions = {}): Promise<IssueHistoryPage | ReadRefusal> {
    markRoute(this.env, "project rpc issueHistory", isolateStart.next());
    if (!this.initialized || !(await this.ensureLease())) return NOT_A_MEMBER;
    const role = this.roleOf(userId);
    if (role === null) return NOT_A_MEMBER;
    return issueHistory(this.ctx.storage.sql, userId, role, key, opts);
  }

  async lookup(userId: string, q: Lookup): Promise<Resolved | ReadRefusal> {
    markRoute(this.env, "project rpc lookup", isolateStart.next());
    if (!this.initialized || !(await this.ensureLease())) return NOT_A_MEMBER;
    const role = this.roleOf(userId);
    if (role === null) return NOT_A_MEMBER;
    return lookup(this.ctx.storage.sql, userId, role, q);
  }

  async listWorkflowStates(userId: string, projectKey: string | null, cursor: string | null): Promise<ListPage<StateView> | ReadRefusal> {
    markRoute(this.env, "project rpc listWorkflowStates", isolateStart.next());
    if (!this.initialized || !(await this.ensureLease())) return NOT_A_MEMBER;
    const role = this.roleOf(userId);
    if (role === null) return NOT_A_MEMBER;
    return listStatesFor(this.ctx.storage.sql, userId, role, projectKey, listCursor(cursor));
  }

  async uploadTarget(userId: string, issueId: string): Promise<UploadTarget> {
    markRoute(this.env, "project rpc uploadTarget", isolateStart.next());
    if (!this.initialized || !(await this.ensureLease())) return { ok: false, code: "forbidden" };
    const role = this.roleOf(userId);
    if (role === null) return { ok: false, code: "forbidden" };
    const issue = this.ctx.storage.sql.exec<{ project_id: string }>("SELECT project_id FROM issues WHERE id = ?", issueId).toArray()[0];
    if (issue === undefined || !this.canSee(userId, role, issue.project_id)) return { ok: false, code: "not_found" };
    if (!can(role, "issue.write")) return { ok: false, code: "forbidden" };
    return { ok: true, projectId: issue.project_id };
  }

  async downloadTarget(userId: string, attachmentId: string): Promise<DownloadTarget | null> {
    markRoute(this.env, "project rpc downloadTarget", isolateStart.next());
    if (!this.initialized || !(await this.ensureLease())) return null;
    const role = this.roleOf(userId);
    if (role === null) return null;
    const row = this.ctx.storage.sql
      .exec<{ project_id: string; name: string; content_type: AttachmentType; size: number; removed_at: number | null }>(
        "SELECT project_id, name, content_type, size, removed_at FROM attachments WHERE id = ?",
        attachmentId,
      )
      .toArray()[0];
    if (row === undefined || row.removed_at !== null || !this.canSee(userId, role, row.project_id)) return null;
    return { name: row.name, contentType: row.content_type, size: row.size };
  }

  async housekeep(opts: { now?: number } = {}): Promise<Omit<HousekeepResult, "purgedChanges" | "r2Deletes">> {
    markRoute(this.env, "project rpc housekeep", isolateStart.next());
    if (!this.initialized) {
      return { more: false, syncLogDeleted: 0, appliedTxDeleted: 0, trashPurged: 0, notificationsDeleted: 0, tombstonesDeleted: 0, prunedFloor: 0 };
    }
    const now = opts.now ?? Date.now();
    const res = housekeepStep(this.ctx.storage, now);
    if (res.purgedChanges.length > 0) this.hub.broadcastChanges(res.purgedChanges);
    if (res.r2Deletes.length > 0) this.ctx.waitUntil(deletePurgedAttachments(this.env, res.r2Deletes));
    if (res.more) await armAtOrBefore(this.ctx.storage, now + HOUSEKEEP_RETRY_MS);
    return {
      more: res.more,
      syncLogDeleted: res.syncLogDeleted,
      appliedTxDeleted: res.appliedTxDeleted,
      trashPurged: res.trashPurged,
      notificationsDeleted: res.notificationsDeleted,
      tombstonesDeleted: res.tombstonesDeleted,
      prunedFloor: res.prunedFloor,
    };
  }

  private async housekeepAlarmStep(): Promise<number | null> {
    if (housekeepNext(this.ctx.storage.sql) === null) return null;
    const now = Date.now();
    const res = housekeepStep(this.ctx.storage, now);
    if (res.purgedChanges.length > 0) this.hub.broadcastChanges(res.purgedChanges);
    if (res.r2Deletes.length > 0) await deletePurgedAttachments(this.env, res.r2Deletes);
    return res.more ? now + HOUSEKEEP_RETRY_MS : null;
  }

  async liveAttachmentIds(ids: string[]): Promise<string[]> {
    markRoute(this.env, "project rpc liveAttachmentIds", isolateStart.next());
    if (!this.initialized) return [];
    return liveAttachmentIdsIn(this.ctx.storage.sql, ids);
  }

  /** Test/admin helper: returns the object's current mirror state. */
  async mirrorState(): Promise<{ initialized: boolean; seq: number; leaseUntil: number }> {
    if (!this.initialized) return { initialized: false, seq: 0, leaseUntil: 0 };
    const s = readMirrorState(this.ctx.storage.sql);
    return { initialized: true, seq: s.seq, leaseUntil: s.leaseUntil };
  }

  private canSee(userId: string, role: Role, projectId: string): boolean {
    const sql = this.ctx.storage.sql;
    const project = sql.exec<{ visibility: "workspace" | "private" }>("SELECT visibility FROM projects WHERE id = ?", projectId).toArray()[0];
    if (project === undefined) return false;
    const member =
      project.visibility === "private" &&
      sql.exec("SELECT 1 FROM project_members WHERE project_id = ? AND user_id = ?", projectId, userId).toArray().length > 0;
    return canSeeProject({ userId, role }, project, new Set(member ? [userId] : []));
  }

  private roleOf(userId: string): Role | null {
    return this.ctx.storage.sql.exec<{ role: Role }>("SELECT role FROM members WHERE user_id = ?", userId).toArray()[0]?.role ?? null;
  }
}
