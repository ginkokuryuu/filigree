import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { parseWeeklyArgs, runWeekly } from "./cpu-weekly.ts";
import { MAX_ROWS, normalisePath, routeFromEvent, sqlClient } from "./workers-logs.ts";

const NOW = Date.parse("2026-12-15T06:00:00.000Z");
const DAY = 86_400_000;

/** A `cf-worker-event` row as the SQL API returns it (selected with EVENT_COLUMNS). */
type Row = Record<string, unknown> & { timestamp: string; script: string };
const row = (script: string, at: number, cpuMs: number | null, o: Partial<Record<string, unknown>> = {}): Row => ({
  script,
  timestamp: new Date(at).toISOString().replace("T", " ").replace("Z", ""),
  requestId: `r${at}`,
  sampleInterval: 1,
  cpuMs,
  wallMs: 30,
  model: "stateless",
  eventType: "fetch",
  outcome: "ok",
  path: "/api/me",
  method: "GET",
  entrypoint: null,
  rpcMethod: null,
  ...o,
});

/**
 * A fetch that answers the SQL API from `rows`: each statement gets the rows of its script and time range (parsed
 * from its WHERE), at most `LIMIT`, so the range splitting is exercised as against the real API.
 */
function fakeApi(rows: Row[], status = 200) {
  return vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
    if (status !== 200) return new Response('{"errors":[{"message":"Forbidden"}]}', { status });
    const sql = String(init?.body);
    const script = /scriptName = '([\w-]+)'/.exec(sql)![1];
    const [, since, until] = /timestamp >= '([^']+)' AND timestamp < '([^']+)'/.exec(sql)!;
    const limit = Number(/LIMIT (\d+)/.exec(sql)![1]);
    const inRange = rows.filter((r) => {
      const t = Date.parse(r.timestamp.replace(" ", "T") + "Z");
      return r.script === script && t >= Date.parse(since!) && t < Date.parse(until!);
    });
    return new Response(JSON.stringify({ data: inRange.slice(0, limit).map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => k !== "script"))) }));
  });
}
const client = (fetchImpl: typeof fetch) => sqlClient({ token: "secret-token", account: "acct", apiBase: "https://api.test/client/v4" }, fetchImpl);

describe("route labels from Workers Logs events", () => {
  it.each([
    ["/api/w/REDACTED/snapshot", "/api/w/:id/snapshot"],
    ["/api/w/REDACTED/issues/REDACTED/attachments", "/api/w/:id/issues/:id/attachments"],
    ["/api/w/0193f6a2-7c1d-7e3b-8a4f-1c2d3e4f5a6b/files/9f8e7d6c5b4a39281706", "/api/w/:id/files/:id"],
    ["/api/invites/AbCdEf_123-xyzXYZ0987/accept", "/api/invites/:id/accept"],
    ["/api/w/ws1/issues/42", "/api/w/ws1/issues/:id"],
    ["/api/me?x=1", "/api/me"],
    ["/mcp", "/mcp"],
    ["/.well-known/oauth-authorization-server", "/.well-known/oauth-authorization-server"],
    ["", "/"],
  ])("%s → %s", (path, pattern) => {
    expect(normalisePath(path)).toBe(pattern);
  });

  it("labels each kind of event", () => {
    const e = { source: "worker" as const, eventType: "fetch", method: "POST", path: "/mcp", entrypoint: "", rpcMethod: "" };
    expect(routeFromEvent(e)).toBe("POST /mcp");
    expect(routeFromEvent({ ...e, source: "object", method: "GET", path: "/api/w/REDACTED/sync" })).toBe("object GET /api/w/:id/sync");
    expect(routeFromEvent({ ...e, source: "object", eventType: "jsrpc", path: "", entrypoint: "WorkspaceObject", rpcMethod: "submit" })).toBe("WorkspaceObject rpc submit");
    expect(routeFromEvent({ ...e, source: "object", eventType: "hibernatableWebSocket", path: "", entrypoint: "WorkspaceObject" })).toBe("WorkspaceObject hibernatableWebSocket");
    expect(routeFromEvent({ ...e, eventType: "scheduled", path: "" })).toBe("worker scheduled");
  });
});

describe("cpu-weekly", () => {
  const week = [
    ...Array.from({ length: 20 }, (_, i) => row("filigree-staging", NOW - 6 * DAY + i * 60_000, (i % 5) + 1)),
    row("filigree-staging", NOW - 2 * DAY, 12),
    row("filigree-staging", NOW - 2 * DAY + 1, 3, { outcome: "canceled" }),
    row("filigree-staging", NOW - DAY, 25, { method: "POST", path: "/mcp" }),
    row("filigree-staging", NOW - DAY + 1, 4, { method: "POST", path: "/mcp" }),
    row("filigree-staging", NOW - DAY + 2, 6, { method: "POST", path: "/mcp" }),
    row("filigree-staging", NOW - 3 * DAY, 2, { model: "durableObject", eventType: "jsrpc", path: null, method: null, entrypoint: "WorkspaceObject", rpcMethod: "submit" }),
    row("filigree-staging", NOW - 3 * DAY + 5, 1, { model: "durableObject", eventType: "hibernatableWebSocket", path: null, method: null, entrypoint: "WorkspaceObject", outcome: "responseStreamDisconnected" }),
    // Outside the 7 days, and another script's.
    row("filigree-staging", NOW - 8 * DAY, 99, { outcome: "exceededCpu" }),
    row("other", NOW - DAY, 99, { outcome: "exceededCpu" }),
  ];

  it("reports per route over the last 7 days, /mcp on its own line; canceled and disconnected are normal (exit 0)", async () => {
    const fetchImpl = fakeApi(week);
    const { text, exitCode } = await runWeekly({ client: client(fetchImpl as typeof fetch), scripts: ["filigree-staging"], nowMs: NOW });
    expect(exitCode).toBe(0);
    expect(text).toContain("`filigree-staging`, 2026-12-08T06:00:00.000Z to 2026-12-15T06:00:00.000Z: 27 invocations");
    expect(text).toContain("| Route | Calls | p50 | p90 | Max | ≥ 10 ms | Not ok |");
    expect(text).toContain("| `GET /api/me` | 22 | 3 | 5 | 12 | 1 | canceled × 1 |");
    expect(text).toContain("| `WorkspaceObject hibernatableWebSocket` | 1 | 1 | 1 | 1 | 0 | responseStreamDisconnected × 1 |");
    expect(text).toContain("| `WorkspaceObject rpc submit` | 1 | 2 | 2 | 2 | 0 |  |");
    expect(text).not.toContain("| `POST /mcp`");
    expect(text).toContain("`POST /mcp` (decision 0008: held only to the exceededCpu tripwire): 3 calls, p50 6 ms, p90 25 ms, max 25 ms, 1 at 10 ms or more.");
    expect(text).toContain("exceededCpu: none.");
    expect(text).not.toContain("99");
    // One statement per day of the week, each bounded to the script and its day; the token only in the header.
    expect(fetchImpl).toHaveBeenCalledTimes(7);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(String(url)).toBe("https://api.test/client/v4/accounts/acct/analytics/sql");
    expect(init).toMatchObject({ method: "POST", headers: { authorization: "Bearer secret-token", "content-type": "text/plain" } });
    expect(String(init!.body)).toMatch(/FROM logs\.workersLogs WHERE scriptName = 'filigree-staging' AND timestamp >= '2026-12-08T06:00:00\.000Z' AND timestamp < '2026-12-09T06:00:00\.000Z' AND logType = 'cf-worker-event' LIMIT 10000$/);
  });

  it("exits 1 on any exceededCpu, listed by route, whichever script", async () => {
    const rows = [...week, row("other", NOW - DAY + 9, 3, { outcome: "exceededCpu", method: "POST", path: "/mcp" })];
    const { text, exitCode } = await runWeekly({ client: client(fakeApi(rows) as typeof fetch), scripts: ["filigree-staging", "other"], nowMs: NOW });
    expect(exitCode).toBe(1);
    expect(text).toContain("`other`, 2026-12-08T06:00:00.000Z to 2026-12-15T06:00:00.000Z: 2 invocations");
    expect(text).toContain("**exceededCpu: 2** (`GET /api/me` × 1, `POST /mcp` × 1).");
    expect(text).toContain("`filigree-staging`");
  });

  it("an empty week says so and exits 0", async () => {
    const { text, exitCode } = await runWeekly({ client: client(fakeApi([]) as typeof fetch), scripts: ["filigree-staging"], nowMs: NOW });
    expect(exitCode).toBe(0);
    expect(text).toContain("0 invocations");
    expect(text).toContain("No invocations in Workers Logs");
  });

  it("notes unreadable CPU and sampled rows rather than hiding them", async () => {
    const rows = [row("filigree-staging", NOW - DAY, null), row("filigree-staging", NOW - DAY + 1, 4, { sampleInterval: 3 })];
    const { text } = await runWeekly({ client: client(fakeApi(rows) as typeof fetch), scripts: ["filigree-staging"], nowMs: NOW });
    expect(text).toContain("| `GET /api/me` | 2 | 4 | 4 | 4 | 0 |  |");
    expect(text).toContain("1 invocation without a CPU value; 1 row standing for more than one invocation (sampled).");
  });

  it("a day with a full page is split until every row is read", async () => {
    const busy = Array.from({ length: MAX_ROWS + 5 }, (_, i) => row("filigree-staging", NOW - DAY + i * 5, 2));
    const fetchImpl = fakeApi(busy);
    const { text } = await runWeekly({ client: client(fetchImpl as typeof fetch), scripts: ["filigree-staging"], nowMs: NOW });
    expect(text).toContain(`| \`GET /api/me\` | ${MAX_ROWS + 5} | 2 | 2 | 2 | 0 |  |`);
    expect(fetchImpl.mock.calls.length).toBeGreaterThan(7);
  });

  it("an API error fails with its status, never the token", async () => {
    const run = runWeekly({ client: client(fakeApi([], 403) as typeof fetch), scripts: ["filigree-staging"], nowMs: NOW });
    await expect(run).rejects.toThrow(/^SQL API: HTTP 403: /);
    await expect(run).rejects.not.toThrow(/secret-token/);
  });

  it("parses --script, repeatable, default filigree-staging; a bad name is an error", () => {
    expect(parseWeeklyArgs([])).toEqual({ scripts: ["filigree-staging"] });
    expect(parseWeeklyArgs(["--script", "a", "--script", "b-2"])).toEqual({ scripts: ["a", "b-2"] });
    expect(parseWeeklyArgs(["--script", "x' OR 1=1"])).toEqual({ error: `bad script name "x' OR 1=1"` });
    expect(parseWeeklyArgs(["--nope"])).toMatchObject({ error: expect.stringContaining("--nope") });
  });

  it("the command exits 2 on a bad argument and 1 without credentials, before any query", () => {
    const script = fileURLToPath(new URL("./cpu-weekly.ts", import.meta.url));
    const env: NodeJS.ProcessEnv = { ...process.env, CLOUDFLARE_API_BASE_URL: "http://127.0.0.1:9" };
    const bad = spawnSync(process.execPath, [script, "--script", "x'"], { encoding: "utf8", env: { ...env, CLOUDFLARE_API_TOKEN: "t", CLOUDFLARE_ACCOUNT_ID: "a" } });
    expect(bad.status).toBe(2);
    expect(bad.stderr).toContain("Usage: node scripts/cpu-weekly.ts");
    const noCreds = { ...env };
    delete noCreds.CLOUDFLARE_API_TOKEN;
    delete noCreds.CLOUDFLARE_ACCOUNT_ID;
    const none = spawnSync(process.execPath, [script], { encoding: "utf8", env: noCreds });
    expect(none.status).toBe(1);
    expect(none.stderr).toContain("CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID must be set");
  });
});
