// The WebSocket hub of one sync object: upgrade, catch-up, fan-out, visibility, session expiry.
// Hibernation API only: every per-socket fact lives in the socket's attachment, so nothing is lost
// when the object hibernates. Every handler here is synchronous between reading state and sending,
// so apply-then-broadcast is serialized by the object's single thread (decision 0001).
import type { Role } from "@filigree/domain";
import {
  CATCHUP_BATCH,
  CATCHUP_MAX,
  CHANGES_MAX_BYTES,
  CLOSE_UPDATE_REQUIRED,
  KEEPALIVE_PING,
  KEEPALIVE_PONG,
  SNAPSHOT_COMMENTS_PER_ISSUE,
  describeZodError,
  isOutdatedHello,
  decodeClientMessage,
  projectObjectName,
  rejectableTxId,
  workspaceObjectName,
  type Actor,
  type Change,
  type ClientFrame,
  type ServerMessage,
  type Transaction,
} from "@filigree/sync";
import { attachmentKey } from "../config/attachments";
import type { Env } from "../env";
import { txLog } from "../log";
import { quotaStub } from "../quota/stub";
import { markRoute, type Start, type TraceEnv } from "../route-mark";
import {
  applyTransaction,
  audienceColumn,
  reaches,
  type ApplyOptions,
  type ApplyResult,
  type LoggedChange,
  type MirrorRow,
  type RemovedAttachment,
} from "./apply";
import { enqueueNotifyOutbox, type NotifyDeliveryItem } from "./mirror";
import { planNotifications, unreadCount, visibleFilter, writeNotifications } from "./notify";
import { ENTITY_COLUMNS, rowToEntity, type ColumnRow } from "./rows";
import { listProjects, visibleProjectIds, type ProjectVisibility } from "./visibility";

type NotificationsMessage = Extract<ServerMessage, { t: "notifications" }>;

/** What the hub reads from the object's env: route marks, and R2 and the quota object for attachments. */
export type HubEnv = TraceEnv & Partial<Pick<Env, "FILES" | "QUOTA">>;

/** Everything the hub knows about one socket. Survives hibernation. */
export type SocketAttachment = {
  userId: string;
  sessionExpiresAt: number;
  /**
   * The projects this socket sees, sorted; null for an owner or admin, who sees every project (read
   * from `projects` when needed). workerd refuses an attachment over 16,384 bytes, about 420 UUIDs.
   */
  visibleProjectIds: string[] | null;
  role: Role;
  /** True once `caught-up` was sent since the last `hello`; only caught-up sockets get fan-out. */
  caughtUp: boolean;
  /** True once a `hello` has arrived; `pull` is ignored before it. */
  helloed: boolean;
};

/** The header the Worker sets on the upgrade it forwards. Trusted only here: the object is not publicly addressable. */
export const ACTOR_HEADER = "x-filigree-actor";
/** `sessionId`: the D1 session's id, so a sign-out can close that session's sockets (`closeSession`). */
export type ActorHeader = { userId: string; sessionExpiresAt: number; sessionId?: string };

/** The socket tag of a session's sockets. */
const sessionTag = (sessionId: string): string => `session:${sessionId}`;

/** The close codes (the full list is next to `CLOSE_UPDATE_REQUIRED`, 4426, in @filigree/sync's constants.ts). */
export const CLOSE_INVALID_FRAME = 1007;
export const CLOSE_SESSION_EXPIRED = 4401;
export const CLOSE_NOT_A_MEMBER = 4403;

/**
 * One change serialised once, with its UTF-8 size, ready to be put in any number of messages. `audience`: the
 * `sync_log.audience` value (Task 3.7), never part of the JSON.
 */
type Encoded = { projectId: string | null; audience: string | null; json: string; bytes: number };

type SyncLogRow = {
  sync_id: number;
  tx_id: string;
  actor: string;
  entity: string;
  entity_id: string;
  project_id: string | null;
  action: string;
  data: string;
  audience: string | null;
};

const encoder = new TextEncoder();
const byteLength = (s: string): number => encoder.encode(s).byteLength;

/** The largest possible `changes` envelope (everything but the changes and their separating commas). */
const ENVELOPE_MAX_BYTES = byteLength(`{"t":"changes","changes":[],"more":false,"upTo":${Number.MAX_SAFE_INTEGER}}`);

export type SocketTxResult = ApplyResult & { pendingHosts?: string[] };

export class Hub {
  /**
   * `traceEnv`: the object's env, read for `TRACE_ROUTES` (route-mark.ts), and for `FILES` and `QUOTA`
   * (attachments). `onInvitersDemoted`: called after a commit that took members' right to invite away
   * (`ApplyResult.invitersDemoted`), with the transaction's id for its log lines.
   */
  constructor(
    private readonly ctx: DurableObjectState,
    private readonly traceEnv: HubEnv,
    private readonly onInvitersDemoted: (userIds: string[], txId: string) => void = () => {},
    private readonly onNotifyOutbox?: () => void,
    private readonly onMirrorOutbox?: (rows: MirrorRow[]) => void,
    private readonly onSocketTx?: (actor: Actor, tx: Transaction) => Promise<SocketTxResult>,
  ) {
    // Keep-alives are answered without waking the object (1.11 sends them).
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair(KEEPALIVE_PING, KEEPALIVE_PONG));
  }

  private get sql(): SqlStorage {
    return this.ctx.storage.sql;
  }

  /** The upgrade forwarded by `GET /api/w/:workspaceId/sync`. */
  async accept(request: Request): Promise<Response> {
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
      return Response.json({ error: "expected_websocket" }, { status: 426 });
    }
    const actor = parseActorHeader(request.headers.get(ACTOR_HEADER));
    if (!actor) return Response.json({ error: "bad_actor" }, { status: 400 });
    // The D1 membership row can outlive the object's member row.
    const role = this.roleOf(actor.userId);
    if (!role) return Response.json({ error: "forbidden" }, { status: 403 });

    // Everything that can throw runs before the accept: an accepted socket always has its attachment.
    const attachment: SocketAttachment = {
      userId: actor.userId,
      sessionExpiresAt: actor.sessionExpiresAt,
      visibleProjectIds: this.visibleTo(actor.userId, role),
      role,
      caughtUp: false,
      helloed: false,
    };
    const { 0: client, 1: server } = new WebSocketPair();
    server.serializeAttachment(attachment);
    const tags = actor.sessionId === undefined ? [actor.userId] : [actor.userId, sessionTag(actor.sessionId)];
    this.ctx.acceptWebSocket(server, tags);
    await this.scheduleExpiry(actor.sessionExpiresAt);
    return new Response(null, { status: 101, webSocket: client });
  }

  /** `start`: the object isolate's cold/warm flag for this invocation, for its route mark (route-mark.ts). */
  message(ws: WebSocket, raw: string | ArrayBuffer, start: Start): void | Promise<void> {
    // A socket the server already closed (4401, 4403, 4426, 1007) gets nothing more done for it.
    if (ws.readyState !== WebSocket.OPEN) return;
    // Decoded once: a frame that fails is asked about (outdated hello? a tx to answer?) from its parsed value.
    const frame: ClientFrame = typeof raw === "string" ? decodeClientMessage(raw) : { ok: false, error: new Error("binary frame"), json: undefined };
    if (!frame.ok) {
      // A client on another protocol version is told to reload, not that its frame is broken.
      if (isOutdatedHello(frame)) {
        markRoute(this.traceEnv, "ws hello", start);
        close(ws, CLOSE_UPDATE_REQUIRED, "update required");
        return;
      }
      markRoute(this.traceEnv, "ws invalid", start);
      // A transaction this version cannot accept (version skew: an op kind or field it does not know)
      // is answered, so the client rolls it back and keeps syncing. Only a frame with no id to answer closes.
      const txId = rejectableTxId(frame);
      if (txId !== null) {
        send(ws, { t: "reject", txId, code: "invalid", message: describeZodError(frame.error) });
        return;
      }
      close(ws, CLOSE_INVALID_FRAME, "invalid frame");
      return;
    }
    const msg = frame.msg;
    // This invocation's route mark (route-mark.ts).
    markRoute(this.traceEnv, `ws ${msg.t}`, start, msg.t === "tx" ? msg.tx.id : undefined);
    const att = attachmentOf(ws);
    if (Date.now() >= att.sessionExpiresAt) {
      close(ws, CLOSE_SESSION_EXPIRED, "session expired");
      return;
    }
    switch (msg.t) {
      case "hello":
        return this.hello(ws, att, msg.object, msg.lastSyncId);
      case "pull":
        return this.pull(ws, att, msg.after);
      case "tx":
        return this.txFromSocket(ws, att, msg.tx);
    }
  }

  /** Completes the close handshake for a socket the client closed. */
  closed(ws: WebSocket): void {
    close(ws, 1000, "closed");
  }

  /**
   * Closes every socket whose session has expired. Returns the earliest remaining expiry, or null: the
   * object's alarm multiplexer (`WorkspaceObject.alarm`) sets the one alarm for the earliest of its jobs.
   */
  async alarm(): Promise<number | null> {
    const now = Date.now();
    let next: number | null = null;
    for (const ws of this.ctx.getWebSockets()) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      const { sessionExpiresAt } = attachmentOf(ws);
      if (sessionExpiresAt <= now) close(ws, CLOSE_SESSION_EXPIRED, "session expired");
      else if (next === null || sessionExpiresAt < next) next = sessionExpiresAt;
    }
    return next;
  }

  /** Closes every socket opened under this session (sign-out) with 4401. */
  closeSession(sessionId: string): void {
    for (const ws of this.ctx.getWebSockets(sessionTag(sessionId))) close(ws, CLOSE_SESSION_EXPIRED, "signed out");
  }

  /**
   * The one write path, for socket `tx` frames and the `submit` RPC alike: apply, then (on ok)
   * refresh visibility for any mirrored rows written and broadcast the changes. No `await` between
   * apply and broadcast, so a later transaction never broadcasts before an earlier one. Every line it
   * logs, then or after the commit, names the transaction (`txLog`).
   */
  commit(actor: Actor, tx: Transaction, extraOptions: Pick<ApplyOptions, "hostedProjectIds"> = {}): ApplyResult {
    // Deferred to after the commit, so a rejected (rolled back) transaction never changes visibility.
    const mirrored: MirrorRow[] = [];
    const now = Date.now();
    let result: ApplyResult;
    try {
      result = applyTransaction(
        this.ctx.storage,
        actor,
        tx,
        now,
        (rows) => {
          mirrored.push(...rows);
          this.onMirrorOutbox?.(rows);
        },
        {
          attachments: this.traceEnv.FILES !== undefined,
          ...(extraOptions.hostedProjectIds !== undefined ? { hostedProjectIds: extraOptions.hostedProjectIds } : {}),
        },
      );
    } catch (e) {
      // Not a reject (a bug, a constraint failure): the transaction rolled back. Answer it anyway, as a
      // permanent reject, or the client would wait out its answer deadline and resend it forever.
      console.error(txLog("applying a transaction failed", tx.id), e);
      return { ok: false, code: "internal", message: "internal error" };
    }
    if (result.ok) {
      this.publish(tx.id, result.changes, mirrored);
      // Committed: nothing after this point may throw past the ack (the client would wait out its deadline and
      // resend), so each step logs its own failure, as publish and notify do (final review 2026-12-14).
      try {
        if (result.invitersDemoted.length > 0) this.onInvitersDemoted(result.invitersDemoted, tx.id);
      } catch (e) {
        console.error(txLog("revoking a demoted inviter's links failed", tx.id), e);
      }
      this.notify(tx.id, actor, result, now);
      try {
        if (result.removedAttachments.length > 0) this.deleteRemovedFiles(tx.id, result.removedAttachments);
      } catch (e) {
        console.error(txLog("deleting removed attachments failed", tx.id), e);
      }
    }
    return result;
  }

  /**
   * After a commit that removed attachments (Task 2.3; apply cannot await R2): deletes their R2 objects,
   * then subtracts their bytes in the quota object, best effort, on the socket and `submit` paths alike.
   * The bytes are subtracted only once the delete succeeded, so a failure over-counts (fails closed);
   * the objects a failed delete leaves are Task 4.2's cleanup, and its daily reconcile corrects the bytes.
   * The transaction is committed whatever happens here: errors are logged, never thrown.
   */
  private deleteRemovedFiles(txId: string, removed: readonly RemovedAttachment[]): void {
    const files = this.traceEnv.FILES;
    const quota = this.traceEnv.QUOTA;
    const workspaceId = this.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'workspace_id'").toArray()[0]?.value;
    if (files === undefined || quota === undefined || workspaceId === undefined) return;
    const keys = removed.map((a) => attachmentKey(workspaceId, a.id));
    const bytes = removed.reduce((sum, a) => sum + a.size, 0);
    this.ctx.waitUntil(
      (async () => {
        try {
          await files.delete(keys);
        } catch (e) {
          console.error(txLog("deleting removed attachments failed", txId), keys, e);
          return;
        }
        try {
          await quotaStub({ QUOTA: quota }).removed(bytes);
        } catch (e) {
          console.error(txLog("subtracting removed attachments' bytes failed", txId), bytes, e);
        }
      })(),
    );
  }

  /**
   * After a commit and its broadcast (Task 2.4, no Queue): writes the notifications the transaction
   * caused, in their own `transactionSync`, and pushes each recipient's new rows to their sockets; after
   * a `notification.markRead`, pushes the keys it set to the caller's sockets, so their other tabs update.
   * The transaction is committed whatever happens here: an error is logged, never thrown, so the
   * caller's `ack` still goes out. A replay has no events and writes nothing.
   */
  private notify(txId: string, actor: Actor, result: Extract<ApplyResult, { ok: true }>, now: number): void {
    // One read of `projects` for every recipient's count, and only if someone is online.
    let projects: ProjectVisibility[] | undefined;
    const projectsOnce = () => (projects ??= listProjects(this.sql));
    if (result.notify.length > 0) {
      try {
        if (this.onNotifyOutbox !== undefined) {
          // ProjectObject: write to `notify_outbox` and let the host push to WorkspaceObject (decision 0004).
          const items = planNotifications(this.sql, actor, result.notify, now);
          if (items.length > 0) {
            this.ctx.storage.transactionSync(() => {
              enqueueNotifyOutbox(this.sql, items);
            });
            this.onNotifyOutbox();
          }
        } else {
          const { byUser } = writeNotifications(this.ctx.storage, actor, result.notify, now);
          for (const [userId, items] of byUser) this.pushNotifications(userId, { items }, projectsOnce);
        }
      } catch (e) {
        console.error(txLog("writing notifications after a commit failed", txId), e);
      }
    }
    if (result.read.length > 0) {
      try {
        this.pushNotifications(actor.userId, { read: result.read }, projectsOnce);
      } catch (e) {
        console.error(txLog("pushing read notifications failed", txId), e);
      }
    }
  }

  /** Pushes notifications delivered from a ProjectObject's `notify_outbox` to connected recipients (Task 4.3). */
  pushDeliveredNotifications(items: readonly NotifyDeliveryItem[]): void {
    if (items.length === 0) return;
    let projects: ProjectVisibility[] | undefined;
    const projectsOnce = () => (projects ??= listProjects(this.sql));
    const byUser = new Map<string, Extract<ServerMessage, { t: "notifications" }>["items"]>();
    for (const i of items) {
      const n = { id: i.id, createdAt: i.createdAt, projectId: i.projectId, issueId: i.issueId, kind: i.kind, actor: i.actor, readAt: null };
      const list = byUser.get(i.userId);
      if (list === undefined) byUser.set(i.userId, [n]);
      else list.push(n);
    }
    for (const [userId, list] of byUser) {
      if (list) this.pushNotifications(userId, { items: list }, projectsOnce);
    }
  }

  /**
   * Sends `notifications` with the user's unread count and `extra` to each of their open sockets.
   * `projects`: the event's one `listProjects` read, made on first use.
   */
  private pushNotifications(
    userId: string,
    extra: Pick<NotificationsMessage, "items" | "read">,
    projects: () => readonly ProjectVisibility[],
  ): void {
    const now = Date.now();
    const sockets = this.ctx
      .getWebSockets(userId)
      .filter((ws) => ws.readyState === WebSocket.OPEN && now < attachmentOf(ws).sessionExpiresAt);
    if (sockets.length === 0) return;
    const role = this.roleOf(userId);
    if (role === null) return;
    const visible = visibleFilter(this.sql, userId, role, role === "owner" || role === "admin" ? undefined : projects());
    const message: NotificationsMessage = { t: "notifications", unread: unreadCount(this.sql, userId, visible, now), ...extra };
    const frame = JSON.stringify(message);
    for (const ws of sockets) sendRaw(ws, frame);
  }

  /**
   * After the commit of transaction `txId`: refreshes visibility for the mirrored rows it wrote, then
   * broadcasts its changes. The transaction is committed whatever happens here, so an error is logged,
   * never thrown: the caller's `ack` and the broadcast still go out (final review A-M1).
   */
  publish(txId: string, changes: LoggedChange[], mirrored: MirrorRow[]): void {
    if (mirrored.length > 0) {
      try {
        this.onMirrorChanged(mirrored);
      } catch (e) {
        console.error(txLog("refreshing visibility after a commit failed", txId), e);
      }
    }
    try {
      this.broadcast(changes);
    } catch (e) {
      console.error(txLog("broadcasting a commit failed", txId), e);
    }
  }

  /** Mirrored workspace rows changed (1.6's hook): recompute visibility for whoever they affect. */
  onMirrorChanged(rows: MirrorRow[]): void {
    const users = new Set<string>();
    let everyone = false;
    for (const row of rows) {
      if ((row.table === "members" || row.table === "project_members") && row.userId !== undefined) users.add(row.userId);
      else if (row.table === "projects") everyone = true;
      // labels: no visibility depends on them (after a split, Task 4.3 pushes them to every host).
    }
    if (everyone) for (const ws of this.ctx.getWebSockets()) users.add(attachmentOf(ws).userId);
    if (users.size === 0) return;
    // One read of `projects` for the whole event, not one per user.
    const projects = listProjects(this.sql);
    for (const userId of users) this.refreshVisibility(userId, projects, everyone);
  }

  /**
   * Recomputes `visibleProjectIds` and `role` for every socket of `userId`. A removed member's
   * sockets are closed with 4403. `caughtUp`, `helloed` and `sessionExpiresAt` carry over unchanged:
   * resetting `caughtUp` would silently stop fan-out to a socket that already got `caught-up`.
   * Each socket whose visible set changed is sent `visibility` with the new set. An owner's or admin's
   * set is not stored, so for them `projectsChanged` (a `projects` row was written) counts as a change.
   */
  refreshVisibility(
    userId: string,
    projects: readonly ProjectVisibility[] = listProjects(this.sql),
    projectsChanged = false,
  ): void {
    const sockets = this.ctx.getWebSockets(userId);
    if (sockets.length === 0) return;
    const role = this.roleOf(userId);
    if (!role) {
      for (const ws of sockets) close(ws, CLOSE_NOT_A_MEMBER, "not a member");
      return;
    }
    const ids = this.visibleTo(userId, role, projects);
    // The unread count hides projects the user cannot see, so a changed set changes it (an owner's or
    // admin's set is every project, whatever was written).
    let recount = false;
    for (const ws of sockets) {
      const att = attachmentOf(ws);
      const changed =
        ids === null
          ? att.visibleProjectIds !== null || projectsChanged
          : att.visibleProjectIds === null || !sameIds(att.visibleProjectIds, ids);
      if (!changed && att.role === role) continue;
      ws.serializeAttachment({ ...att, visibleProjectIds: ids, role } satisfies SocketAttachment);
      if (changed) send(ws, { t: "visibility", projectIds: ids ?? projects.map((p) => p.id) });
      if (changed && !(ids === null && att.visibleProjectIds === null)) recount = true;
    }
    if (recount) this.pushNotifications(userId, {}, () => projects);
  }

  /** The visible set a socket stores: null (every project) for an owner or admin. */
  private visibleTo(userId: string, role: Role, projects?: readonly ProjectVisibility[]): string[] | null {
    if (role === "owner" || role === "admin") return null;
    return visibleProjectIds(this.sql, userId, role, projects);
  }

  /** A socket's visible set as a list, read from `projects` for an owner or admin. */
  private visibleIds(att: SocketAttachment): string[] {
    return att.visibleProjectIds ?? listProjects(this.sql).map((p) => p.id);
  }

  private hello(ws: WebSocket, att: SocketAttachment, object: string, lastSyncId: number): void {
    const pos = this.position();
    if (
      object !== pos.object ||
      lastSyncId < pos.floor ||
      lastSyncId > pos.current || // a client "ahead" would miss changes silently
      pos.current - lastSyncId > CATCHUP_MAX
    ) {
      this.resnapshot(ws, att);
      return;
    }
    // `helloed` only on an accepted hello: a client told to resnapshot cannot keep pulling.
    att = save(ws, { ...att, caughtUp: false, helloed: true });
    send(ws, { t: "visibility", projectIds: this.visibleIds(att) });
    this.sendBatch(ws, att, lastSyncId, pos.current);
  }

  private pull(ws: WebSocket, att: SocketAttachment, after: number): void {
    if (!att.helloed) return;
    const pos = this.position();
    if (after < pos.floor || after > pos.current) {
      this.resnapshot(ws, att);
      return;
    }
    this.sendBatch(ws, att, after, pos.current);
  }

  /** Tells the client to reload; the socket gets no fan-out and no pull is served until its next accepted hello. */
  private resnapshot(ws: WebSocket, att: SocketAttachment): void {
    save(ws, { ...att, caughtUp: false, helloed: false });
    send(ws, { t: "resnapshot" });
  }

  private txFromSocket(ws: WebSocket, att: SocketAttachment, tx: Transaction): void | Promise<void> {
    const actor: Actor = { userId: att.userId, via: null };
    if (this.onSocketTx !== undefined) {
      return this.onSocketTx(actor, tx).then((result) => {
        if (result.ok) {
          send(ws, {
            t: "ack",
            txId: tx.id,
            syncId: result.syncId,
            created: result.created,
            ...(result.pendingHosts && result.pendingHosts.length > 0 ? { pendingHosts: result.pendingHosts } : {}),
          });
        } else {
          send(ws, { t: "reject", txId: tx.id, code: result.code, message: result.message });
        }
      });
    }
    const result = this.commit(actor, tx);
    if (result.ok) {
      send(ws, { t: "ack", txId: tx.id, syncId: result.syncId, created: result.created });
    } else {
      send(ws, { t: "reject", txId: tx.id, code: result.code, message: result.message });
    }
  }

  /** Sends the catch-up batch after `after`; on reaching `current`, sends `caught-up` and starts fan-out. */
  private sendBatch(ws: WebSocket, att: SocketAttachment, after: number, current: number): void {
    const visible = att.visibleProjectIds === null ? null : new Set(att.visibleProjectIds);
    const { items, upTo } = this.readBatch(after, current, visible, att.userId);
    const more = upTo < current;
    sendFrames(ws, changeFrames(items, { more, upTo }));
    if (!more) send(ws, { t: "caught-up", syncId: upTo });
    // A pull from an already caught-up socket that is answered with `more` stops its fan-out again,
    // so fan-out never interleaves with catch-up.
    save(ws, { ...att, caughtUp: !more });
  }

  /**
   * One catch-up batch, bounded by `sync_id` range rather than by visible rows (decision 0002):
   * `(after, min(after + CATCHUP_BATCH, current)]`, filtered to `visible`; it may hold few or no
   * changes. The cursor is consumed row by row and the read stops once the rows' `data` reach
   * `CHANGES_MAX_BYTES`. Every row read counts toward that cap, visible or not, because the cap
   * bounds the CPU spent reading as well as the message. The row that reaches the cap is included
   * and the batch stops after it (so a single larger change is read and sent alone); `upTo` is then
   * that row's `sync_id`. Split-decomposable (rule 2): rows are filtered one by one, by project and by audience
   * (a private saved search's changes reach `userId` only when they own it, Task 3.7).
   */
  private readBatch(
    after: number,
    current: number,
    visible: ReadonlySet<string> | null,
    userId: string,
  ): { items: Encoded[]; upTo: number } {
    const end = Math.min(after + CATCHUP_BATCH, current);
    const cursor = this.sql.exec<SyncLogRow>(
      `SELECT sync_id, tx_id, actor, entity, entity_id, project_id, action, data, audience
       FROM sync_log WHERE sync_id > ? AND sync_id <= ? ORDER BY sync_id`,
      after,
      end,
    );
    const items: Encoded[] = [];
    let read = 0;
    for (const row of cursor) {
      const dataBytes = byteLength(row.data);
      read += dataBytes;
      if ((row.project_id === null || visible === null || visible.has(row.project_id)) && reaches(row.audience, userId)) {
        const unarchived =
          row.entity === "issue" && row.action === "update" && row.data.includes('"archivedAt":null')
            ? expandUnarchive(this.sql, {
                syncId: row.sync_id,
                txId: row.tx_id,
                actor: JSON.parse(row.actor) as Actor,
                entityId: row.entity_id,
                projectId: row.project_id,
              })
            : null;
        if (unarchived !== null) items.push(...unarchived);
        else items.push(encodeLogRow(row, dataBytes));
      }
      if (read >= CHANGES_MAX_BYTES) return { items, upTo: row.sync_id };
    }
    return { items, upTo: end };
  }

  /** Broadcasts changes committed outside `hub.commit` (e.g. Task 4.2 trash purge deletes). */
  broadcastChanges(changes: LoggedChange[]): void {
    this.broadcast(changes);
  }

  /**
   * Sends `changes` to every caught-up socket that can see them: `projectId: null` is everyone, less the users a
   * change's audience leaves out (a private saved search's changes reach its owner only, Task 3.7).
   */
  private broadcast(changes: LoggedChange[]): void {
    if (changes.length === 0) return;
    const items: Encoded[] = [];
    for (const c of changes) {
      if (c.entity === "issue" && c.action === "update" && c.data.archivedAt === null) {
        const unarchived = expandUnarchive(this.sql, {
          syncId: c.syncId,
          txId: c.txId,
          actor: c.actor,
          entityId: c.entityId,
          projectId: c.projectId,
        });
        if (unarchived !== null) {
          items.push(...unarchived);
          continue;
        }
      }
      items.push(encodeChange(c));
    }
    const restricted = items.some((c) => c.audience !== null);
    // Rule 5 (one scope per transaction): a socket usually sees all of a broadcast or none of it,
    // so the frames for the whole broadcast are built once and shared.
    let allFrames: string[] | null = null;
    const now = Date.now();
    for (const ws of this.ctx.getWebSockets()) {
      if (ws.readyState !== WebSocket.OPEN) continue;
      const att = attachmentOf(ws);
      if (!att.caughtUp) continue;
      if (now >= att.sessionExpiresAt) {
        close(ws, CLOSE_SESSION_EXPIRED, "session expired");
        continue;
      }
      // null: an owner or admin, who sees every project.
      const visible = att.visibleProjectIds === null ? null : new Set(att.visibleProjectIds);
      const mine =
        visible === null && !restricted
          ? items
          : items.filter((c) => (c.projectId === null || visible === null || visible.has(c.projectId)) && reaches(c.audience, att.userId));
      if (mine.length === items.length) sendFrames(ws, (allFrames ??= changeFrames(items, { more: false })));
      else if (mine.length > 0) sendFrames(ws, changeFrames(mine, { more: false }));
    }
  }

  /** The log's end, its pruned floor and this object's name, in one statement over object-local tables. */
  private position(): { current: number; floor: number; object: string } {
    const row = this.sql
      .exec<{ current: number; floor: string | null; workspace_id: string | null; role: string | null; project_id: string | null }>(
        `SELECT (SELECT COALESCE(MAX(sync_id), 0) FROM sync_log) AS current,
                (SELECT value FROM meta WHERE key = 'pruned_floor') AS floor,
                (SELECT value FROM meta WHERE key = 'workspace_id') AS workspace_id,
                (SELECT value FROM meta WHERE key = 'role') AS role,
                (SELECT value FROM meta WHERE key = 'project_id') AS project_id`,
      )
      .one();
    return {
      current: row.current,
      floor: Number(row.floor ?? "0"),
      object:
        row.workspace_id === null
          ? ""
          : row.role === "project" && row.project_id !== null
            ? projectObjectName(row.workspace_id, row.project_id)
            : workspaceObjectName(row.workspace_id),
    };
  }

  private roleOf(userId: string): Role | null {
    const row = this.sql.exec<{ role: Role }>("SELECT role FROM members WHERE user_id = ?", userId).toArray()[0];
    return row?.role ?? null;
  }

  /** Arms the alarm for `at` unless one is already set earlier. */
  private async scheduleExpiry(at: number): Promise<void> {
    await armAtOrBefore(this.ctx.storage, at);
  }
}

/**
 * Sets the object's one alarm for `at` unless one is already set earlier: it never moves an alarm later, so
 * it is safe beside the alarm multiplexer (`WorkspaceObject.alarm`), whatever job armed the current one.
 */
export async function armAtOrBefore(storage: DurableObjectStorage, at: number): Promise<void> {
  const armed = await storage.getAlarm();
  if (armed === null || at < armed) await storage.setAlarm(at);
}

/** The actor header the Worker set, or null when it is missing or malformed. */
export function parseActorHeader(value: string | null): ActorHeader | null {
  if (value === null) return null;
  try {
    const v = JSON.parse(value) as Partial<ActorHeader>;
    if (typeof v.userId !== "string" || v.userId === "") return null;
    if (typeof v.sessionExpiresAt !== "number" || !Number.isFinite(v.sessionExpiresAt)) return null;
    if (v.sessionId === undefined) return { userId: v.userId, sessionExpiresAt: v.sessionExpiresAt };
    if (typeof v.sessionId !== "string" || v.sessionId === "") return null;
    return { userId: v.userId, sessionExpiresAt: v.sessionExpiresAt, sessionId: v.sessionId };
  } catch {
    return null;
  }
}

function attachmentOf(ws: WebSocket): SocketAttachment {
  return ws.deserializeAttachment() as SocketAttachment;
}

function save(ws: WebSocket, att: SocketAttachment): SocketAttachment {
  ws.serializeAttachment(att);
  return att;
}

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

function send(ws: WebSocket, msg: ServerMessage): void {
  sendRaw(ws, JSON.stringify(msg));
}

function sendRaw(ws: WebSocket, frame: string): void {
  try {
    ws.send(frame);
  } catch {
    // The socket closed under us; its client reconnects and catches up.
  }
}

function close(ws: WebSocket, code: number, reason: string): void {
  try {
    ws.close(code, reason);
  } catch {
    // Already closed.
  }
}

/** A `sync_log` row as `Change` JSON, built around the stored `actor` and `data` JSON without parsing them. */
function encodeLogRow(row: SyncLogRow, dataBytes: number): Encoded {
  const head =
    `{"syncId":${row.sync_id},"txId":${JSON.stringify(row.tx_id)},"actor":${row.actor},` +
    `"entity":${JSON.stringify(row.entity)},"entityId":${JSON.stringify(row.entity_id)},` +
    `"projectId":${JSON.stringify(row.project_id)},"action":${JSON.stringify(row.action)},"data":`;
  return { projectId: row.project_id, audience: row.audience, json: `${head}${row.data}}`, bytes: byteLength(head) + dataBytes + 1 };
}

function encodeChange(c: LoggedChange): Encoded {
  const { audience, ...change } = c;
  const json = JSON.stringify(change satisfies Change);
  return { projectId: c.projectId, audience: audienceColumn(audience), json, bytes: byteLength(json) };
}

const ISSUE_COLS = Object.values(ENTITY_COLUMNS.issue).join(", ");
const LABEL_COLS = Object.values(ENTITY_COLUMNS.issue_label).join(", ");
const ATTACHMENT_COLS = Object.values(ENTITY_COLUMNS.attachment).join(", ");
const COMMENT_COLS = Object.values(ENTITY_COLUMNS.comment).join(", ");

/**
 * Task 4.1: when an issue is unarchived (`archivedAt: null`), clients that evicted it on archive (or omitted it from
 * their snapshot) hold no row to apply an `update` to. Promote it on the wire to an `insert` of the current issue row
 * plus its labels, live attachments, and latest 20 comments, without writing synthetic changes to `sync_log` (rule 9).
 */
function expandUnarchive(
  sql: SqlStorage,
  meta: { syncId: number; txId: string; actor: Actor; entityId: string; projectId: string | null },
): Encoded[] | null {
  if (meta.projectId === null) return null;
  const issueRow = sql
    .exec<ColumnRow>(`SELECT ${ISSUE_COLS} FROM issues WHERE id = ? AND project_id = ?`, meta.entityId, meta.projectId)
    .toArray()[0];
  if (issueRow === undefined || issueRow.archived_at !== null || issueRow.deleted_at !== null) return null;
  const encode = (entity: Change["entity"], entityId: string, data: object): Encoded => {
    const json = JSON.stringify({
      syncId: meta.syncId,
      txId: meta.txId,
      actor: meta.actor,
      entity,
      entityId,
      projectId: meta.projectId,
      action: "insert",
      data: data as Change["data"],
    } satisfies Change);
    return { projectId: meta.projectId, audience: null, json, bytes: byteLength(json) };
  };
  const out: Encoded[] = [encode("issue", meta.entityId, rowToEntity("issue", issueRow))];
  for (const r of sql.exec<ColumnRow>(`SELECT ${LABEL_COLS} FROM issue_labels WHERE issue_id = ?`, meta.entityId).toArray()) {
    const link = rowToEntity("issue_label", r);
    out.push(encode("issue_label", `${link.issueId}\u0000${link.labelId}`, link));
  }
  for (const r of sql.exec<ColumnRow>(`SELECT ${ATTACHMENT_COLS} FROM attachments WHERE issue_id = ? AND removed_at IS NULL`, meta.entityId).toArray()) {
    const att = rowToEntity("attachment", r);
    out.push(encode("attachment", att.id, att));
  }
  for (const r of sql
    .exec<ColumnRow>(
      `SELECT ${COMMENT_COLS} FROM comments WHERE issue_id = ? ORDER BY created_at DESC, id DESC LIMIT ?`,
      meta.entityId,
      SNAPSHOT_COMMENTS_PER_ISSUE,
    )
    .toArray()) {
    const comment = rowToEntity("comment", r);
    out.push(encode("comment", comment.id, comment));
  }
  return out;
}

function sendFrames(ws: WebSocket, frames: readonly string[]): void {
  for (const frame of frames) sendRaw(ws, frame);
}

/**
 * `items` as one or more `changes` frames of at most `CATCHUP_BATCH` changes and at most
 * `CHANGES_MAX_BYTES` of JSON each (a single change over the cap goes alone). Earlier parts carry
 * `more: true` and no `upTo`; the last carries `last`. No items: one frame with `changes: []`.
 */
function changeFrames(items: Encoded[], last: { more: boolean; upTo?: number }): string[] {
  const parts: Encoded[][] = [[]];
  let size = ENVELOPE_MAX_BYTES;
  for (const item of items) {
    const part = parts[parts.length - 1]!;
    const add = item.bytes + (part.length > 0 ? 1 : 0);
    if (part.length > 0 && (part.length >= CATCHUP_BATCH || size + add > CHANGES_MAX_BYTES)) {
      parts.push([item]);
      size = ENVELOPE_MAX_BYTES + item.bytes;
    } else {
      part.push(item);
      size += add;
    }
  }
  return parts.map((part, i) => {
    const tail =
      i < parts.length - 1
        ? `"more":true`
        : last.upTo === undefined
          ? `"more":${last.more}`
          : `"more":${last.more},"upTo":${last.upTo}`;
    return `{"t":"changes","changes":[${part.map((p) => p.json).join(",")}],${tail}}`;
  });
}
