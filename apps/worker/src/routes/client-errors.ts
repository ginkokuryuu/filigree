// POST /api/client-errors (Task 2.9): the web app's uncaught errors and local store write failures
// (apps/web/src/perf/report-errors.ts), one Analytics Engine point each on the `METRICS` binding:
// `blobs: ["client-error", route, release, message.slice(0, 200)]`. The stack is accepted (and counts toward
// the size cap) but not stored. No session is required: the sign-in and invite pages report too.
//
// Free plan (Global Constraints): Analytics Engine takes 100,000 points a day per account. Best-effort limits
// keep the reports far under that without writing anything to count them (no KV, whose 1,000 writes a day
// would run out first, and no D1 rows), all kept in this isolate's memory, each over-limit report dropped
// with 429:
// - a report with a session cookie that resolves to a live session (one D1 read, which writes nothing)
//   counts against that session: `CLIENT_ERRORS_PER_MINUTE` a minute, and the signed-in pool of
//   `CLIENT_ERRORS_PER_DAY` points per isolate per UTC day;
// - any other report (no cookie, or one that is not a session: a made-up cookie earns nothing) counts
//   against its address (`CF-Connecting-IP`): `CLIENT_ERRORS_PER_MINUTE` a minute, and a separate, smaller
//   pool of `ANONYMOUS_ERRORS_PER_DAY` per isolate per UTC day, so signed-out senders can never use up the
//   signed-in users' pool.
// Each isolate counts on its own and forgets when it is evicted, so the limits bound a misbehaving page or a
// casual sender, not a determined one with many addresses; the payload cap bounds what one point holds.
import { Hono } from "hono";
import { z } from "zod";
import { readHead } from "../attachments/body";
import { sessionToken, validateSession } from "../auth/session";
import type { Env } from "../env";

/** Largest request body accepted, in bytes; larger is 413. */
export const CLIENT_ERROR_MAX_BYTES = 8 * 1024;
/** Reports one session, or one address without a session, may send in any 60 s. */
export const CLIENT_ERRORS_PER_MINUTE = 10;
/** Points one isolate writes in a UTC day for signed-in sessions (Analytics Engine allows 100,000 a day per account). */
export const CLIENT_ERRORS_PER_DAY = 1_000;
/** Points one isolate writes in a UTC day for reports without a session: the sign-in and invite pages. */
export const ANONYMOUS_ERRORS_PER_DAY = 100;
/** Characters of the message stored (blob4). */
export const STORED_MESSAGE_CHARS = 200;

const MINUTE_MS = 60_000;

const clientError = z
  .object({
    message: z.string().min(1),
    stack: z.string().optional(),
    // A route pattern (`/w/$slug/issues`), never a URL: the client sends no ids or tokens here.
    route: z.string().min(1).max(256),
    release: z.string().min(1).max(64),
  })
  .strict();

/**
 * One pool of limits, in one isolate's memory. `allow(key, now)` counts a report against both and says
 * whether it may be written: at most `CLIENT_ERRORS_PER_MINUTE` for `key` in the 60 s up to `now` (a sliding
 * window), and at most `perDay` in `now`'s UTC day. A refused report counts against neither. Keys with
 * nothing in the last minute are dropped at most once a minute, so the map holds only the last minute or two.
 */
export class ClientErrorLimiter {
  readonly #recent = new Map<string, number[]>();
  #day = "";
  #dayCount = 0;
  #sweptAt = -Infinity;

  constructor(private readonly perDay: number) {}

  /** Keys held (for tests). */
  get size(): number {
    return this.#recent.size;
  }

  allow(key: string, now: number): boolean {
    this.#sweep(now);
    const day = new Date(now).toISOString().slice(0, 10);
    if (day !== this.#day) {
      this.#day = day;
      this.#dayCount = 0;
    }
    if (this.#dayCount >= this.perDay) return false;
    const times = (this.#recent.get(key) ?? []).filter((t) => t > now - MINUTE_MS);
    if (times.length >= CLIENT_ERRORS_PER_MINUTE) {
      this.#recent.set(key, times);
      return false;
    }
    times.push(now);
    this.#recent.set(key, times);
    this.#dayCount++;
    return true;
  }

  #sweep(now: number): void {
    if (now - this.#sweptAt < MINUTE_MS) return;
    this.#sweptAt = now;
    for (const [key, times] of this.#recent) {
      if ((times.at(-1) ?? -Infinity) <= now - MINUTE_MS) this.#recent.delete(key);
    }
  }
}

/** This isolate's two pools (module state lives as long as the isolate). */
const signedIn = new ClientErrorLimiter(CLIENT_ERRORS_PER_DAY);
const anonymous = new ClientErrorLimiter(ANONYMOUS_ERRORS_PER_DAY);

export const clientErrorRoutes = new Hono<{ Bindings: Env }>();

clientErrorRoutes.post("/client-errors", async (c) => {
  const declared = Number(c.req.header("content-length") ?? "0");
  if (declared > CLIENT_ERROR_MAX_BYTES) return c.json({ error: "too_large" }, 413);
  // Read at most one byte past the cap, whatever the header said (a streamed body has none).
  const { head, rest } = await readHead(c.req.raw.body, CLIENT_ERROR_MAX_BYTES + 1);
  await rest?.cancel().catch(() => {});
  if (head.byteLength > CLIENT_ERROR_MAX_BYTES) return c.json({ error: "too_large" }, 413);

  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(head));
  } catch {
    return c.json({ error: "invalid" }, 400);
  }
  const parsed = clientError.safeParse(body);
  if (!parsed.success) return c.json({ error: "invalid" }, 400);

  // Only a session that resolves earns its own allowance (a read; `validateSession` refuses a malformed
  // token without one). Anything else is counted by address, in the smaller pool.
  const token = sessionToken(c);
  const session = token === undefined || token === "" ? null : await validateSession(c.env.DB, token);
  const allowed =
    session === null
      ? anonymous.allow(`ip:${c.req.header("cf-connecting-ip") ?? "unknown"}`, Date.now())
      : signedIn.allow(`session:${session.sessionId}`, Date.now());
  if (!allowed) return c.json({ error: "rate_limited" }, 429);

  const { route, release, message } = parsed.data;
  try {
    c.env.METRICS.writeDataPoint({ blobs: ["client-error", route, release, message.slice(0, STORED_MESSAGE_CHARS)] });
  } catch (e) {
    // Never the report's own text: it is the client's.
    console.error("filigree: writing a client-error point failed", e);
  }
  return c.body(null, 204);
});
