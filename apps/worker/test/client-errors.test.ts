import { env } from "cloudflare:workers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/app";
import type { Env } from "../src/env";
import { CLIENT_ERROR_MAX_BYTES, CLIENT_ERRORS_PER_DAY, CLIENT_ERRORS_PER_MINUTE, ClientErrorLimiter } from "../src/routes/client-errors";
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

function post(target: Env, body: string, cookie: string | null): Promise<Response> {
  const headers: Record<string, string> = { origin: ORIGIN, "content-type": "application/json" };
  if (cookie !== null) headers.cookie = cookie;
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

describe("ClientErrorLimiter", () => {
  it("allows 10 a minute per key, sliding", () => {
    const limiter = new ClientErrorLimiter();
    const t0 = Date.UTC(2026, 11, 14, 12);
    for (let i = 0; i < CLIENT_ERRORS_PER_MINUTE; i++) expect(limiter.allow("a", t0 + i)).toBe(true);
    expect(limiter.allow("a", t0 + 59_999)).toBe(false);
    expect(limiter.allow("b", t0 + 59_999)).toBe(true);
    // A minute after the first, one more is allowed.
    expect(limiter.allow("a", t0 + 60_000)).toBe(true);
    expect(limiter.allow("a", t0 + 60_000)).toBe(false);
  });

  it("caps the points of one UTC day, then starts again the next", () => {
    const limiter = new ClientErrorLimiter();
    const t0 = Date.UTC(2026, 11, 14, 12);
    for (let i = 0; i < CLIENT_ERRORS_PER_DAY; i++) expect(limiter.allow(`k${i}`, t0)).toBe(true);
    expect(limiter.allow("fresh", t0)).toBe(false);
    expect(limiter.allow("fresh", Date.UTC(2026, 11, 15))).toBe(true);
  });

  it("forgets keys idle for a minute", () => {
    const limiter = new ClientErrorLimiter();
    const t0 = Date.UTC(2026, 11, 14, 12);
    for (let i = 0; i < 100; i++) limiter.allow(`k${i}`, t0);
    expect(limiter.size).toBe(100);
    limiter.allow("late", t0 + 61_000);
    expect(limiter.size).toBe(1);
  });
});
