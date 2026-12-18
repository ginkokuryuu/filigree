/** Rows per snapshot page (decision 0002). */
export const SNAPSHOT_PAGE_SIZE = 250;
/** Days of inactivity after which a completed or canceled issue is omitted from snapshots (Task 4.1). */
export const SNAPSHOT_ACTIVE_DAYS = 180;
export const SNAPSHOT_ACTIVE_MS = SNAPSHOT_ACTIVE_DAYS * 86_400_000;
/** Latest comments per active/deleted issue included in a snapshot (Task 4.1); older comments load via `/history`. */
export const SNAPSHOT_COMMENTS_PER_ISSUE = 20;
/** How long a project object's mirror stays valid without a gap-free confirmation (decision 0004, user ruling 2026-12-12). */
export const MIRROR_LEASE_MS = 300_000;
/** Changes per catch-up batch (decision 0002). */
export const CATCHUP_BATCH = 250;
/** Most changes replayed on reconnect before the server sends `resnapshot` (decision 0002). */
export const CATCHUP_MAX = 5_500;
/**
 * Byte cap on one outgoing `changes` message, as serialised JSON (decision 0002, ~200 KB).
 * Far under the 900,000-byte frame cap of decision 0001, above which frames can fail on
 * hibernated Durable Object WebSockets.
 */
export const CHANGES_MAX_BYTES = 200_000;
/** Cap on one incoming client frame, in UTF-8 bytes. `parseClientMessage` rejects more; `mutate` (1.11) throws. */
export const TX_MAX_BYTES = 800_000;

/** Keep-alive strings. Task 1.7 (server) and Task 1.11 (client) must match these byte for byte. */
export const KEEPALIVE_PING = "ping";
export const KEEPALIVE_PONG = "pong";
/**
 * Measured on staging (Task 1.9 Step 4, decision 0004): auto-responded pings cost no object requests and the
 * edge keeps idle sockets open past an hour, so this is set by dead-link detection (with
 * `LIVENESS_TIMEOUT_MS`, an idle tab notices within about 70 s), not by cost.
 */
export const KEEPALIVE_MS = 60_000;
/**
 * How long the client waits for an answer to a keep-alive ping or a `tx` before it treats the link as
 * dead and reconnects. A socket on a dropped network stays open in the browser for minutes, so without
 * this deadline the status would stay `live` while edits buffer.
 */
export const LIVENESS_TIMEOUT_MS = 10_000;

/**
 * The sync protocol's version. `hello` carries it as `v`, and snapshot requests send it in
 * `PROTOCOL_HEADER`. Bump it whenever a change would break a client still running the previous bundle
 * (a new entity, op kind or message field it would fail to parse): that client is then told to reload
 * instead of reconnecting forever. A bump needs no migration: the outbox survives the reload.
 */
export const PROTOCOL_VERSION = 10;
/** The snapshot request header carrying `PROTOCOL_VERSION`; a missing or other value is answered 426. */
export const PROTOCOL_HEADER = "x-filigree-protocol";

/**
 * The user the client expects to be signed in as (the user its local store belongs to): this header on
 * a snapshot request, and `EXPECTED_USER_PARAM` in the sync upgrade's query (a browser cannot set
 * headers on a WebSocket). The Worker answers 401 when either names another user than the session's,
 * and the client treats that as close code 4401 (the session ended). Absent, nothing is checked.
 */
export const EXPECTED_USER_HEADER = "x-filigree-user";
export const EXPECTED_USER_PARAM = "user";

/**
 * WebSocket close codes the object sends (Task 1.7): 1007 a frame that fails `parseClientMessage`; 4401
 * the session expired; 4403 not a member of the object; `CLOSE_UPDATE_REQUIRED` a `hello` whose `v` is
 * missing or not `PROTOCOL_VERSION` (4426, after HTTP 426 Upgrade Required). The client reconnects after
 * any other code.
 */
export const CLOSE_UPDATE_REQUIRED = 4426;
