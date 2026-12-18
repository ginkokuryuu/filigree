// The browser side of sync for one sync object (decision 0001): the first-load snapshot, the
// WebSocket (hello, catch-up, fan-out, keep-alive), the outbox (send, resend, ack, reject) and the
// per-project backfill that `visibility` starts (new-member gap, option B). Reference design:
// Replicache's push/pull client, ideas only. One client per sync object; Phase 1 has one, for the
// workspace object, and each tab runs its own (no leader tab in Phase 1).
import {
  CLOSE_UPDATE_REQUIRED,
  EXPECTED_USER_HEADER,
  EXPECTED_USER_PARAM,
  KEEPALIVE_MS,
  KEEPALIVE_PING,
  KEEPALIVE_PONG,
  LIVENESS_TIMEOUT_MS,
  OP_SCOPE,
  PROTOCOL_HEADER,
  PROTOCOL_VERSION,
  TX_MAX_BYTES,
  indexedBytesRefusal,
  notificationPage,
  parseServerMessage,
  projectObjectName,
  clientTransaction,
  snapshotPage,
  utf8Length,
  workspaceObjectName,
  type AckMessage,
  type Change,
  type ChangesMessage,
  type ClientMessage,
  type ObjectName,
  type Op,
  type RejectCode,
  type ServerMessage,
  type SnapshotPage,
  type SyncId,
  type Transaction,
  type TxId,
} from "@filigree/sync";
import { makeObservable, observableRef, runInAction } from "mobx";
import { projectOfRow, type WorkspaceStore } from "../store/workspace-store";

/** What the client needs of a WebSocket. A browser `WebSocket` is one. */
export interface WebSocketLike {
  onopen: ((ev: Event) => void) | null;
  onmessage: ((ev: MessageEvent) => void) | null;
  onclose: ((ev: CloseEvent) => void) | null;
  onerror: ((ev: Event) => void) | null;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  /** Bytes `send` has queued and not yet put on the network (see `armDeadline`). */
  readonly bufferedAmount?: number;
}

/**
 * `connecting`: the socket is opening. `syncing`: loading the snapshot, or catching up after `hello`.
 * `live`: caught up; local transactions are sent as they are made. `offline`: waiting to reconnect, or stopped.
 */
export type SyncStatus = "connecting" | "syncing" | "live" | "offline";

/** First-load progress: snapshot pages applied, and whether the snapshot is complete. */
export interface LoadProgress {
  pages: number;
  done: boolean;
}

export interface SyncClientOptions {
  workspaceId: string;
  object: ObjectName;
  /** Must already be loaded (`await store.load()`). */
  store: WorkspaceStore;
  /**
   * The user the store belongs to. Sent with every snapshot request and on the socket upgrade, so a
   * session of another user is answered 401 (treated as 4401) instead of syncing into this store.
   */
  userId?: string;
  socketFactory?: (url: string) => WebSocketLike;
  fetch?: typeof fetch;
  /** A permanent reject: the transaction was rolled back (show a toast). */
  onReject?: (code: RejectCode, message: string) => void;
  /** The session ended (close code 4401, or HTTP 401): go to sign-in. */
  onSignedOut?: () => void;
  /** The user is no longer a workspace member (close code 4403, or HTTP 403): leave the workspace. */
  onRemoved?: () => void;
  /**
   * Asked once when a socket closes before it ever opened: a browser reports a refused upgrade (HTTP 401
   * or 403) only as close code 1006, so without this a session that ended while the tab was away would
   * reconnect forever. `signed-out` and `removed` end the session as 4401 and 4403 do; anything else, or
   * a rejection, keeps the normal backoff. The app backs it with `GET /api/me`.
   */
  checkAccess?: () => Promise<AccessCheck>;
  /**
   * The server runs a newer protocol than this bundle (close code `CLOSE_UPDATE_REQUIRED`, HTTP 426, or a
   * message or snapshot page this bundle cannot parse). Sync has stopped; ask the user to reload. The
   * outbox is kept, so unsent edits are resent after the reload.
   */
  onUpdateRequired?: () => void;
  /**
   * Called by the workspace SyncClient when `mutate` produces a transaction hosted by a dedicated
   * `ProjectObject` (Task 4.3), so the workspace runtime can send it live on that host's SyncClient.
   */
  onRouteTx?: (tx: Transaction, frame: string) => void;
}

/** What `checkAccess` found. `member` and `unknown` (a network error, an unexpected answer) both keep reconnecting. */
export type AccessCheck = "signed-out" | "removed" | "member" | "unknown";

/** Reconnect and retry backoff: 250 ms, doubling to at most 10 s, with jitter. */
export const BACKOFF_MIN_MS = 250;
export const BACKOFF_MAX_MS = 10_000;

/** The object's close codes (1.7); `CLOSE_UPDATE_REQUIRED` comes from @filigree/sync. */
const CLOSE_SESSION_EXPIRED = 4401;
const CLOSE_NOT_A_MEMBER = 4403;

/** Rejects that resending cannot fix (`internal` included: a resend would fail the same way). `rate_limited` is the one temporary code. */
const PERMANENT_REJECTS: ReadonlySet<RejectCode> = new Set(["forbidden", "invalid", "not_found", "conflict", "internal"]);

/** The wait before retry `attempt` (from 0): between half and all of min(250 ms · 2^attempt, 10 s). */
function backoffDelay(attempt: number): number {
  const ceiling = Math.min(BACKOFF_MAX_MS, BACKOFF_MIN_MS * 2 ** attempt);
  return ceiling * (0.5 + Math.random() / 2);
}

/** Resolves after `ms`, or as soon as `signal` aborts. */
function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}

/** A UUIDv7 (RFC 9562): 48 bits of Unix milliseconds, the version and variant, then random bits. */
export function uuidv7(): string {
  const b = crypto.getRandomValues(new Uint8Array(16));
  let ms = Date.now();
  for (let i = 5; i >= 0; i--) {
    b[i] = ms % 256;
    ms = Math.floor(ms / 256);
  }
  b[6] = (b[6]! & 0x0f) | 0x70;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const hex = Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

class HttpError extends Error {
  constructor(readonly status: number) {
    super(`request failed with HTTP ${status}`);
  }
}

/** A snapshot page that is not JSON or not the `snapshotPage` shape: the server speaks a newer protocol. */
class UnreadablePageError extends Error {
  constructor(readonly cause: unknown) {
    super("unreadable snapshot page");
  }
}

/**
 * A snapshot failure that retrying cannot fix: the session ended (401, 403), the object is gone (404:
 * handled as removed), or the bundle is outdated (426, an unreadable page).
 */
function isFinalPageError(e: unknown): boolean {
  return e instanceof UnreadablePageError || (e instanceof HttpError && [401, 403, 404, 426].includes(e.status));
}

/**
 * HTTP 400 for a page after the first: the server refused its cursor (`bad_cursor`, as after a deploy
 * changed the cursor format). Retrying the same cursor cannot help; the snapshot or backfill starts
 * over from page 1. A 400 on page 1 has no cursor to blame and is retried like any other failure.
 */
function isRefusedCursor(e: unknown, cursor: string | null): boolean {
  return cursor !== null && e instanceof HttpError && e.status === 400;
}

const utf8 = new TextEncoder();
/** How long the access check after a refused upgrade (`GET /api/me`) may take before it counts as `unknown`. */
const ACCESS_CHECK_TIMEOUT_MS = 10_000;

/** A `?projects=` backfill in flight. */
interface Backfill {
  /** The projects still wanted. A project `visibility` removes leaves this set. */
  readonly projects: Set<string>;
  /** The projects whose `project` row a page returned. */
  readonly returned: Set<string>;
  /** Page 1's syncId: the log position the pages reflect. */
  syncId: SyncId | null;
  /** Changes for `projects` that arrived while the pages load, in order. */
  buffer: Change[];
  readonly abort: AbortController;
}

/** The first page of notifications: not asked for yet, in flight, failed, or loaded. */
export type NotificationsState = "idle" | "loading" | "failed" | "done";

export class SyncClient {
  // `connecting` from the start (final review 2026-12-14): until the first connection the client has found out
  // nothing. The runtime sets `offline` before it starts when the network cannot be reached (`setWaitingStatus`);
  // `stop()` sets `offline`.
  private currentStatus: SyncStatus = "connecting";
  /** Whether this client has been `live` once, so a later `connecting` is a reconnection. */
  private wasLive = false;
  private progress: LoadProgress = { pages: 0, done: false };
  private notificationState: NotificationsState = "idle";
  private loadingOlderNotifications = false;
  /** `notifications` pushes received; a first page that a push overtook keeps the push's unread count. */
  private notificationPushes = 0;

  private readonly workspaceId: string;
  private readonly object: ObjectName;
  private readonly store: WorkspaceStore;
  private readonly userId: string | undefined;
  private readonly socketFactory: (url: string) => WebSocketLike;
  private readonly fetchFn: typeof fetch;
  private readonly onReject: ((code: RejectCode, message: string) => void) | undefined;
  private readonly onSignedOut: (() => void) | undefined;
  private readonly onRemoved: (() => void) | undefined;
  private readonly checkAccess: (() => Promise<AccessCheck>) | undefined;
  private readonly onUpdateRequired: (() => void) | undefined;
  private readonly onRouteTx: ((tx: Transaction, frame: string) => void) | undefined;

  private running = false;
  /** The current socket. Events from any other socket are ignored. */
  private ws: WebSocketLike | null = null;
  /** Aborts the current connection's snapshot requests; replaced on every teardown. */
  private connection = new AbortController();
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private keepaliveTimer: ReturnType<typeof setInterval> | null = null;
  /**
   * Armed when a socket is created and when a frame that expects an answer is sent; any received
   * frame clears it (see `armLiveness`).
   */
  private livenessTimer: ReturnType<typeof setTimeout> | null = null;
  /** Per sent transaction, its answer deadline; only its own `ack` or `reject` clears it (see `armTxDeadline`). */
  private readonly txDeadlines = new Map<TxId, ReturnType<typeof setTimeout>>();
  /** Per transaction sent with `mutate(ops, { onReject })`, its callback until its ack or reject. */
  private readonly txRejectHandlers = new Map<TxId, (tx: Transaction) => void>();
  private readonly backfills = new Set<Backfill>();
  /**
   * Per project, the syncId its finished backfill's pages reflect. A change for it at or below that
   * point (a catch-up still behind the backfill) would put older values over the fresher rows.
   */
  private readonly backfilledAt = new Map<string, SyncId>();
  /** Set while `caught-up` reconciles the outbox before going live. */
  private reconciling = false;
  /** The latest `visibility` on the current socket. */
  private visible: ReadonlySet<string> = new Set();
  /** Rate-limited transactions: the next backoff attempt and the pending resend. */
  private readonly retries = new Map<TxId, { attempt: number; timer: ReturnType<typeof setTimeout> | null }>();

  constructor(opts: SyncClientOptions) {
    this.workspaceId = opts.workspaceId;
    this.object = opts.object;
    this.store = opts.store;
    this.userId = opts.userId;
    this.socketFactory = opts.socketFactory ?? ((url) => new WebSocket(url));
    this.fetchFn = opts.fetch ?? ((input, init) => fetch(input, init));
    this.onReject = opts.onReject;
    this.onSignedOut = opts.onSignedOut;
    this.onRemoved = opts.onRemoved;
    this.checkAccess = opts.checkAccess;
    this.onUpdateRequired = opts.onUpdateRequired;
    this.onRouteTx = opts.onRouteTx;
    makeObservable<SyncClient, "currentStatus" | "progress" | "notificationState">(this, {
      currentStatus: observableRef,
      progress: observableRef,
      notificationState: observableRef,
    });
  }

  /** Observable. */
  get status(): SyncStatus {
    return this.currentStatus;
  }

  /**
   * Before `start`, the status says what the runtime knows while it waits for `/api/me`: `offline` when the
   * network cannot be reached (`unreachable`), else `connecting`. Ignored once started: the connection decides.
   */
  setWaitingStatus(unreachable: boolean): void {
    if (this.running) return;
    this.setStatus(unreachable ? "offline" : "connecting");
  }

  /** Whether the client has been live once (it changes only with `status`, which is observable). */
  get hasBeenLive(): boolean {
    return this.wasLive;
  }

  /** Observable: first-load progress, for the sync status (a `large` snapshot is about 160 pages). */
  get loadProgress(): LoadProgress {
    return this.progress;
  }

  /**
   * Loads the snapshot when the store has no cursor for this object, then opens the socket. Resolves
   * once the socket is created, or once the session ended (401/403) or a later step scheduled a
   * reconnect. It does not resolve while a first-load page is being retried, which can last as long as
   * the snapshot route fails: callers must not await it before rendering (watch `status` and
   * `loadProgress` instead).
   */
  async start(): Promise<void> {
    if (this.running) return;
    this.running = true;
    globalThis.addEventListener?.("offline", this.onBrowserOffline);
    globalThis.addEventListener?.("online", this.onBrowserOnline);
    await this.connect();
  }

  stop(): void {
    this.running = false;
    globalThis.removeEventListener?.("offline", this.onBrowserOffline);
    globalThis.removeEventListener?.("online", this.onBrowserOnline);
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.teardown();
    this.setStatus("offline");
  }

  /**
   * Applies `ops` locally as one transaction and returns its ID. Throws, applying nothing, when the
   * ops mix projects or scopes, update an issue the store does not have, are invalid (an op the socket
   * never takes, such as `member.remove`, included), make a frame over `TX_MAX_BYTES`, or index more title and description text than the server takes (`TX_MAX_INDEXED_BYTES`). Sent at once only when live; otherwise it waits in the outbox for
   * the resend after `caught-up` (the server sends no fan-out during catch-up, so an earlier send
   * would be acked before its change arrives and the edit would flicker back).
   * `onReject` is called with the rolled-back transaction when the server refuses it for good (a
   * permanent reject), so the caller can give back what the user typed. It is not kept across a reload.
   */
  mutate(ops: Op[], options: { onReject?: (tx: Transaction) => void; projectId?: string | undefined } = {}): TxId {
    const tx: Transaction = { id: uuidv7(), projectId: this.scopeOf(ops, options.projectId), ops };
    const valid = clientTransaction.safeParse(tx);
    if (!valid.success) throw new Error(`invalid transaction: ${valid.error.message}`);
    const frame = JSON.stringify({ t: "tx", tx } satisfies ClientMessage);
    const bytes = utf8.encode(frame).byteLength;
    if (bytes > TX_MAX_BYTES) throw new Error(`transaction frame is ${bytes} bytes, over the ${TX_MAX_BYTES}-byte cap`);
    // The server's FTS5 text caps (`TX_MAX_INDEXED_BYTES`), checked here against the store's copy of each issue, so the
    // text the user typed stays where it is instead of being undone by a reject.
    const tooMuchText = indexedBytesRefusal(ops, (issueId) => {
      const issue = this.store.issues.get(issueId);
      return issue === undefined ? null : { title: utf8Length(issue.title), description: utf8Length(issue.description) };
    });
    if (tooMuchText !== null) throw new Error(tooMuchText);
    this.store.applyLocal(tx);
    if (options.onReject !== undefined) this.txRejectHandlers.set(tx.id, options.onReject);
    if (this.hosts(tx)) {
      if (this.currentStatus === "live") this.sendTx(tx, frame);
    } else {
      this.onRouteTx?.(tx, frame);
    }
    return tx.id;
  }

  /** Sends an already-local transaction live if this client hosts it and is live (Task 4.3 routing). */
  sendIfLive(tx: Transaction, frame: string): void {
    if (this.currentStatus === "live" && this.hosts(tx)) this.sendTx(tx, frame);
  }

  // --- notifications (Task 2.4) ---

  /** Observable: the first page of notifications: not asked for yet, in flight, failed, or loaded. */
  get notificationsState(): NotificationsState {
    return this.notificationState;
  }

  /**
   * GETs the first page of the user's notifications, or with `older` the page after the store's cursor.
   * The app asks for the first page each time sync goes live and for older ones when the Inbox scrolls to
   * its end; never on a navigation (Task 2.8 counts those requests). New rows need no request: the
   * socket's `notifications` push carries them. One request of each kind at a time. A failed first page
   * shows as `failed` until it is asked for again; 401 ends the session and 426 asks for a reload, as a
   * snapshot page does.
   */
  async loadNotifications(older = false): Promise<void> {
    const cursor = older ? this.store.olderNotificationsCursor : null;
    if ((older && cursor === null) || (older ? this.loadingOlderNotifications : this.notificationState === "loading")) return;
    if (older) this.loadingOlderNotifications = true;
    else this.setNotificationsState("loading");
    // A push that arrives while the page is in flight carries the newer unread count.
    const pushes = this.notificationPushes;
    try {
      const query = cursor === null ? "" : `?cursor=${encodeURIComponent(cursor)}`;
      const headers: Record<string, string> = { [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) };
      if (this.userId !== undefined) headers[EXPECTED_USER_HEADER] = this.userId;
      const res = await this.fetchFn(`/api/w/${encodeURIComponent(this.workspaceId)}/notifications${query}`, { headers });
      if (!res.ok) throw new HttpError(res.status);
      const page = notificationPage.safeParse(await res.json());
      if (!page.success) throw new UnreadablePageError(page.error);
      if (!this.running) return;
      this.store.loadNotificationPage(page.data, { older, keepUnread: this.notificationPushes !== pushes });
      if (!older) this.setNotificationsState("done");
    } catch (e) {
      if (!older) this.setNotificationsState("failed");
      if (!this.running) return;
      if (e instanceof HttpError && e.status === 401) this.endSession(CLOSE_SESSION_EXPIRED);
      else if (e instanceof HttpError && e.status === 426) this.updateRequired();
      else if (e instanceof UnreadablePageError) {
        console.error("filigree: unreadable notifications page", e.cause);
        this.updateRequired();
      }
    } finally {
      if (older) this.loadingOlderNotifications = false;
    }
  }

  private setNotificationsState(state: NotificationsState): void {
    if (this.notificationState !== state) runInAction(() => (this.notificationState = state));
  }

  // --- connection ---

  private async connect(): Promise<void> {
    const signal = this.connection.signal;
    try {
      if (this.store.lastSyncIds[this.object] === undefined) {
        this.setStatus("syncing");
        await this.loadSnapshot(signal);
        if (signal.aborted) return;
      } else if (!this.progress.done) {
        this.setProgress({ pages: this.progress.pages, done: true });
      }
      this.openSocket();
    } catch (e) {
      if (signal.aborted) return;
      if (!this.endOnFinalPageError(e)) this.scheduleReconnect();
    }
  }

  /** Ends sync after a snapshot failure that retrying cannot fix (`isFinalPageError`); false for any other error. */
  private endOnFinalPageError(e: unknown): boolean {
    if (e instanceof HttpError && e.status === 401) this.endSession(CLOSE_SESSION_EXPIRED);
    // 404: the object is gone. Handled as removed: the workspace is left, a project object's rows dropped.
    else if (e instanceof HttpError && (e.status === 403 || e.status === 404)) this.endSession(CLOSE_NOT_A_MEMBER);
    else if (e instanceof UnreadablePageError) {
      console.error("filigree: unreadable snapshot page", e.cause);
      this.updateRequired();
    } else if (isFinalPageError(e)) this.updateRequired(); // 426
    else return false;
    return true;
  }

  /**
   * The full snapshot, page by page to the end. A refused cursor (`isRefusedCursor`) starts it over
   * from page 1, after the backoff.
   */
  private async loadSnapshot(signal: AbortSignal): Promise<void> {
    for (let restarts = 0; ; restarts++) {
      try {
        await this.loadSnapshotPages(signal);
        return;
      } catch (e) {
        if (!(e instanceof HttpError && e.status === 400) || signal.aborted) throw e;
        await wait(backoffDelay(restarts), signal);
        if (signal.aborted) return;
      }
    }
  }

  /** One pass over the snapshot from page 1. Pages may be short or empty (1.8). */
  private async loadSnapshotPages(signal: AbortSignal): Promise<void> {
    // An interrupted earlier snapshot restarts from page 1 without the rows it left, so a project
    // lost between the attempts keeps none.
    this.store.clearObject(this.object);
    this.setProgress({ pages: 0, done: false });
    let cursor: string | null = null;
    do {
      // A failed page is retried from its cursor; the restart from page 1 is only for a new start.
      const page: SnapshotPage | null = await this.fetchPageRetrying(cursor, null, signal, true);
      if (page === null) return;
      if (cursor === null) this.checkObject(page);
      this.store.loadSnapshotPage(page);
      cursor = page.nextCursor;
      this.setProgress({ pages: this.progress.pages + 1, done: cursor === null });
    } while (cursor !== null);
  }

  /**
   * One page, a failed request retried on the backoff from the same cursor (the cursor carries page
   * 1's syncId, so the pages stay consistent). HTTP 401, 403, 404 and 426, an unreadable page
   * (`isFinalPageError`) and a refused cursor (`isRefusedCursor`, for the caller to start over from
   * page 1) are thrown, not retried. Null once `signal` aborts. `offlineWhileWaiting`: show
   * `offline` during the wait (first load only; a backfill runs while live, and sends must continue).
   */
  private async fetchPageRetrying(
    cursor: string | null,
    projects: string[] | null,
    signal: AbortSignal,
    offlineWhileWaiting: boolean,
  ): Promise<SnapshotPage | null> {
    for (let failures = 0; ; failures++) {
      try {
        const page = await this.fetchPage(cursor, projects, signal);
        return signal.aborted ? null : page;
      } catch (e) {
        if (signal.aborted) return null;
        if (isFinalPageError(e) || isRefusedCursor(e, cursor)) throw e;
        if (offlineWhileWaiting) this.setStatus("offline");
        await wait(backoffDelay(failures), signal);
        if (signal.aborted) return null;
        if (offlineWhileWaiting) this.setStatus("syncing");
      }
    }
  }

  private checkObject(page: SnapshotPage): void {
    if (page.object !== this.object) throw new Error(`snapshot is for ${String(page.object)}, not ${this.object}`);
  }

  private async fetchPage(cursor: string | null, projects: string[] | null, signal: AbortSignal): Promise<SnapshotPage> {
    const params = new URLSearchParams();
    if (this.object !== workspaceObjectName(this.workspaceId)) params.set("object", this.object);
    if (cursor !== null) params.set("cursor", cursor);
    if (projects !== null) params.set("projects", projects.join(","));
    const query = params.toString();
    const path = `/api/w/${encodeURIComponent(this.workspaceId)}/snapshot${query === "" ? "" : `?${query}`}`;
    const headers: Record<string, string> = { [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) };
    if (this.userId !== undefined) headers[EXPECTED_USER_HEADER] = this.userId;
    const res = await this.fetchFn(path, { signal, headers });
    if (!res.ok) throw new HttpError(res.status);
    // A body that is not JSON is retried like a network failure: it is most likely not ours (a captive
    // portal's sign-in page answers 200). Only JSON of the wrong shape means this bundle is outdated.
    const body: unknown = await res.json();
    const page = snapshotPage.safeParse(body);
    if (!page.success) throw new UnreadablePageError(page.error);
    return page.data;
  }

  private openSocket(): void {
    this.setStatus("connecting");
    const { protocol, host } = globalThis.location;
    const params = new URLSearchParams();
    if (this.userId !== undefined) params.set(EXPECTED_USER_PARAM, this.userId);
    if (this.object !== workspaceObjectName(this.workspaceId)) params.set("object", this.object);
    const query = params.toString() === "" ? "" : `?${params.toString()}`;
    const ws = this.socketFactory(
      `${protocol === "https:" ? "wss:" : "ws:"}//${host}/api/w/${encodeURIComponent(this.workspaceId)}/sync${query}`,
    );
    this.ws = ws;
    let everOpened = false;
    ws.onopen = () => {
      everOpened = true;
      if (this.ws === ws) this.opened();
    };
    ws.onmessage = (ev) => {
      if (this.ws === ws) this.received(ev.data);
    };
    ws.onclose = (ev) => {
      if (this.ws === ws) this.closed(ev.code, everOpened);
    };
    // A socket on a dead link may never open (or close): the deadline runs from now to the hello's
    // first answer, as it does after any frame that expects one.
    this.armLiveness();
  }

  private opened(): void {
    const lastSyncId = this.store.lastSyncIds[this.object];
    if (lastSyncId === undefined) {
      this.restart(); // the cursor went while the socket opened: load the snapshot first
      return;
    }
    this.setStatus("syncing");
    this.send({ t: "hello", v: PROTOCOL_VERSION, object: this.object, lastSyncId });
    // Answered by the object's auto-response without waking it (1.7).
    this.keepaliveTimer = setInterval(() => {
      this.sendRaw(KEEPALIVE_PING);
      this.armLiveness();
    }, KEEPALIVE_MS);
  }

  private closed(code: number, everOpened: boolean): void {
    if (code === CLOSE_SESSION_EXPIRED || code === CLOSE_NOT_A_MEMBER) {
      this.endSession(code);
      return;
    }
    if (code === CLOSE_UPDATE_REQUIRED) {
      this.updateRequired();
      return;
    }
    // Never opened: the upgrade may have been refused (401/403 read as 1006). Ask before the next attempt.
    if (!everOpened && this.checkAccess !== undefined) {
      this.teardown();
      void this.recheckAccess(this.checkAccess);
      return;
    }
    // Network failures need no code: unacked transactions are resent after the next `caught-up`.
    this.restart();
  }

  /**
   * One access check for a socket closed before it opened, then the session ends or the backoff goes on.
   * Its result is dropped if anything started another connection meanwhile (the `online` event, `stop`).
   */
  private async recheckAccess(check: () => Promise<AccessCheck>): Promise<void> {
    const signal = this.connection.signal;
    this.setStatus("offline");
    let access: AccessCheck;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A hung request must not hold the client offline: give up and keep the backoff.
    const timeout = new Promise<AccessCheck>((resolve) => (timer = setTimeout(() => resolve("unknown"), ACCESS_CHECK_TIMEOUT_MS)));
    try {
      access = await Promise.race([check(), timeout]);
    } catch {
      access = "unknown";
    } finally {
      clearTimeout(timer);
    }
    if (signal.aborted || !this.running) return;
    if (access === "signed-out") this.endSession(CLOSE_SESSION_EXPIRED);
    else if (access === "removed") this.endSession(CLOSE_NOT_A_MEMBER);
    else this.scheduleReconnect();
  }

  /** 4401 (or HTTP 401): signed out. 4403 (or HTTP 403): removed from the object. No reconnect. */
  private endSession(code: typeof CLOSE_SESSION_EXPIRED | typeof CLOSE_NOT_A_MEMBER): void {
    this.stop();
    if (code === CLOSE_SESSION_EXPIRED) this.onSignedOut?.();
    else if (this.object === workspaceObjectName(this.workspaceId)) this.onRemoved?.();
    else this.store.clearObject(this.object); // a project object (Phase 4): only its data goes
  }

  /**
   * The server speaks a newer protocol than this bundle: no reconnect can help, so stop and ask for a
   * reload. The store and outbox stay as they are, so unsent edits are resent after the reload; the
   * cursor never passed anything this bundle could not read.
   */
  private updateRequired(): void {
    this.stop();
    this.onUpdateRequired?.();
  }

  /** Drops the current connection and reconnects after the backoff. */
  private restart(): void {
    this.teardown();
    this.scheduleReconnect();
  }

  private scheduleReconnect(): void {
    if (!this.running) return;
    this.setStatus("offline");
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    // Without a network a retry only fails; the `online` event connects.
    if (globalThis.navigator?.onLine === false) return;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, backoffDelay(this.reconnectAttempt++));
  }

  /** The browser lost its network: a socket on a dead link would stay open, and `live`, for minutes. */
  private readonly onBrowserOffline = (): void => {
    if (this.running) this.restart();
  };

  /** The network is back (or the browser guessed so): connect now unless a connection is already open or loading. */
  private readonly onBrowserOnline = (): void => {
    // `offline` while running means waiting to reconnect; any other status is a connection open or loading.
    if (!this.running || this.currentStatus !== "offline") return;
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.reconnectAttempt = 0;
    // A first-load retry wait also reads `offline` while its `connect()` still runs; end it first.
    this.teardown();
    void this.connect();
  };

  /**
   * After a new socket, or a frame that expects an answer (the keep-alive ping, a `tx`): if nothing at
   * all comes back within `LIVENESS_TIMEOUT_MS` the link is dead, so reconnect as after a close. One
   * deadline at a time; any received frame clears it.
   */
  private armLiveness(): void {
    if (this.livenessTimer !== null) return;
    this.armDeadline(
      LIVENESS_TIMEOUT_MS,
      (timer) => (this.livenessTimer = timer),
      () => this.restart(),
    );
  }

  /**
   * Runs `expire` after `ms`, unless the socket is still uploading and making progress: an answer can only
   * come once the whole frame is out, and a long description makes frames of several hundred KB, which
   * take more than the deadline on a slow uplink (offline-fix m3). So when the deadline comes and the
   * socket's `bufferedAmount` is below what it was when the deadline was armed (or last re-armed), the
   * deadline is re-armed for another `ms` instead: a buffer that drained, even to empty just before the
   * check, gets one more period for the answer. A buffer that stopped draining, or one that was already
   * empty at the last check with still no answer, is a dead link. `set` receives each timer handle, and null when the
   * deadline expires.
   */
  private armDeadline(ms: number, set: (timer: ReturnType<typeof setTimeout> | null) => void, expire: () => void): void {
    let mark = this.ws?.bufferedAmount ?? 0;
    const check = () => {
      const now = this.ws?.bufferedAmount ?? 0;
      if (now < mark) {
        mark = now;
        set(setTimeout(check, ms));
        return;
      }
      set(null);
      expire();
    };
    set(setTimeout(check, ms));
  }

  private clearLiveness(): void {
    if (this.livenessTimer !== null) clearTimeout(this.livenessTimer);
    this.livenessTimer = null;
  }

  /**
   * A sent transaction's own deadline. Other frames show only that the link is alive, not that this
   * transaction arrived, so only its `ack` or `reject` clears it. Unanswered after
   * `KEEPALIVE_MS + LIVENESS_TIMEOUT_MS` (a keep-alive round and its timeout), it is resent on a new
   * connection. A resend re-arms it. While the frame is still uploading and draining, it is pushed back
   * (`armDeadline`).
   */
  private armTxDeadline(txId: TxId): void {
    this.clearTxDeadline(txId);
    this.armDeadline(
      KEEPALIVE_MS + LIVENESS_TIMEOUT_MS,
      (timer) => (timer === null ? this.txDeadlines.delete(txId) : this.txDeadlines.set(txId, timer)),
      () => this.restart(),
    );
  }

  private clearTxDeadline(txId: TxId): void {
    const timer = this.txDeadlines.get(txId);
    if (timer !== undefined) clearTimeout(timer);
    this.txDeadlines.delete(txId);
  }

  /** Sends a transaction under both deadlines. `frame`: its serialised `tx` message, when already built. */
  private sendTx(tx: Transaction, frame: string = JSON.stringify({ t: "tx", tx } satisfies ClientMessage)): void {
    this.sendRaw(frame);
    this.armLiveness();
    this.armTxDeadline(tx.id);
  }

  /** Ends the current connection: its socket, keep-alive, snapshot requests, backfills and resend timers. */
  private teardown(): void {
    this.connection.abort();
    this.connection = new AbortController();
    const ws = this.ws;
    this.ws = null;
    if (ws !== null) {
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
      try {
        ws.close(1000);
      } catch {
        // Already closed.
      }
    }
    if (this.keepaliveTimer !== null) clearInterval(this.keepaliveTimer);
    this.keepaliveTimer = null;
    this.clearLiveness();
    for (const timer of this.txDeadlines.values()) clearTimeout(timer);
    this.txDeadlines.clear();
    // An aborted backfill leaves `loadedProjects` alone, so the next `visibility` restarts it.
    for (const b of this.backfills) b.abort.abort();
    this.backfills.clear();
    for (const r of this.retries.values()) if (r.timer !== null) clearTimeout(r.timer);
    this.retries.clear();
    this.visible = new Set();
    this.reconciling = false;
  }

  // --- messages ---

  private received(data: unknown): void {
    this.clearLiveness(); // any frame shows the link is alive
    // The auto-response is not a protocol message; `parseServerMessage` would throw on it.
    if (data === KEEPALIVE_PONG) return;
    let msg: ServerMessage;
    try {
      msg = parseServerMessage(String(data));
    } catch (e) {
      // A message this bundle cannot read comes from a newer server: reconnecting would only replay it.
      console.error("filigree: unreadable sync message", e);
      this.updateRequired();
      return;
    }
    try {
      this.handle(msg);
    } catch (e) {
      // A bug, not a network condition: start over rather than continue from a state the store refused.
      console.error("filigree: sync message failed", e);
      this.restart();
    }
  }

  private handle(msg: ServerMessage): void {
    switch (msg.t) {
      case "visibility":
        return this.onVisibility(msg.projectIds);
      case "changes":
        return this.onChanges(msg);
      case "caught-up":
        return this.onCaughtUp(msg.syncId);
      case "ack":
        return this.onAck(msg);
      case "reject":
        return this.onRejected(msg.txId, msg.code, msg.message);
      case "resnapshot":
        return this.onResnapshot();
      case "notifications":
        this.notificationPushes++;
        return this.store.mergeNotifications(msg);
    }
  }

  /**
   * Catch-up (before `caught-up`) and fan-out. Changes for a project being backfilled are buffered;
   * changes at or below a finished backfill's syncId are dropped. The cursor advances over all of
   * them: to `upTo` when the message has one (an empty batch included), else to the highest syncId.
   * A pull follows only `upTo` with `more`; a byte-split part (`more` without `upTo`) never pulls.
   */
  private onChanges(msg: ChangesMessage): void {
    const apply: Change[] = [];
    let top: SyncId | undefined = msg.upTo;
    for (const c of msg.changes) {
      if (top === undefined || c.syncId > top) top = c.syncId;
      if (c.projectId !== null) {
        const backfill = this.backfillOf(c.projectId);
        if (backfill !== undefined) {
          backfill.buffer.push(c);
          continue;
        }
        const at = this.backfilledAt.get(c.projectId);
        if (at !== undefined && c.syncId <= at) continue;
      }
      apply.push(c);
    }
    if (apply.length > 0) this.store.applyChanges(this.object, apply);
    if (top !== undefined) this.store.advanceCursor(this.object, top);
    if (msg.upTo !== undefined && msg.more) this.send({ t: "pull", after: msg.upTo });
    this.forgetPassedBackfills();
  }

  /**
   * Reconciles the outbox, then resends every unacked transaction this object hosts, in order (the
   * object replays a known applied ID with its original ack), then goes live. Until then `mutate`
   * only queues, so the resend keeps the outbox order.
   */
  private onCaughtUp(syncId: SyncId): void {
    this.store.advanceCursor(this.object, syncId);
    this.reconnectAttempt = 0;
    if (this.currentStatus === "live" || this.reconciling) return;
    this.reconciling = true;
    void this.goLive(this.ws);
  }

  private async goLive(ws: WebSocketLike | null): Promise<void> {
    try {
      // A transaction another tab settled (acked or rejected) is gone from the shared outbox: drop it
      // here instead of resending it. The object does not record rejects, so a resend could apply a
      // transaction its own tab rolled back. An acked one's change is usually covered by the cursor
      // already; when the other tab's ack came after this `caught-up`, the entity shows its
      // confirmed value until the live fan-out of that change arrives, then converges.
      // A transaction whose own outbox write failed is kept and resent (see `reconcileOutbox`).
      // Accepted race (Phase 1): a transaction settled between this read and the send is resent.
      await this.store.reconcileOutbox();
    } catch (e) {
      console.error("filigree: outbox read failed; resending every pending transaction", e);
    }
    if (this.ws !== ws || ws === null) return; // the socket went meanwhile; teardown reset `reconciling`
    this.reconciling = false;
    this.setStatus("live");
    for (const tx of this.store.pendingTransactions()) {
      if (this.hosts(tx)) this.sendTx(tx);
    }
  }

  private onAck(ack: AckMessage): void {
    this.clearTxDeadline(ack.txId);
    this.clearRetry(ack.txId);
    this.txRejectHandlers.delete(ack.txId);
    this.store.confirm(ack); // also drops it from the outbox
  }

  private onRejected(txId: TxId, code: RejectCode, message: string): void {
    this.clearTxDeadline(txId);
    // A resent transaction can be answered twice; only the first answer counts.
    const tx = this.store.pendingTransactions().find((t) => t.id === txId);
    if (tx === undefined) return;
    if (PERMANENT_REJECTS.has(code)) {
      this.clearRetry(txId);
      this.store.rollback(txId); // also drops it from the outbox
      const handler = this.txRejectHandlers.get(txId);
      this.txRejectHandlers.delete(txId);
      this.onReject?.(code, message);
      handler?.(tx);
      return;
    }
    // Temporary: keep it pending and resend it after the backoff. Never rolled back.
    const retry = this.retries.get(txId) ?? { attempt: 0, timer: null };
    if (retry.timer !== null) clearTimeout(retry.timer);
    retry.timer = setTimeout(() => {
      retry.timer = null;
      const tx = this.store.pendingTransactions().find((t) => t.id === txId);
      // Not live: the resend after the next `caught-up` sends it.
      if (tx !== undefined && this.currentStatus === "live") this.sendTx(tx);
    }, backoffDelay(retry.attempt++));
    this.retries.set(txId, retry);
  }

  private clearRetry(txId: TxId): void {
    const retry = this.retries.get(txId);
    if (retry !== undefined && retry.timer !== null) clearTimeout(retry.timer);
    this.retries.delete(txId);
  }

  /** Clears this object's rows (the outbox stays) and reloads the snapshot on a fresh socket. */
  private onResnapshot(): void {
    this.teardown();
    this.backfilledAt.clear();
    this.store.clearObject(this.object);
    this.setProgress({ pages: 0, done: false });
    this.scheduleReconnect(); // `offline` until the reconnect starts loading the snapshot
  }

  // --- visibility and backfill ---

  /**
   * The full set of projects this socket sees. Projects held (loaded, being backfilled, or with rows
   * or pending transactions in the store; an interrupted backfill can leave rows of a project it never
   * marked loaded) but not in it are dropped, cancelling their backfill. Projects in it that are
   * neither loaded nor being backfilled are backfilled.
   */
  private onVisibility(projectIds: string[]): void {
    this.visible = new Set(projectIds);
    const loaded = this.store.loadedProjects[this.object] ?? [];
    const backfilling = new Set<string>();
    for (const b of this.backfills) for (const id of b.projects) backfilling.add(id);

    for (const id of new Set([...loaded, ...backfilling, ...this.store.projectsHeld(this.object)])) {
      if (this.visible.has(id)) continue;
      this.cancelBackfillOf(id);
      this.backfilledAt.delete(id);
      this.store.dropProject(this.object, id);
    }
    const added = projectIds.filter((id) => !loaded.includes(id) && !backfilling.has(id));
    if (added.length > 0) void this.backfill(added);
  }

  private backfillOf(projectId: string): Backfill | undefined {
    for (const b of this.backfills) if (b.projects.has(projectId)) return b;
    return undefined;
  }

  private cancelBackfillOf(projectId: string): void {
    const b = this.backfillOf(projectId);
    if (b === undefined) return;
    b.projects.delete(projectId);
    b.buffer = b.buffer.filter((c) => c.projectId !== projectId);
    if (b.projects.size === 0) {
      b.abort.abort();
      this.backfills.delete(b);
    }
  }

  /**
   * Pages `snapshot?projects=` to the end; page 1 first clears those projects' rows, and a failed
   * page is retried on the backoff (a refused cursor starts over from page 1, after the backoff).
   * Then replays the buffered changes newer than page 1 and marks the projects loaded. Aborted by a
   * socket close, `resnapshot` or `stop()`, which discards the buffer and leaves `loadedProjects` alone.
   */
  private async backfill(projectIds: string[]): Promise<void> {
    const b: Backfill = {
      projects: new Set(projectIds),
      returned: new Set(),
      syncId: null,
      buffer: [],
      abort: new AbortController(),
    };
    this.backfills.add(b);
    const signal = b.abort.signal;
    try {
      let cursor: string | null = null;
      let restarts = 0;
      for (;;) {
        let page: SnapshotPage | null;
        try {
          page = await this.fetchPageRetrying(cursor, [...b.projects], signal, false);
        } catch (e) {
          if (!isRefusedCursor(e, cursor)) throw e;
          await wait(backoffDelay(restarts++), signal);
          if (signal.aborted) return;
          cursor = null;
          b.returned.clear();
          continue;
        }
        if (page === null) return;
        if (cursor === null) {
          this.checkObject(page);
          if (page.syncId === null) throw new Error("backfill page 1 has no syncId");
          b.syncId = page.syncId;
          // Page 1 replaces whatever an interrupted earlier attempt left of these projects, so a row
          // that left a project between the attempts does not stay. Pending transactions stay.
          this.store.clearProjects(this.object, [...b.projects]);
        }
        this.store.loadBackfillPage(this.object, this.wantedRows(page, b));
        cursor = page.nextCursor;
        if (cursor === null) break;
      }
      this.backfills.delete(b);
      this.finishBackfill(b);
    } catch (e) {
      if (signal.aborted) return;
      if (this.endOnFinalPageError(e)) return;
      console.error("filigree: backfill failed", e);
      this.restart();
    } finally {
      this.backfills.delete(b);
    }
  }

  /** The page without rows of projects cancelled since it was requested; records the project rows returned. */
  private wantedRows(page: SnapshotPage, b: Backfill): SnapshotPage {
    const entities = page.entities.map((group) => ({
      entity: group.entity,
      rows: group.rows.filter((row) => {
        const projectId = projectOfRow(group.entity, row);
        if (projectId === null) return true;
        if (!b.projects.has(projectId)) return false;
        if (group.entity === "project") b.returned.add(projectId);
        return true;
      }),
    }));
    return { ...page, entities };
  }

  private finishBackfill(b: Backfill): void {
    const at = b.syncId!;
    // Only projects whose row came back and that the latest `visibility` still shows.
    const done = new Set([...b.projects].filter((id) => b.returned.has(id) && this.visible.has(id)));
    const replay = b.buffer.filter((c) => c.syncId > at && done.has(c.projectId!));
    if (replay.length > 0) this.store.applyChanges(this.object, replay);
    if (done.size > 0) this.store.markProjectsLoaded(this.object, [...done]);
    for (const id of done) this.backfilledAt.set(id, at);
    this.forgetPassedBackfills();
  }

  /** Once the cursor reaches a backfill's syncId, no older change for its projects can arrive. */
  private forgetPassedBackfills(): void {
    const cursor = this.store.lastSyncIds[this.object] ?? 0;
    for (const [id, at] of this.backfilledAt) if (at <= cursor) this.backfilledAt.delete(id);
  }

  // --- outbox helpers ---

  /** The project scope of `ops`: every op must agree (one transaction has one scope, decision 0004 rule 5). */
  private scopeOf(ops: Op[], fallbackProjectId?: string): string | null {
    if (ops.length === 0) throw new Error("a transaction needs at least one op");
    const scopes = new Set(ops.map((op) => this.projectOf(op, fallbackProjectId)));
    if (scopes.size > 1) throw new Error("the ops of one transaction must share one project, or all be workspace scope");
    return [...scopes][0]!;
  }

  /**
   * An op's project: null for a workspace-scope op (`label.*`, `member.*`, `project.*`,
   * `notification.markRead`, `savedSearch.*`), else the project of the issue, comment or attachment it writes.
   */
  private projectOf(op: Op, fallbackProjectId?: string): string | null {
    if (OP_SCOPE[op.kind] === "workspace") return null;
    switch (op.kind) {
      case "issue.create":
        return op.projectId;
      case "issue.update":
      case "issue.addLabel":
      case "issue.removeLabel":
      case "issue.delete":
      case "issue.restore":
      case "issue.archive":
      case "comment.create":
        return this.issueProject(op.issueId, fallbackProjectId);
      case "comment.update": {
        const comment = this.store.comments.get(op.commentId);
        if (comment !== undefined) return comment.projectId;
        if (fallbackProjectId !== undefined) return fallbackProjectId;
        throw new Error(`comment ${op.commentId} is not in the store`);
      }
      case "attachment.add":
        return this.issueProject(op.issueId, fallbackProjectId);
      case "attachment.remove": {
        const attachment = this.store.attachments.get(op.attachmentId);
        if (attachment !== undefined) return attachment.projectId;
        if (fallbackProjectId !== undefined) return fallbackProjectId;
        throw new Error(`attachment ${op.attachmentId} is not in the store`);
      }
      case "label.create":
      case "label.update":
      case "member.setRole":
      case "member.remove":
      case "project.create":
      case "project.update":
      case "project.setMembers":
      case "project.archive":
      case "label.archive":
      case "notification.markRead":
      case "savedSearch.create":
      case "savedSearch.update":
      case "savedSearch.delete":
      case "issue.move":
        return null;
    }
  }

  private issueProject(issueId: string, fallbackProjectId?: string): string {
    const issue = this.store.issues.get(issueId);
    if (issue !== undefined) return issue.projectId;
    if (fallbackProjectId !== undefined) return fallbackProjectId;
    throw new Error(`issue ${issueId} is not in the store`);
  }

  /**
   * Whether this client's object hosts `tx`. Phase 1: the workspace object hosts every transaction.
   * A project object (Phase 4) hosts its own project's; Task 4.3's manager routes the rest.
   */
  private hosts(tx: Transaction): boolean {
    if (this.object === workspaceObjectName(this.workspaceId)) {
      if (tx.projectId === null) return true;
      const project = this.store.projects.get(tx.projectId);
      return project === undefined || project.host === null || project.host === undefined;
    }
    return tx.projectId !== null && this.object === projectObjectName(this.workspaceId, tx.projectId);
  }

  private send(msg: ClientMessage): void {
    this.sendRaw(JSON.stringify(msg));
  }

  private sendRaw(frame: string): void {
    try {
      this.ws?.send(frame);
    } catch {
      // The socket is closing; its close event reconnects, and the outbox is resent after `caught-up`.
    }
  }

  private setStatus(status: SyncStatus): void {
    if (status === "live") this.wasLive = true;
    if (this.currentStatus !== status) runInAction(() => (this.currentStatus = status));
  }

  private setProgress(progress: LoadProgress): void {
    runInAction(() => (this.progress = progress));
  }
}
