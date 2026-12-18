import { can, canSeeProject, defaultProjectColor, isValidProjectKey, type AttachmentType, type Member, type Project, type Role } from "@filigree/domain";
import type { QueryNode } from "@filigree/query";
import { creatorStillInvites, revokeInvitesBy } from "../db/invites";
import { describeZodError, transaction, TX_MAX_BYTES, type Actor, type NotificationPage, type RejectCode, type Transaction } from "@filigree/sync";
import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env";
import { txLog } from "../log";
import { AGENT_DELETES_PER_MINUTE, AGENT_WRITES_PER_MINUTE, AgentRateLimiter, CHARGE_MAX, recentAgentCalls, type CallKind } from "../mcp/rate-limit";
import { IsolateStart, markRoute } from "../route-mark";
import { CountingSql, checkRemoval, createProject, insertEntity, logInsert, removeMemberRows, type ApplyResult, type MirrorRow } from "./apply";
import { upsertDevMember, upsertMember, upsertSeedRows, type DevMember, type SeedRow, type SeedTable } from "./dev-seed";
import { ftsBackfillNext, ftsBackfillStep } from "./fts-backfill";
import {
  deletePurgedAttachments,
  HOUSEKEEP_RETRY_MS,
  housekeepNext,
  housekeepStep,
  liveAttachmentIdsIn,
  type HousekeepResult,
} from "./housekeep";
import { ACTOR_HEADER, armAtOrBefore, Hub, parseActorHeader } from "./hub";
import { migrate } from "./migrate";
import {
  issueByKey,
  issueHistory,
  LIST_CURSOR_MAX,
  listLabelsFor,
  listMembersFor,
  listProjectsFor,
  listStatesFor,
  lookup,
  type IssueByKeyOptions,
  type IssueDetail,
  type IssueHistoryOptions,
  type IssueHistoryPage,
  type LabelRef,
  type ListPage,
  type Lookup,
  type MemberView,
  type ProjectView,
  type ReadRefusal,
  type Resolved,
  type StateView,
} from "./reads";
import { listNotifications } from "./notify";
import { WORKSPACE_MIGRATIONS } from "./schema";
import {
  facetsHost,
  searchHost,
  type FacetCount,
  type FacetRefusal,
  type HostFacetOptions,
  type HostSearchOptions,
  type HostSearchPage,
  type SearchRefusal,
} from "./search";
import { snapshotResponse } from "./snapshot";

export type InitOptions = {
  workspaceId: string;
  owner: { userId: string; name: string; image: string | null };
  firstProject: { key: string; name: string };
};

/**
 * A member an invite adds (`addMember`): the user's profile from D1, the invite's role and its creator. `confirmedAfter`:
 * the `removedAt` of an earlier refusal, passed back once the route has written the D1 membership after it.
 */
export type NewMember = { userId: string; name: string; image: string | null; role: Exclude<Role, "owner">; invitedBy: string; confirmedAfter?: number };

/** What `addMember` did. `removedAt`: refused because the user was removed then, less than `REMOVED_MEMBER_HOLD_MS` ago. */
export type AddMemberResult = { added: boolean; refused: boolean; removedAt?: number };

/**
 * How long after a removal an invite accept must prove (`NewMember.confirmedAfter`) that its D1 membership is newer than
 * the removal. Longer than any accept's round trips; after it, the removal's D1 delete and link revocation stand alone.
 */
export const REMOVED_MEMBER_HOLD_MS = 10 * 60_000;

/** Where an upload may go (`uploadTarget`): the issue's project, or why not. */
export type UploadTarget = { ok: true; projectId: string } | { ok: false; code: "not_found" | "forbidden" };

/** A shown attachment the caller may download (`downloadTarget`). */
export type DownloadTarget = { name: string; contentType: AttachmentType; size: number };

/** One `sync_log` row as `GET /api/dev/sync-log` returns it. */
export type DevSyncLogChange = { syncId: number; txId: string; entity: string; entityId: string; action: string };

/** Most rows `devSyncLog` returns; it reads one more to tell whether it stopped short. */
export const DEV_SYNC_LOG_MAX = 1000;
const DEV_SYNC_LOG_COLUMNS = "SELECT sync_id, tx_id, entity, entity_id, action FROM sync_log";
const DEV_SYNC_LOG_BY_TX = `${DEV_SYNC_LOG_COLUMNS} WHERE tx_id = ? ORDER BY sync_id LIMIT ?`;
const DEV_SYNC_LOG_BY_ENTITY = `${DEV_SYNC_LOG_COLUMNS} WHERE entity_id = ? ORDER BY sync_id LIMIT ?`;

/** `submit`'s options (Task 3.10): `limit` charges the call to the actor's agent rate limit. */
/**
 * `submit`'s options (Task 3.10): `limit` charges the agent rate limit (decision 0008) as a write or a delete, for `count`
 * transactions at once (default 1, at most `CHARGE_MAX`): the tool call's every transaction, taken by its first.
 */
export type SubmitOptions = { limit?: CallKind; count?: number };

/** What a read RPC answers a caller who is not (or no longer) a member. */
const NOT_A_MEMBER: ReadRefusal = { error: "not_found", message: "workspace not found, or you are no longer a member of it" };

/** A list cursor as the read RPCs take it: a bounded string, else from the start. */
const listCursor = (c: unknown): string | null => (typeof c === "string" && c.length > 0 && c.length <= LIST_CURSOR_MAX ? c : null);

/** UTF-8 bytes of `value` as JSON, or null when it is not JSON (`submit`, against `TX_MAX_BYTES`). */
function jsonBytes(value: unknown): number | null {
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    return null;
  }
  if (json === undefined) return null;
  return new TextEncoder().encode(json).byteLength;
}

/**
 * Cold for the first invocation this object isolate handles, warm after (route-mark.ts). Every entry point
 * below marks, so that first invocation is the one tagged cold, whatever kind it is.
 */
const isolateStart = new IsolateStart();

/** How long an alarm job that threw waits before it is tried again. */
const JOB_RETRY_MS = 10 * 60_000;

async function runJob(name: string, job: () => number | null | Promise<number | null>): Promise<number | null> {
  try {
    return await job();
  } catch (e) {
    console.error(`alarm job "${name}" failed`, e);
    return Date.now() + JOB_RETRY_MS;
  }
}

export class WorkspaceObject extends DurableObject<Env> {
  private readonly hub: Hub;
  /** Agent rate limits (decision 0008): in memory, rebuilt per agent from the last minute of `applied_tx` after a wake. */
  private readonly limiter = new AgentRateLimiter((actor, since) => recentAgentCalls(this.ctx.storage.sql, actor, since));

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      migrate(ctx.storage, WORKSPACE_MIGRATIONS);
      // The v9 migration leaves the FTS5 backfill to the alarm. Arming here (only ever earlier) also restarts
      // a backfill or housekeeping pass whose alarm was lost.
      const backfill = ftsBackfillNext(ctx.storage.sql);
      if (backfill !== null) await armAtOrBefore(ctx.storage, backfill);
      const hk = housekeepNext(ctx.storage.sql);
      if (hk !== null) await armAtOrBefore(ctx.storage, hk);
    });
    this.hub = new Hub(ctx, env, (userIds, txId) => this.revokeInvitesOf(userIds, txId));
  }

  /**
   * Requests the Worker forwards with the actor header set: `GET /api/w/:workspaceId/snapshot`
   * (one snapshot page) and the sync WebSocket upgrade (everything else).
   */
  override async fetch(request: Request): Promise<Response> {
    const start = isolateStart.next();
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname.endsWith("/snapshot")) {
      markRoute(this.env, "object GET /api/w/:workspaceId/snapshot", start);
      const actor = parseActorHeader(request.headers.get(ACTOR_HEADER));
      if (!actor) return Response.json({ error: "bad_actor" }, { status: 400 });
      return snapshotResponse(this.ctx.storage.sql, actor.userId, url);
    }
    // Only upgrades are served past this point (hub.accept answers anything else 426).
    const upgrade = request.method === "GET" && request.headers.get("upgrade")?.toLowerCase() === "websocket";
    markRoute(this.env, upgrade ? "object GET /api/w/:workspaceId/sync" : `object ${request.method} (not an upgrade)`, start);
    return this.hub.accept(request);
  }

  override webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): void {
    this.hub.message(ws, message, isolateStart.next());
  }

  override webSocketClose(ws: WebSocket): void {
    markRoute(this.env, "ws close", isolateStart.next());
    this.hub.closed(ws);
  }

  /**
   * The object has one alarm and several jobs, so this is a multiplexer: it runs each job (the hub's
   * session expiry, one FTS5 backfill batch; Task 4.2 adds the prune), each returning the next time it
   * wants or null, and sets one alarm for the earliest. A job that throws is logged and tried again in
   * `JOB_RETRY_MS`, so it never takes the other jobs' alarm down with it.
   */
  override async alarm(): Promise<void> {
    markRoute(this.env, "alarm", isolateStart.next());
    const wants = [
      await runJob("session expiry", () => this.hub.alarm()),
      await runJob("fts backfill", () => ftsBackfillStep(this.ctx.storage)),
      await runJob("housekeeping", () => this.housekeepAlarmStep()),
    ];
    const next = wants.reduce<number | null>((min, t) => (t !== null && (min === null || t < min) ? t : min), null);
    if (next !== null) await this.ctx.storage.setAlarm(next);
  }

  /** Runs one housekeeping step (Task 4.2, called by the daily cron via `forEachHost`); arms alarm if more batches remain. */
  async housekeep(opts: { now?: number } = {}): Promise<Omit<HousekeepResult, "purgedChanges" | "r2Deletes">> {
    markRoute(this.env, "rpc housekeep", isolateStart.next());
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

  /** Continuation of a multi-batch housekeeping run inside `alarm()`'s multiplexer. */
  private async housekeepAlarmStep(): Promise<number | null> {
    if (housekeepNext(this.ctx.storage.sql) === null) return null;
    const now = Date.now();
    const res = housekeepStep(this.ctx.storage, now);
    if (res.purgedChanges.length > 0) this.hub.broadcastChanges(res.purgedChanges);
    if (res.r2Deletes.length > 0) await deletePurgedAttachments(this.env, res.r2Deletes);
    return res.more ? now + HOUSEKEEP_RETRY_MS : null;
  }

  /** Which of `ids` have a live (non-removed) `attachments` row in this object (Task 4.2 R2 orphan sweep). */
  async liveAttachmentIds(ids: string[]): Promise<string[]> {
    markRoute(this.env, "rpc liveAttachmentIds", isolateStart.next());
    return liveAttachmentIdsIn(this.ctx.storage.sql, ids);
  }

  /**
   * Applies one transaction (RPC; the HTTP routes and the MCP tools) and fans it out to open sockets, through the
   * same serialized path as a socket `tx`. The transaction is validated here, at the object's boundary, and held to
   * `TX_MAX_BYTES` as a socket frame is. `opts.limit` (the MCP tools, Task 3.10): charge the actor's agent rate limit
   * (decision 0008) for `opts.count` transactions of that kind, all or none; over it, `rate_limited` and nothing is
   * applied. A tool call that sends several transactions takes the charge for all of them with its first.
   */
  async submit(actor: Actor, tx: Transaction, opts: SubmitOptions = {}): Promise<ApplyResult> {
    markRoute(this.env, "rpc submit", isolateStart.next(), typeof tx?.id === "string" ? tx.id : undefined);
    const bytes = jsonBytes(tx);
    if (bytes === null || bytes > TX_MAX_BYTES) {
      return { ok: false, code: "invalid", message: bytes === null ? "transaction is not JSON" : `transaction is ${bytes} bytes; at most ${TX_MAX_BYTES} are allowed` };
    }
    const parsed = transaction.safeParse(tx);
    if (!parsed.success) return { ok: false, code: "invalid", message: describeZodError(parsed.error) };
    const count = opts.count === undefined ? 1 : Math.trunc(opts.count);
    if (opts.limit !== undefined && !(count >= 1 && count <= CHARGE_MAX)) return { ok: false, code: "invalid", message: `a charge of ${count} transactions` };
    if (opts.limit !== undefined && !this.limiter.take(actor, opts.limit, Date.now(), count)) {
      const per = opts.limit === "delete" ? AGENT_DELETES_PER_MINUTE : AGENT_WRITES_PER_MINUTE;
      return { ok: false, code: "rate_limited", message: `at most ${per} ${opts.limit} transactions a minute per agent; this call needs ${count}: wait and try again` };
    }
    return this.hub.commit(actor, parsed.data);
  }

  /**
   * The hook `applyTransaction` takes (decision 0004 rule 6): mirrored workspace rows changed.
   * A `members` or `project_members` row refreshes that user's sockets; a `projects` row refreshes all.
   */
  onMirrorChanged(rows: MirrorRow[]): void {
    this.hub.onMirrorChanged(rows);
  }

  /**
   * Creates the workspace: meta, the owner, the first project with its counter and default states.
   * Idempotent: on an object that already holds this workspace it writes nothing. Returns the id of
   * the project keyed `firstProject.key`. The member, project and state inserts are logged in
   * `sync_log` (decision 0004 rule 9).
   */
  async init(opts: InitOptions): Promise<{ projectId: string }> {
    markRoute(this.env, "rpc init", isolateStart.next());
    const storage = this.ctx.storage;
    return storage.transactionSync(() => {
      const db = new CountingSql(storage.sql);
      const existing = db.first<{ value: string }>("SELECT value FROM meta WHERE key = 'workspace_id'");
      if (existing) {
        if (existing.value !== opts.workspaceId) throw new Error(`object already holds workspace ${existing.value}`);
        const project = db.first<{ id: string }>("SELECT id FROM projects WHERE key = ?", opts.firstProject.key);
        if (!project) throw new Error(`workspace ${opts.workspaceId} has no project ${opts.firstProject.key}`);
        return { projectId: project.id };
      }
      if (!isValidProjectKey(opts.firstProject.key)) throw new Error(`invalid project key ${opts.firstProject.key}`);

      db.all(
        "INSERT INTO meta (key, value) VALUES ('workspace_id', ?), ('role', 'workspace')",
        opts.workspaceId,
      );
      db.all("INSERT OR IGNORE INTO meta (key, value) VALUES ('pruned_floor', '0')");

      const now = Date.now();
      const txId = `init:${opts.workspaceId}`;
      const actor: Actor = { userId: opts.owner.userId, via: null };
      const { userId, name, image } = opts.owner;
      const member: Member = { userId, role: "owner", name, image, joinedAt: now };
      const id = crypto.randomUUID();
      const project: Project = {
        id,
        key: opts.firstProject.key,
        name: opts.firstProject.name,
        visibility: "workspace",
        createdAt: now,
        archivedAt: null,
        color: defaultProjectColor(id, []),
      };
      insertEntity(db, "member", member);
      logInsert(db, txId, actor, "member", member, now);
      createProject(db, txId, actor, project, now);
      return { projectId: project.id };
    });
  }

  /** The user's role in this workspace, or null when they are not a member (the invite route's permission check). */
  async memberRole(userId: string): Promise<Role | null> {
    markRoute(this.env, "rpc memberRole", isolateStart.next());
    return this.roleOf(userId);
  }

  /**
   * One page of the user's notifications (`GET /api/w/:id/notifications`): newest first, without the
   * projects they can no longer see, with their unread count. `forbidden` for a non-member, `bad_cursor`
   * for a cursor this object did not make.
   */
  async listNotifications(userId: string, cursor: string | null): Promise<NotificationPage | { error: "forbidden" | "bad_cursor" }> {
    markRoute(this.env, "rpc listNotifications", isolateStart.next());
    const role = this.roleOf(userId);
    if (role === null) return { error: "forbidden" };
    const page = listNotifications(this.ctx.storage.sql, userId, role, cursor, Date.now());
    return page === "bad_cursor" ? { error: "bad_cursor" } : page;
  }

  /**
   * One page of a search on this host (Task 3.6, through `searchAcrossProjects`): the projects asked for
   * (`null`: all) intersected with the ones the actor can see, names resolved with this object's tables,
   * exactly `SEARCH_PAGE_SIZE` at most. `forbidden` for a non-member; `bad_cursor` for a cursor that does not fit
   * the query; `index_building` for free text while the FTS5 backfill runs. Reads only.
   */
  async search(actor: Actor, ast: QueryNode, opts: HostSearchOptions): Promise<HostSearchPage | SearchRefusal> {
    markRoute(this.env, "rpc search", isolateStart.next());
    const role = this.roleOf(actor.userId);
    if (role === null) return { error: "forbidden" };
    return searchHost(this.ctx.storage.sql, actor, role, ast, opts);
  }

  /** The search's counts per value of `field` on this host (Task 3.6, through `facetsAcrossProjects`). Reads only. */
  async facets(actor: Actor, ast: QueryNode, opts: HostFacetOptions): Promise<{ counts: FacetCount[] } | FacetRefusal> {
    markRoute(this.env, "rpc facets", isolateStart.next());
    const role = this.roleOf(actor.userId);
    if (role === null) return { error: "forbidden" };
    return facetsHost(this.ctx.storage.sql, actor, role, ast, opts);
  }

  // ---- MCP reads (Task 3.10). Each re-checks membership now: a grant outlives a removed member, whose agent then
  // reads `not_found`, as for an issue in a project it cannot see (forbidden would reveal that the project exists).

  /** One issue by key with its labels and a page of comments and of activity (`reads.ts`). Reads only. */
  async issueByKey(userId: string, key: string, opts: IssueByKeyOptions = {}): Promise<IssueDetail | ReadRefusal> {
    markRoute(this.env, "rpc issueByKey", isolateStart.next());
    const role = this.roleOf(userId);
    if (role === null) return NOT_A_MEMBER;
    return issueByKey(this.ctx.storage.sql, userId, role, String(key), opts);
  }

  /** The names a write tool resolves before it builds a transaction (`reads.ts`). Reads only. */
  async lookup(userId: string, q: Lookup): Promise<Resolved | ReadRefusal> {
    markRoute(this.env, "rpc lookup", isolateStart.next());
    const role = this.roleOf(userId);
    if (role === null) return NOT_A_MEMBER;
    return lookup(this.ctx.storage.sql, userId, role, q);
  }

  /** One page of the projects `userId` sees, by key, after `cursor`. */
  async listProjects(userId: string, cursor: string | null): Promise<ListPage<ProjectView> | ReadRefusal> {
    markRoute(this.env, "rpc listProjects", isolateStart.next());
    const role = this.roleOf(userId);
    if (role === null) return NOT_A_MEMBER;
    return listProjectsFor(this.ctx.storage.sql, userId, role, listCursor(cursor));
  }

  /** One page of the workspace's labels, by name, after `cursor`. */
  async listLabels(userId: string, cursor: string | null): Promise<ListPage<LabelRef> | ReadRefusal> {
    markRoute(this.env, "rpc listLabels", isolateStart.next());
    if (this.roleOf(userId) === null) return NOT_A_MEMBER;
    return listLabelsFor(this.ctx.storage.sql, listCursor(cursor));
  }

  /** One page of the workspace's members, by user id, after `cursor`. */
  async listMembers(userId: string, cursor: string | null): Promise<ListPage<MemberView> | ReadRefusal> {
    markRoute(this.env, "rpc listMembers", isolateStart.next());
    if (this.roleOf(userId) === null) return NOT_A_MEMBER;
    return listMembersFor(this.ctx.storage.sql, listCursor(cursor));
  }

  /** One page of the workflow states of `projectKey` (null: every project `userId` sees), after `cursor`. */
  async listWorkflowStates(userId: string, projectKey: string | null, cursor: string | null): Promise<ListPage<StateView> | ReadRefusal> {
    markRoute(this.env, "rpc listWorkflowStates", isolateStart.next());
    const role = this.roleOf(userId);
    if (role === null) return NOT_A_MEMBER;
    return listStatesFor(this.ctx.storage.sql, userId, role, projectKey === null ? null : String(projectKey), listCursor(cursor));
  }

  /**
   * An invite accept (`POST /api/invites/:token/accept`): adds the user as a member with the invite's
   * role, logs the insert (so other clients see them) and refreshes their visibility. Not a client op:
   * the user is not a member yet, and apply rejects non-members. Idempotent: an existing member is left
   * as they are (`added: false`; an invite never changes a role). `refused` when the invite's creator is
   * no longer an owner or admin, or now holds less than the role the link grants (`creatorStillInvites`):
   * a link outlives neither its creator's membership nor their right to invite.
   *
   * Also `refused`, with `removedAt`, for a user removed less than `REMOVED_MEMBER_HOLD_MS` ago (the
   * `removed_members` tombstone), unless `confirmedAfter` is at or after that removal: the accept route's word that
   * it wrote the D1 membership, through a link still valid then, after it learned of the removal from this answer.
   * Without it, an accept that read the D1 directory before a removal would put the removed member back in the
   * object only, where their agent grant would keep working (final review A-I1).
   */
  async addMember(m: NewMember): Promise<AddMemberResult> {
    markRoute(this.env, "rpc addMember", isolateStart.next());
    this.requireInitialized();
    const storage = this.ctx.storage;
    const now = Date.now();
    const txId = `invite:${crypto.randomUUID()}`;
    const change = storage.transactionSync(() => {
      const db = new CountingSql(storage.sql);
      if (db.first("SELECT 1 AS x FROM members WHERE user_id = ?", m.userId)) return null;
      // Removed moments ago: the accept may have read the D1 directory before the removal (final review A-I1).
      const removed = db.first<{ removed_at: number }>("SELECT removed_at FROM removed_members WHERE user_id = ?", m.userId);
      if (removed !== undefined && removed.removed_at > now - REMOVED_MEMBER_HOLD_MS && !(m.confirmedAfter !== undefined && m.confirmedAfter >= removed.removed_at)) {
        return { removedAt: removed.removed_at };
      }
      const creator = db.first<{ role: Role }>("SELECT role FROM members WHERE user_id = ?", m.invitedBy);
      if (!creatorStillInvites(creator?.role ?? null, m.role)) return "refused" as const;
      const member: Member = { userId: m.userId, role: m.role, name: m.name, image: m.image, joinedAt: now };
      upsertMember(storage.sql, member);
      if (removed !== undefined) db.all("DELETE FROM removed_members WHERE user_id = ?", m.userId);
      return logInsert(db, txId, { userId: m.userId, via: null }, "member", member, now);
    });
    if (change === null) return { added: false, refused: false };
    if (change === "refused") return { added: false, refused: true };
    if ("removedAt" in change) return { added: false, refused: true, removedAt: change.removedAt };
    this.hub.publish(txId, [change], [{ table: "members", userId: m.userId }]);
    return { added: true, refused: false };
  }

  /**
   * Takes back a join `addMember` just made (final review follow-up): the invite accept calls it when its D1 write found
   * the link closed after the object had added the user, so no member is left in the object only. The same removal
   * `member.remove` makes (`removeMemberRows`: the row, the tombstone, their project memberships, logged, sockets
   * refreshed), attributed to the user as their join was. False when they are not a member (or are an owner, which no
   * invite makes).
   */
  async cancelJoin(userId: string): Promise<boolean> {
    markRoute(this.env, "rpc cancelJoin", isolateStart.next());
    this.requireInitialized();
    const storage = this.ctx.storage;
    const now = Date.now();
    const txId = `invite-undo:${crypto.randomUUID()}`;
    const removed = storage.transactionSync(() => {
      const db = new CountingSql(storage.sql);
      const member = db.first<{ role: Role }>("SELECT role FROM members WHERE user_id = ?", userId);
      if (member === undefined || member.role === "owner") return null;
      return removeMemberRows(db, txId, { userId, via: null }, userId, now);
    });
    if (removed === null) return false;
    this.hub.publish(txId, removed.changes, removed.mirrored);
    return true;
  }

  /**
   * Task 4.1 (`GET /api/w/:id/issues/:key/history`): one issue with its label IDs, live attachments, and paged
   * comments and activity (50 each, newest first). Reads only.
   */
  async issueHistory(userId: string, key: string, opts: IssueHistoryOptions = {}): Promise<IssueHistoryPage | ReadRefusal> {
    markRoute(this.env, "rpc issueHistory", isolateStart.next());
    const role = this.roleOf(userId);
    if (role === null) return NOT_A_MEMBER;
    return issueHistory(this.ctx.storage.sql, userId, role, key, opts);
  }

  /**
   * Where `userId` may upload a file for `issueId` (Task 2.3): its project when they can see it and may edit
   * it. `not_found` for an issue that does not exist or that they cannot see; `forbidden` for a
   * non-member or a role that may not edit (a viewer). Reads by key only.
   */
  async uploadTarget(userId: string, issueId: string): Promise<UploadTarget> {
    markRoute(this.env, "rpc uploadTarget", isolateStart.next());
    const role = this.roleOf(userId);
    if (role === null) return { ok: false, code: "forbidden" };
    const issue = this.ctx.storage.sql.exec<{ project_id: string }>("SELECT project_id FROM issues WHERE id = ?", issueId).toArray()[0];
    if (issue === undefined || !this.canSee(userId, role, issue.project_id)) return { ok: false, code: "not_found" };
    if (!can(role, "issue.write")) return { ok: false, code: "forbidden" };
    return { ok: true, projectId: issue.project_id };
  }

  /**
   * The attachment `userId` asks to download (Task 2.3), or null when it does not exist, was removed, or
   * is in a project they cannot see (all answered 404). Reads by key only.
   */
  async downloadTarget(userId: string, attachmentId: string): Promise<DownloadTarget | null> {
    markRoute(this.env, "rpc downloadTarget", isolateStart.next());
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

  /** The dry run before a member removal (`DELETE /api/w/:id/members/:userId`): `member.remove`'s checks, no write. */
  async checkRemoval(actorUserId: string, targetUserId: string): Promise<{ ok: true } | { ok: false; code: RejectCode; message: string }> {
    markRoute(this.env, "rpc checkRemoval", isolateStart.next());
    return checkRemoval(this.ctx.storage.sql, actorUserId, targetUserId);
  }

  /** Sign-out: closes every socket opened under that session with 4401 (the session ended). */
  async closeSessionSockets(sessionId: string): Promise<void> {
    markRoute(this.env, "rpc closeSessionSockets", isolateStart.next());
    this.hub.closeSession(sessionId);
  }

  /** Dev seed (behind the dev-endpoint guard): upserts validated seed rows. No `sync_log`, no `onMirrorChanged`. */
  async devSeedRows<T extends SeedTable>(table: T, rows: SeedRow<T>[]): Promise<void> {
    markRoute(this.env, "rpc devSeedRows", isolateStart.next());
    this.requireInitialized();
    upsertSeedRows(this.ctx.storage, table, rows);
  }

  /**
   * Dev member (behind the dev-endpoint guard): upserts the member and their project memberships,
   * then refreshes their open sockets' visibility. Logs and broadcasts nothing. False when a project
   * does not exist (nothing is written).
   */
  async devAddMember(member: DevMember): Promise<boolean> {
    markRoute(this.env, "rpc devAddMember", isolateStart.next());
    this.requireInitialized();
    if (!upsertDevMember(this.ctx.storage, member)) return false;
    this.onMirrorChanged([
      { table: "members", userId: member.userId },
      ...member.projectIds.map((projectId): MirrorRow => ({ table: "project_members", userId: member.userId, projectId })),
    ]);
    return true;
  }

  /**
   * Dev prune (behind the dev-endpoint guard, local only): closes the open sockets and deletes all of the object's
   * storage, its alarm included. The caller then deletes the D1 directory row, so nothing reaches the object again.
   */
  async devWipe(): Promise<void> {
    markRoute(this.env, "rpc devWipe", isolateStart.next());
    for (const ws of this.ctx.getWebSockets()) ws.close(1001, "workspace deleted");
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  /**
   * Dev sync log (behind the dev-endpoint guard): the `sync_log` changes of one transaction or one
   * entity, oldest first, at most `DEV_SYNC_LOG_MAX` (`truncated` when there were more). A scan of the
   * log; for tests only.
   */
  async devSyncLog(filter: { txId: string } | { entityId: string }): Promise<{ changes: DevSyncLogChange[]; truncated: boolean }> {
    markRoute(this.env, "rpc devSyncLog", isolateStart.next());
    const [sql, value] = "txId" in filter ? [DEV_SYNC_LOG_BY_TX, filter.txId] : [DEV_SYNC_LOG_BY_ENTITY, filter.entityId];
    const rows = this.ctx.storage.sql
      .exec<{ sync_id: number; tx_id: string; entity: string; entity_id: string; action: string }>(sql, value, DEV_SYNC_LOG_MAX + 1)
      .toArray();
    const changes = rows
      .slice(0, DEV_SYNC_LOG_MAX)
      .map((r) => ({ syncId: r.sync_id, txId: r.tx_id, entity: r.entity, entityId: r.entity_id, action: r.action }));
    return { changes, truncated: rows.length > DEV_SYNC_LOG_MAX };
  }

  /**
   * Revokes the invite links of members who just lost the right to invite (a `member.setRole`
   * demotion, transaction `txId`), in D1 after the commit. A failure is logged: accept still refuses such
   * a link, because `addMember` checks its creator's current role.
   */
  private revokeInvitesOf(userIds: string[], txId: string): void {
    const workspaceId = this.ctx.storage.sql
      .exec<{ value: string }>("SELECT value FROM meta WHERE key = 'workspace_id'")
      .toArray()[0]?.value;
    if (workspaceId === undefined) return;
    const db = this.env.DB;
    const now = Date.now();
    this.ctx.waitUntil(
      db.batch(userIds.map((userId) => revokeInvitesBy(db, workspaceId, userId, now))).then(
        () => undefined,
        (e: unknown) => console.error(txLog("revoking a demoted member's invites failed", txId), e),
      ),
    );
  }

  /** Whether `userId` (with `role`) sees `projectId`: its row and the user's own membership, by key. */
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
    const row = this.ctx.storage.sql.exec<{ role: Role }>("SELECT role FROM members WHERE user_id = ?", userId).toArray()[0];
    return row?.role ?? null;
  }

  private requireInitialized(): void {
    const row = this.ctx.storage.sql.exec("SELECT 1 FROM meta WHERE key = 'workspace_id'").toArray();
    if (row.length === 0) throw new Error("workspace not initialized");
  }
}
