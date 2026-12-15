// Task invite-cpu: the Worker's own work in `POST /api/invites/:token/accept`, timed with bindings that answer at
// once (a D1 and a workspace object stand-in), so what is timed is the Worker's JavaScript: routing, the CSRF and
// cookie checks, the two hashes, the invite rules, JSON and the response. On staging the route's CPU is its round
// trips (the D1 read, the RPC, the write batch), which a local test cannot time; invites.test.ts pins their number
// ("accept makes one D1 read, one object RPC and one D1 write batch"). This file pins the rest: a regression such
// as a schema built per request or a large response shows here. Each run is the mean of `PER_RUN` requests; of 9
// runs after a warm-up, the 8th fastest must be at or under 1 ms (measured 0.12–0.20 ms; see the task report).
// The sign-in callback has no such test: its own work is mostly the three provider responses' body handling
// (about 0.6 ms with the provider mock, which a 1 ms line would not hold steadily); auth.test.ts pins its round trips.
// Like bulk-cpu.timing.ts it runs in the `worker-cpu` project, after every other project, and is retried.
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { app } from "../src/app";

const RUNS = 9;
const PER_RUN = 50;
const LINE_MS = 1;
const ORIGIN = "https://filigree.test";
const token = (c: string) => c.repeat(43);
const future = () => Date.now() + 60_000;

/**
 * A D1 stand-in: `first` answers `row`, `run` and `batch` succeed; no I/O. The write batch's third statement (its read
 * after the writes, final review A-I1) finds the user in the directory.
 */
function instantD1(row: Record<string, unknown>): D1Database {
  const ok = { results: [], success: true, meta: {} };
  const statement = () => {
    const s = { bind: () => s, first: async () => row, run: async () => ok, all: async () => ok, raw: async () => [] };
    return s;
  };
  return { prepare: statement, batch: async (stmts: unknown[]) => stmts.map((_, i) => (i === 2 ? { ...ok, results: [{ member: 1 }] } : ok)) } as unknown as D1Database;
}

/** A workspace namespace stand-in whose `addMember` adds at once. */
const instantObjects = {
  getByName: () => ({ addMember: async () => ({ added: true, refused: false }) }),
} as unknown as DurableObjectNamespace;

/** Means per request of `RUNS` runs of `PER_RUN` requests each, after one warm-up run. */
async function timeRuns(request: () => Response | Promise<Response>, check: (res: Response) => void): Promise<number[]> {
  const runs: number[] = [];
  for (let run = 0; run <= RUNS; run++) {
    let total = 0;
    for (let i = 0; i < PER_RUN; i++) {
      const start = performance.now();
      const res = await request();
      total += performance.now() - start;
      check(res);
      await res.body?.cancel();
    }
    if (run > 0) runs.push(total / PER_RUN); // the first run warms the isolate's code paths
  }
  return runs;
}

function expectUnderLine(runs: number[]): void {
  const sorted = [...runs].sort((x, y) => x - y);
  const message = `ms per request, per run: ${sorted.map((t) => t.toFixed(3)).join(", ")}`;
  expect(sorted, message).toHaveLength(RUNS);
  // A frozen clock (as production workerd keeps between I/O) would pass any line at 0 ms.
  expect(sorted.reduce((a, b) => a + b, 0), message).toBeGreaterThan(0);
  expect(sorted[RUNS - 2], message).toBeLessThanOrEqual(LINE_MS);
}

describe("invite accept: the Worker's own CPU", { retry: 2 }, () => {
  it("accept stays under 1 ms of Worker work besides its round trips", async () => {
    // The accept read's one row: a valid session and a valid invite to a workspace the user is not in yet.
    const row = {
      id: "u-accept",
      name: "U",
      email: "u@x.example",
      image: null,
      avatarVersion: null,
      avatarSize: null,
      expiresAt: future(),
      sessionId: "s",
      inviteId: "i",
      workspaceId: "w",
      role: "member",
      createdBy: "o",
      expires_at: future(),
      used_count: 0,
      max_uses: null,
      signups: 0,
      revoked_at: null,
      slug: "w",
      member: 0,
    };
    const bindings = { ...env, DB: instantD1(row), WORKSPACE: instantObjects };
    const request = () =>
      app.fetch(
        new Request(`${ORIGIN}/api/invites/${token("a")}/accept`, {
          method: "POST",
          headers: { origin: ORIGIN, cookie: `__Host-filigree_session=${token("b")}` },
        }),
        bindings,
      );
    expectUnderLine(await timeRuns(request, (res) => expect(res.status).toBe(200)));
  });
});
