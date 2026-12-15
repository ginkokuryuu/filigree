import { describe, expect, it } from "vitest";
import { AGENT_KV_WRITES_PER_DAY, canRevoke, countedRpc, emptyCache, grantOf, parseCache, planAgent, spend, spentMarker, spentToday, type AgentCache } from "./mcp-agent.ts";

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
    expect(planAgent(ready({ day: "2026-12-15", kvWrites: 9, accessExpiresAt: NOW }), NOW, "w1")).toMatchObject({ skip: expect.stringMatching(/KV budget is spent/) });
    // The next UTC day starts from 0.
    expect(planAgent(ready({ day: "2026-12-14", kvWrites: 10, accessExpiresAt: NOW }), NOW, "w1")).toEqual({ steps: ["refresh"] });
  });

  it("treats a corrupt cache as empty", () => {
    expect(parseCache("not json")).toEqual(emptyCache());
    expect(parseCache(null)).toEqual(emptyCache());
    expect(parseCache(JSON.stringify({ clientId: 3, kvWrites: -1 }))).toEqual(emptyCache());
  });
});

describe("the scripted agent's invocation counts (fix round 2)", () => {
  const tally = () => {
    const counts = new Map<string, number>();
    return { counts, count: (route: string) => counts.set(route, (counts.get(route) ?? 0) + 1) };
  };
  const json = (body: unknown, status = 200) => () => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } }));
  const tool = (isError: boolean) => json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: isError ? "index_building: …" : "{}" }], isError } });

  it("counts a call's object invocations only when the tool answered", async () => {
    const t = tally();
    await countedRpc(tool(false), t.count, "POST /mcp", ["rpc lookup", "rpc submit"]);
    expect(Object.fromEntries(t.counts)).toEqual({ "POST /mcp": 1, "rpc lookup": 1, "rpc submit": 1 });
  });

  it("a failed call leaves the object counts unchanged", async () => {
    const t = tally();
    // A 401 from the provider, a 5xx, a JSON-RPC error and a tool error: the Worker ran, the tool may not have.
    expect((await countedRpc(json({ error: "invalid_token" }, 401), t.count, "POST /mcp", ["rpc search"])).status).toBe(401);
    await countedRpc(json({ error: "internal" }, 500), t.count, "POST /mcp", ["rpc search"]);
    await countedRpc(json({ jsonrpc: "2.0", id: 1, error: { code: -32602, message: "bad" } }), t.count, "POST /mcp", ["rpc search"]);
    await countedRpc(tool(true), t.count, "POST /mcp", ["rpc search"]);
    expect(Object.fromEntries(t.counts)).toEqual({ "POST /mcp": 4 });
    // A request that never reached the Worker counts nothing at all.
    await expect(countedRpc(() => Promise.reject(new TypeError("fetch failed")), t.count, "POST /mcp", ["rpc search"])).rejects.toThrow("fetch failed");
    expect(Object.fromEntries(t.counts)).toEqual({ "POST /mcp": 4 });
  });
});

describe("the scripted agent fails closed (fix round 1)", () => {
  it("a lost or undecryptable cache counts the day as spent", () => {
    // CI writes this shape when the decrypt fails, and saves it before the load, so a failed final save leaves it newest.
    const marker = parseCache(JSON.stringify(spentMarker(NOW)));
    expect(planAgent(marker, NOW, "w1")).toMatchObject({ skip: expect.stringMatching(/KV budget is spent/) });
    expect(canRevoke(marker, NOW)).toBe(false);
    // The next UTC day starts afresh.
    expect(planAgent(marker, NOW + 24 * HOUR, "w1")).toEqual({ steps: ["register", "authorize"] });
  });

  it("counts a revoke's list and deletes, and finds the grant in an access token", () => {
    const c = ready();
    expect(canRevoke(c, NOW)).toBe(true);
    spend(c, NOW, "authorize");
    spend(c, NOW, "revoke");
    expect([c.kvWrites, c.kvLists, c.kvDeletes]).toEqual([3, 2, 3]);
    spend(c, NOW, "revoke");
    spend(c, NOW, "revoke");
    expect(canRevoke(c, NOW)).toBe(false); // 9 deletes: a fourth revoke would pass 10
    expect(grantOf("user-1:AbCd_123-xyzXYZ00:secret")).toBe("AbCd_123-xyzXYZ00");
    expect(grantOf("not a token")).toBeNull();
  });
});
