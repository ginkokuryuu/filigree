// Task 3.10 fix round 1: the agent rate limiter's warm start (`recentAgentCalls`) runs inside the first `submit` an
// agent sends after the object wakes, so it shares that event's 10 ms. It reads one key range of `applied_tx` (the
// last minute of UUIDv7 transaction ids) and filters the agent's rows by `result` in SQL; no `sync_log` payload is read.
// Timed here at a realistic worst case, a busy minute: the agent's 60 transactions (a write limit's worth, some of them
// deletes) among 1,500 transactions of other people and agents in the same minute, and 5,000 older ones. Of 9 timed runs
// after a warm-up, the 8th fastest must be at or under the 7 ms design line (decision 0002), as bulk-cpu.timing.ts holds
// the commit events.
import { env, runInDurableObject } from "cloudflare:test";
import type { Actor } from "@filigree/sync";
import { describe, expect, it } from "vitest";
import { recentAgentCalls, RATE_WINDOW_MS, uuidv7Prefix } from "../src/mcp/rate-limit";
import { agentKey } from "../src/workspace/apply";
import { workspaceStub } from "../src/workspace/cross-project";
import { createWorkspace } from "./helpers";

const DESIGN_LINE_MS = 7;
const RUNS = 9;
const AGENT_TXS = 60;
const OTHER_TXS = 1_500;
const OLDER_TXS = 5_000;

/** A UUIDv7 made at `ms`, as the MCP tools and the web client make them. */
const v7At = (ms: number) => `${uuidv7Prefix(ms)}-7${crypto.randomUUID().slice(15)}`;

describe("agent rate limit warm start CPU", { retry: 2 }, () => {
  it("rebuilding a busy minute's window stays under 7 ms", async () => {
    const owner = `owner-${crypto.randomUUID().slice(0, 8)}`;
    const { workspaceId, projectId } = await createWorkspace(owner);
    const stub = workspaceStub(env, workspaceId);
    const agent: Actor = { userId: owner, via: "Claude Code" };
    const now = Date.now();
    const since = now - RATE_WINDOW_MS;
    const { times, calls } = await runInDurableObject(stub, (_i, state) => {
      const sql = state.storage.sql;
      const hash = "f".repeat(64);
      const created = JSON.stringify(Array.from({ length: 10 }, () => ({ issueId: crypto.randomUUID(), key: "WEB-1234" })));
      const insert = (id: string, result: string, at: number) =>
        sql.exec("INSERT INTO applied_tx (tx_id, project_id, sync_id, result, created_at) VALUES (?, ?, 1, ?, ?)", id, projectId, result, at);
      for (let i = 0; i < OLDER_TXS; i++) insert(v7At(since - 1 - i * 50), `{"created":[],"h":"${hash}","a":${JSON.stringify(agentKey(agent))}}`, 0);
      for (let i = 0; i < OTHER_TXS; i++) {
        const other: Actor = { userId: `someone-${i % 7}`, via: i % 2 === 0 ? null : "Other agent" };
        const result = other.via === null ? `{"created":${created},"h":"${hash}"}` : `{"created":${created},"h":"${hash}","a":${JSON.stringify(agentKey(other))}}`;
        insert(v7At(since + 1 + i * 39), result, 0);
      }
      for (let t = 0; t < AGENT_TXS; t++) {
        insert(v7At(since + 500 + t * 900), `{"created":${created},"h":"${hash}","a":${JSON.stringify(agentKey(agent))}${t % 6 === 0 ? ',"d":1' : ""}}`, 0);
      }
      const times: number[] = [];
      let calls = recentAgentCalls(sql, agent, since);
      for (let run = 0; run < RUNS + 1; run++) {
        const start = performance.now();
        calls = recentAgentCalls(sql, agent, since);
        if (run > 0) times.push(performance.now() - start);
      }
      return { times, calls };
    });
    expect(calls).toHaveLength(AGENT_TXS);
    expect(calls.filter((c) => c.kind === "delete")).toHaveLength(AGENT_TXS / 6);
    const sorted = [...times].sort((x, y) => x - y);
    const runs = `runs (ms): ${sorted.map((x) => x.toFixed(2)).join(", ")}`;
    expect(sorted.reduce((a, b) => a + b, 0), runs).toBeGreaterThan(0);
    expect(sorted[RUNS - 2], runs).toBeLessThanOrEqual(DESIGN_LINE_MS);
  });
});
