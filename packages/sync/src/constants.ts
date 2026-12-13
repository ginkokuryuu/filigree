/** Rows per snapshot page (decision 0002). */
export const SNAPSHOT_PAGE_SIZE = 250;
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
/** Provisional interval. Task 1.9 Step 4 measures the real one. */
export const KEEPALIVE_MS = 60_000;
/**
 * How long the client waits for an answer to a keep-alive ping or a `tx` before it treats the link as
 * dead and reconnects. A socket on a dropped network stays open in the browser for minutes, so without
 * this deadline the status would stay `live` while edits buffer.
 */
export const LIVENESS_TIMEOUT_MS = 10_000;
