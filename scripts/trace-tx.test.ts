import { describe, expect, it } from "vitest";
import { LOGS_PERMISSION, parseOptions, traceTx, type TraceOptions } from "./trace-tx.ts";

const TX = "0190f000-0000-7000-8000-00000000000a";
const env = { CLOUDFLARE_API_TOKEN: "t", CLOUDFLARE_ACCOUNT_ID: "a" };
const opts = (over: Partial<TraceOptions> = {}): TraceOptions => {
  const parsed = parseOptions([TX, "--dataset", "filigree_staging_metrics"], env, Date.UTC(2026, 11, 14));
  if (typeof parsed === "string") throw new Error(parsed);
  return { ...parsed, apiBase: "https://api.test", ...over };
};

/** A fake SQL API: answers each query by the dataset it reads. */
function fakeApi(answer: (query: string) => { status: number; body: unknown }) {
  const queries: string[] = [];
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    const query = String(init.body);
    queries.push(query);
    const { status, body } = answer(query);
    return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return { fetchImpl, queries };
}

describe("trace-tx", () => {
  it("without Workers Observability Read, names the permission and still reads Analytics Engine", async () => {
    const { fetchImpl, queries } = fakeApi((q) =>
      q.includes("logs.workersLogs")
        ? { status: 403, body: "Authorization error" }
        : { status: 200, body: { data: [{ timestamp: "2026-12-13 10:00:00", route: "/w/$slug/issues", release: "abc", message: `local store write failed (outbox, tx ${TX}): QuotaExceededError` }] } },
    );
    const { lines, ok } = await traceTx(opts(), fetchImpl);
    expect(ok).toBe(false);
    expect(lines.join("\n")).toContain(`lacks the ${LOGS_PERMISSION} permission`);
    expect(lines.join("\n")).toContain("QuotaExceededError");
    expect(queries.at(-1)).toContain("events.analyticsEngine.filigree_staging_metrics");
    // Time bounds are ISO strings; ORDER BY always has a LIMIT.
    expect(queries.at(-1)).toContain("timestamp >= '2026-12-07T00:00:00.000Z'");
    for (const q of queries) if (q.includes("ORDER BY")) expect(q).toMatch(/LIMIT \d+/);
  });

  it("with the permission, prints the invocations whose lines name the transaction", async () => {
    const { fetchImpl, queries } = fakeApi((q) => {
      if (q.startsWith("SELECT requestId")) return { status: 200, body: { data: [{ requestId: "req-1" }, { requestId: "req-1" }] } };
      if (q.includes("logs.workersLogs"))
        return {
          status: 200,
          body: {
            data: [
              { timestamp: "t1", scriptName: "filigree", requestId: "req-1", logType: "invocation", cpuTimeMs: 3, wallTimeMs: 9, httpStatus: 101, message: "" },
              { timestamp: "t2", scriptName: "filigree", requestId: "req-1", logType: "custom", level: "error", message: `filigree: broadcasting a commit failed (tx ${TX})` },
            ],
          },
        };
      return { status: 200, body: { data: [] } };
    });
    const { lines, ok } = await traceTx(opts(), fetchImpl);
    expect(ok).toBe(true);
    expect(queries[1]).toContain("requestId IN ('req-1')");
    expect(lines.some((l) => l.includes("cpu 3 ms, wall 9 ms"))).toBe(true);
    expect(lines.some((l) => l.includes("broadcasting a commit failed"))).toBe(true);
    expect(lines.some((l) => l.startsWith("no client error names"))).toBe(true);
  });

  it("refuses an id that could break out of the SQL", () => {
    expect(parseOptions(["x' OR 1=1 --"], env)).toMatch(/not a transaction id/);
    expect(parseOptions([TX], {})).toMatch(/must be set/);
    expect(parseOptions([TX, "--dataset", "a;b"], env)).toMatch(/bad dataset/);
    expect(parseOptions([TX, "--since", "yesterday"], env)).toMatch(/ISO/);
  });
});
