// Task 2.11: a snapshot page and a file download against the 10 ms CPU limit, both halves of the snapshot.
//
// The object's half: one 250-issue page (about 97 KB, the staging `loadtest` page the CPU gate judges) built by
// `snapshotResponse`, synchronously over SQLite with no I/O to wait on, so its wall time here is its CPU time on this
// machine. The Worker's half: the request through the Worker's whole fetch path (`serve`, then Hono: the session, the
// membership check, forwarding), with D1 and the object replaced by fakes that answer at once, so what is timed is
// the Worker's own JavaScript, not local I/O. The download the same way (the object's lookup, the
// quota count and R2 faked; a 100 KB file). Of 9 timed runs after a warm-up the 8th fastest must be at or under the
// 7 ms design line (decision 0002), as in the other timing files.
//
// Garbage collection is what put single staging calls over the line (2026-12-15: Worker snapshot calls at 9 and 7
// ms, object ones at 9 and 8), and 9 runs rarely meet a collection. So each half is also run as a burst of
// `BURST` calls, the shape of load-staging.ts's page walks, and the slowest calls are logged with the 9-run line for
// the report; the burst's 99th percentile is held to the 10 ms limit, not the design line, since one collection on a
// busy machine is not a regression.
import { env, runInDurableObject } from "cloudflare:test";
import { generateWorkspace, PRESETS } from "@filigree/seed";
import { PROTOCOL_HEADER, PROTOCOL_VERSION, SNAPSHOT_PAGE_SIZE } from "@filigree/sync";
import { describe, expect, it } from "vitest";
import type { Env } from "../src/env";
import { serve } from "../src/oauth/provider";
import { workspaceStub } from "../src/workspace/cross-project";
import { encodeCursor, PAGE_SQL, snapshotResponse } from "../src/workspace/snapshot";
import { ORIGIN, createWorkspace, type Stub } from "./helpers";

const DESIGN_LINE_MS = 7;
const HARD_LIMIT_MS = 10;
const RUNS = 9;
const BURST = 200;
/** Enough issues for several full issue pages, with the `loadtest` preset's text. */
const ISSUES = SNAPSHOT_PAGE_SIZE * 5;
/** The index of the issue scan in the page walk (snapshot.ts `SCANS`), for a cursor that starts at it. */
const ISSUE_SCAN = Object.keys(PAGE_SQL).indexOf("issue");

const seed = generateWorkspace({ ...PRESETS.loadtest, issuesPerProject: ISSUES, commentsPerIssue: [0, 0], activityPerIssue: [0, 0] });

/** The 8th fastest of 9 runs is at or under `lineMs`; the clock moved. */
function expectUnderLine(times: number[], label: string, lineMs = DESIGN_LINE_MS): void {
  const sorted = [...times].sort((x, y) => x - y);
  const runs = `${label} (ms): ${sorted.map((t) => t.toFixed(2)).join(", ")}`;
  console.log(runs);
  expect(sorted, runs).toHaveLength(RUNS);
  expect(sorted.reduce((a, b) => a + b, 0), runs).toBeGreaterThan(0);
  expect(sorted[RUNS - 2], runs).toBeLessThanOrEqual(lineMs);
}

/** Logs a burst's distribution; its nearest-rank p99 is at or under the 10 ms limit. */
function expectBurst(times: number[], label: string): void {
  const sorted = [...times].sort((x, y) => x - y);
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.ceil(q * sorted.length) - 1)]!;
  const over = sorted.filter((t) => t >= DESIGN_LINE_MS).length;
  const mean = times.reduce((a, b) => a + b, 0) / times.length;
  const slowest = times.indexOf(sorted[sorted.length - 1]!);
  const line =
    `${label}, burst of ${sorted.length} (ms): mean ${mean.toFixed(2)}, p50 ${at(0.5).toFixed(2)}, p95 ${at(0.95).toFixed(2)}, ` +
    `p99 ${at(0.99).toFixed(2)}, max ${sorted[sorted.length - 1]!.toFixed(2)} (call ${slowest + 1}); ${over} at ${DESIGN_LINE_MS} ms or more; ` +
    `slowest ${sorted.slice(-5).map((t) => t.toFixed(2)).join(", ")}`;
  console.log(line);
  expect(at(0.99), line).toBeLessThanOrEqual(HARD_LIMIT_MS);
}

type Loaded = { stub: Stub; workspaceId: string; owner: string; syncId: number };

let loaded: Promise<Loaded> | null = null;

/** One object with the seed's members and `ISSUES` issues; built once. */
function load(): Promise<Loaded> {
  loaded ??= (async () => {
    const owner = `owner-${crypto.randomUUID().slice(0, 8)}`;
    const { workspaceId, projectId } = await createWorkspace(owner);
    const stub = workspaceStub(env, workspaceId);
    const syncId = await runInDurableObject(stub, (_i, state) => {
      const sql = state.storage.sql;
      const stateByName = new Map(sql.exec<{ id: string; name: string }>("SELECT id, name FROM workflow_states WHERE project_id = ?", projectId).toArray().map((s) => [s.name, s.id]));
      const stateOf = new Map(seed.workflowStates.map((s) => [s.id, stateByName.get(s.name)!]));
      for (const m of seed.members) {
        sql.exec("INSERT INTO members (user_id, role, name, image, joined_at) VALUES (?, ?, ?, ?, ?)", m.user_id, m.role === "owner" ? "admin" : m.role, m.name, m.image, m.joined_at);
      }
      for (const i of seed.issues) {
        sql.exec(
          `INSERT INTO issues (id, project_id, number, title, description, state_id, assignee_id, creator_id, created_at, updated_at, priority)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          i.id,
          projectId,
          i.number,
          i.title,
          i.description,
          stateOf.get(i.state_id)!,
          i.assignee_id,
          i.creator_id,
          i.created_at,
          i.updated_at,
          i.priority,
        );
      }
      return sql.exec<{ n: number }>("SELECT COALESCE(MAX(sync_id), 0) AS n FROM sync_log").one().n;
    });
    return { stub, workspaceId, owner, syncId };
  })();
  return loaded;
}

/** The URL of the issue page that starts after `afterId` (null: the first issue). */
function issuePageUrl(workspaceId: string, syncId: number, afterId: string | null): URL {
  const url = new URL(`${ORIGIN}/api/w/${workspaceId}/snapshot`);
  // cutoff: 0 keeps every seeded issue active so this benchmarks a full 250-issue page under Task 4.1 partial sync.
  url.searchParams.set("cursor", encodeCursor({ syncId, entityIndex: ISSUE_SCAN, afterId, cutoff: 0 }));
  return url;
}

/** The ids the issue pages start after: null, then every `SNAPSHOT_PAGE_SIZE`th issue id. */
function pageStarts(): (string | null)[] {
  const ids = seed.issues.map((i) => i.id).sort();
  return [null, ...[1, 2, 3].map((p) => ids[p * SNAPSHOT_PAGE_SIZE - 1]!)];
}

describe("snapshot and download CPU (Task 2.11)", { retry: 2, timeout: 120_000 }, () => {
  it("the object builds a 250-issue page under 7 ms CPU", async () => {
    const { stub, workspaceId, owner, syncId } = await load();
    const starts = pageStarts();
    const { times, burst, bytes, rows } = await runInDurableObject(stub, async (_i, state) => {
      const sql = state.storage.sql;
      const build = (afterId: string | null) => {
        const start = performance.now();
        const res = snapshotResponse(sql, owner, issuePageUrl(workspaceId, syncId, afterId));
        return { ms: performance.now() - start, res };
      };
      const first = build(null).res;
      const body = await first.text();
      const page = JSON.parse(body) as { entities: { entity: string; rows: unknown[] }[] };
      const times: number[] = [];
      for (let run = 0; run < RUNS; run++) times.push(build(starts[run % starts.length]!).ms);
      const burst: number[] = [];
      for (let run = 0; run < BURST; run++) burst.push(build(starts[run % starts.length]!).ms);
      return { times, burst, bytes: new TextEncoder().encode(body).byteLength, rows: page.entities.flatMap((g) => g.rows).length };
    });
    expect(rows).toBe(SNAPSHOT_PAGE_SIZE);
    expectUnderLine(times, `object: 250-issue page (${(bytes / 1000).toFixed(1)} kB)`);
    expectBurst(burst, "object: 250-issue page");
  });

  it("the Worker passes a snapshot page through under 7 ms CPU", async () => {
    const { stub, workspaceId, owner, syncId } = await load();
    const page = await runInDurableObject(stub, async (_i, state) =>
      new Uint8Array(await snapshotResponse(state.storage.sql, owner, issuePageUrl(workspaceId, syncId, null)).arrayBuffer()),
    );
    const fake = fakeEnv(owner, {
      fetch: async () => new Response(page, { headers: { "content-type": "application/json; charset=utf-8", "cache-control": "private, no-store" } }),
    });
    const request = () =>
      new Request(issuePageUrl(workspaceId, syncId, null), {
        headers: { cookie: `__Host-filigree_session=${TOKEN}`, [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) },
      });
    const time = async () => {
      const req = request();
      const start = performance.now();
      const res = await serve(req, fake, ctx);
      const ms = performance.now() - start;
      expect(res.status).toBe(200);
      await res.body?.cancel();
      return ms;
    };
    await time();
    const times: number[] = [];
    for (let run = 0; run < RUNS; run++) times.push(await time());
    expectUnderLine(times, `Worker: snapshot pass-through (${(page.byteLength / 1000).toFixed(1)} kB)`);
    const burst: number[] = [];
    for (let run = 0; run < BURST; run++) burst.push(await time());
    expectBurst(burst, "Worker: snapshot pass-through");
  });

  it("the Worker serves a 100 KB download under 7 ms CPU", async () => {
    const { workspaceId, owner } = await load();
    const file = new Uint8Array(100_000).map((_, i) => (i * 7) & 0xff);
    const fake = fakeEnv(owner, {
      downloadTarget: async () => ({ contentType: "image/png", size: file.byteLength, name: "screenshot.png" }),
    });
    const url = `${ORIGIN}/api/w/${workspaceId}/files/att-1`;
    const time = async () => {
      const req = new Request(url, { headers: { cookie: `__Host-filigree_session=${TOKEN}` } });
      const start = performance.now();
      const res = await serve(req, { ...fake, FILES: fakeBucket(file) } as Env, ctx);
      const ms = performance.now() - start;
      expect(res.status).toBe(200);
      await res.body?.cancel();
      return ms;
    };
    await time();
    const times: number[] = [];
    for (let run = 0; run < RUNS; run++) times.push(await time());
    expectUnderLine(times, "Worker: 100 KB download");
    const burst: number[] = [];
    for (let run = 0; run < BURST; run++) burst.push(await time());
    expectBurst(burst, "Worker: 100 KB download");
  });
});

/** A session token of the right shape (`TOKEN_SHAPE`); the fake D1 accepts any. */
const TOKEN = "a".repeat(43);

const ctx = { waitUntil: () => {}, passThroughOnException: () => {}, props: {} } as unknown as ExecutionContext;

/**
 * `env` with D1, the workspace object and the quota object replaced by fakes that answer at once: the session
 * lookup finds `userId`, the membership check passes, and the object stub is `stub`. Route marks off: in the
 * workers pool each is a console line vitest captures, which would time the test runner, not the route.
 */
function fakeEnv(userId: string, stub: Record<string, unknown>): Env {
  const statement = (sql: string) => ({
    bind: () => statement(sql),
    first: async () =>
      sql.includes("token_hash")
        ? { id: userId, name: userId, email: `${userId}@dev.invalid`, image: null, avatarVersion: null, avatarSize: null, expiresAt: Date.now() + 3_600_000, sessionId: "s-1" }
        : { x: 1 },
  });
  return {
    ...env,
    TRACE_ROUTES: "0",
    DB: { prepare: statement } as unknown as D1Database,
    WORKSPACE: { getByName: () => stub } as unknown as Env["WORKSPACE"],
    QUOTA: { getByName: () => ({ countRead: async () => ({ ok: true }) }) } as unknown as Env["QUOTA"],
  } as Env;
}

/** An R2 bucket holding `file` under every key. */
function fakeBucket(file: Uint8Array): R2Bucket {
  return { get: async () => ({ body: new Response(file).body }) } as unknown as R2Bucket;
}
