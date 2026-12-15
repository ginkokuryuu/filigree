import { describe, expect, it } from "vitest";
import { AGENT_KV_WRITES_PER_DAY, emptyCache, parseCache, planAgent, spend, spentToday, type AgentCache } from "./mcp-agent.ts";

const NOW = Date.UTC(2026, 11, 15, 12, 0, 0);
const HOUR = 3_600_000;
const ready = (over: Partial<AgentCache> = {}): AgentCache => ({
  ...emptyCache(),
  clientId: "c1",
  workspaceId: "w1",
  registeredAt: NOW - 10 * 24 * HOUR,
  accessToken: "a",
  accessExpiresAt: NOW + HOUR,
  refreshToken: "r",
  refreshExpiresAt: NOW + 20 * 24 * HOUR,
  ...over,
});

/** Runs the plan of a day's pushes, each an hour apart, spending as it goes; returns each push's plan. */
function day(cache: AgentCache, pushes: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < pushes; i++) {
    const now = NOW + i * HOUR + 1;
    const plan = planAgent(cache, now, "w1");
    if ("skip" in plan) {
      out.push("skip");
      continue;
    }
    for (const step of plan.steps) {
      spend(cache, now, step);
      if (step !== "register") Object.assign(cache, { clientId: "c1", workspaceId: "w1", registeredAt: cache.registeredAt ?? now, accessToken: "a", accessExpiresAt: now + HOUR - 1, refreshToken: "r", refreshExpiresAt: now + 30 * 24 * HOUR });
    }
    out.push(plan.steps.join("+") || "cached");
  }
  return out;
}

describe("the scripted agent's KV budget (Task 3.10)", () => {
  it("never spends more than 10 KV writes a UTC day", () => {
    // An empty cache: register and authorize (4), then refreshes at 2 while they fit (3), then skips.
    const fresh = emptyCache();
    expect(day(fresh, 8)).toEqual(["register+authorize", "refresh", "refresh", "refresh", "skip", "skip", "skip", "skip"]);
    expect(spentToday(fresh, NOW + 7 * HOUR)).toBe(AGENT_KV_WRITES_PER_DAY);
    // An ordinary day: 4 refreshes.
    const warm = ready({ accessExpiresAt: NOW - 1 });
    expect(day(warm, 6)).toEqual(["refresh", "refresh", "refresh", "refresh", "skip", "skip"]);
  });

  it("uses a valid access token without spending, and re-authorizes when the refresh token has expired", () => {
    expect(planAgent(ready(), NOW, "w1")).toEqual({ steps: [] });
    expect(planAgent(ready({ accessExpiresAt: NOW - 1, refreshExpiresAt: NOW - 1 }), NOW, "w1")).toEqual({ steps: ["authorize"] });
    expect(planAgent(ready({ registeredAt: NOW - 91 * 24 * HOUR }), NOW, "w1")).toEqual({ steps: ["register", "authorize"] });
    expect(planAgent(ready(), NOW, "another workspace")).toEqual({ steps: ["authorize"] });
    // A spent day still uses a valid token.
    expect(planAgent(ready({ day: "2026-12-15", kvWrites: 10 }), NOW, "w1")).toEqual({ steps: [] });
    expect(planAgent(ready({ day: "2026-12-15", kvWrites: 9, accessExpiresAt: NOW }), NOW, "w1")).toMatchObject({ skip: expect.stringMatching(/KV writes are spent/) });
    // The next UTC day starts from 0.
    expect(planAgent(ready({ day: "2026-12-14", kvWrites: 10, accessExpiresAt: NOW }), NOW, "w1")).toEqual({ steps: ["refresh"] });
  });

  it("treats a corrupt cache as empty", () => {
    expect(parseCache("not json")).toEqual(emptyCache());
    expect(parseCache(null)).toEqual(emptyCache());
    expect(parseCache(JSON.stringify({ clientId: 3, kvWrites: -1 }))).toEqual(emptyCache());
  });
});
