import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/app";
import type { Env } from "../src/env";
import {
  ANONYMOUS_ERRORS_PER_DAY,
  CLIENT_ERROR_MAX_BYTES,
  CLIENT_ERRORS_PER_DAY,
  CLIENT_ERRORS_PER_MINUTE,
  ClientErrorLimiter,
} from "../src/routes/client-errors";
import { newToken, SESSION_COOKIE } from "../src/auth/session";
import { ORIGIN, signIn } from "./helpers";

const uid = (prefix: string) => `${prefix}-${crypto.randomUUID().slice(0, 8)}`;

afterEach(() => {
  vi.restoreAllMocks();
});

/** The env with `METRICS` replaced by a recorder, so a test reads the points the route wrote. */
function recording(): { env: Env; points: AnalyticsEngineDataPoint[] } {
  const points: AnalyticsEngineDataPoint[] = [];
  const metrics = { writeDataPoint: (p: AnalyticsEngineDataPoint) => void points.push(p) };
  return { env: { ...env, METRICS: metrics } as unknown as Env, points };
}

/** A report as the web app posts it; `ip` stands for the CF-Connecting-IP header the edge sets. */
function post(target: Env, body: string, cookie: string | null, ip?: string): Promise<Response> {
  const headers: Record<string, string> = { origin: ORIGIN, "content-type": "application/json" };
  if (cookie !== null) headers.cookie = cookie;
  if (ip !== undefined) headers["cf-connecting-ip"] = ip;
  return Promise.resolve(app.fetch(new Request(`${ORIGIN}/api/client-errors`, { method: "POST", headers, body }), target));
}

const report = (over: Record<string, unknown> = {}) =>
  JSON.stringify({ message: "TypeError: x is undefined", stack: "TypeError: x is undefined\n    at a (/assets/index.js:1:2)", route: "/w/$slug/issues", release: "abc123", ...over });

describe("POST /api/client-errors", () => {
  it("client error is recorded", async () => {
    const { cookie } = await signIn(uid("u"));
    const { env: target, points } = recording();
    const long = `Error: ${"m".repeat(400)}`;
    const res = await post(target, report({ message: long }), cookie);
    expect(res.status).toBe(204);
    expect(points).toEqual([{ blobs: ["client-error", "/w/$slug/issues", "abc123", long.slice(0, 200)] }]);
  });

  it("oversized payload → 413", async () => {
    const { cookie } = await signIn(uid("u"));
    const { env: target, points } = recording();
    const body = report({ stack: "s".repeat(CLIENT_ERROR_MAX_BYTES) });
    expect(new TextEncoder().encode(body).byteLength).toBeGreaterThan(CLIENT_ERROR_MAX_BYTES);
    expect((await post(target, body, cookie)).status).toBe(413);
    // Without a Content-Length (a streamed body), the bytes read are what count.
    const stream = new Blob([body]).stream();
    const res = await app.fetch(
      new Request(`${ORIGIN}/api/client-errors`, { method: "POST", headers: { origin: ORIGIN, cookie }, body: stream, duplex: "half" } as RequestInit),
      target,
    );
    expect(res.status).toBe(413);
    expect(points).toEqual([]);
  });

  it("a malformed report → 400", async () => {
    const { cookie } = await signIn(uid("u"));
    const { env: target, points } = recording();
    expect((await post(target, "not json", cookie)).status).toBe(400);
    expect((await post(target, JSON.stringify({ message: "x" }), cookie)).status).toBe(400);
    expect(points).toEqual([]);
  });

  it("the 11th error in a minute is dropped", async () => {
    const { cookie } = await signIn(uid("u"));
    const { env: target, points } = recording();
    for (let i = 0; i < CLIENT_ERRORS_PER_MINUTE; i++) expect((await post(target, report({ message: `Error ${i}` }), cookie)).status).toBe(204);
    expect((await post(target, report({ message: "Error 10" }), cookie)).status).toBe(429);
    expect(points).toHaveLength(CLIENT_ERRORS_PER_MINUTE);
    // Another session has its own allowance.
    const other = (await signIn(uid("v"))).cookie;
    expect((await post(target, report(), other)).status).toBe(204);
    expect(points).toHaveLength(CLIENT_ERRORS_PER_MINUTE + 1);
  });
});

/** A made-up session cookie of the right shape: no such session exists. */
const madeUp = () => `${SESSION_COOKIE}=${newToken()}`;

describe("POST /api/client-errors without a session", () => {
  it("a signed-out page's report is recorded", async () => {
    const { env: target, points } = recording();
    expect((await post(target, report({ route: "/invite/$token" }), null, "198.51.100.1")).status).toBe(204);
    expect(points).toEqual([{ blobs: ["client-error", "/invite/$token", "abc123", "TypeError: x is undefined"] }]);
  });

  it("a report without an Origin is refused (the CSRF guard)", async () => {
    const { env: target, points } = recording();
    const res = await app.fetch(
      new Request(`${ORIGIN}/api/client-errors`, { method: "POST", headers: { "content-type": "application/json" }, body: report() }),
      target,
    );
    expect(res.status).toBe(403);
    expect(points).toEqual([]);
  });

  it("random cookies do not get fresh allowances: they count against the address", async () => {
    const { env: target, points } = recording();
    const ip = "198.51.100.2";
    for (let i = 0; i < CLIENT_ERRORS_PER_MINUTE; i++) expect((await post(target, report({ message: `E${i}` }), madeUp(), ip)).status).toBe(204);
    expect((await post(target, report({ message: "E10" }), madeUp(), ip)).status).toBe(429);
    expect((await post(target, report({ message: "E11" }), null, ip)).status).toBe(429);
    expect(points).toHaveLength(CLIENT_ERRORS_PER_MINUTE);
  });

  // Last in the file: it spends this isolate's signed-out pool for the day.
  it("the signed-out daily pool is separate: spending it leaves signed-in reports alone", async () => {
    const { env: target, points } = recording();
    let recorded = 0;
    for (let i = 0; recorded < ANONYMOUS_ERRORS_PER_DAY + 1 && i < ANONYMOUS_ERRORS_PER_DAY * 2; i++) {
      // A new address each time, so only the daily pool can refuse.
      const res = await post(target, report({ message: `A${i}` }), madeUp(), `203.0.113.${i % 250}-${i}`);
      if (res.status === 429) break;
      expect(res.status).toBe(204);
      recorded++;
    }
    expect(recorded).toBeLessThanOrEqual(ANONYMOUS_ERRORS_PER_DAY);
    expect((await post(target, report({ message: "one more" }), null, "192.0.2.99")).status).toBe(429);
    const before = points.length;
    const { cookie } = await signIn(uid("u"));
    expect((await post(target, report({ message: "signed in" }), cookie)).status).toBe(204);
    expect(points).toHaveLength(before + 1);
  });
});

describe("ClientErrorLimiter", () => {
  it("allows 10 a minute per key, sliding", () => {
    const limiter = new ClientErrorLimiter(CLIENT_ERRORS_PER_DAY);
    const t0 = Date.UTC(2026, 11, 14, 12);
    for (let i = 0; i < CLIENT_ERRORS_PER_MINUTE; i++) expect(limiter.allow("a", t0 + i)).toBe(true);
    expect(limiter.allow("a", t0 + 59_999)).toBe(false);
    expect(limiter.allow("b", t0 + 59_999)).toBe(true);
    // A minute after the first, one more is allowed.
    expect(limiter.allow("a", t0 + 60_000)).toBe(true);
    expect(limiter.allow("a", t0 + 60_000)).toBe(false);
  });

  it("caps the points of one UTC day, then starts again the next", () => {
    const limiter = new ClientErrorLimiter(CLIENT_ERRORS_PER_DAY);
    const t0 = Date.UTC(2026, 11, 14, 12);
    for (let i = 0; i < CLIENT_ERRORS_PER_DAY; i++) expect(limiter.allow(`k${i}`, t0)).toBe(true);
    expect(limiter.allow("fresh", t0)).toBe(false);
    expect(limiter.allow("fresh", Date.UTC(2026, 11, 15))).toBe(true);
  });

  it("forgets keys idle for a minute", () => {
    const limiter = new ClientErrorLimiter(CLIENT_ERRORS_PER_DAY);
    const t0 = Date.UTC(2026, 11, 14, 12);
    for (let i = 0; i < 100; i++) limiter.allow(`k${i}`, t0);
    expect(limiter.size).toBe(100);
    limiter.allow("late", t0 + 61_000);
    expect(limiter.size).toBe(1);
  });
});
