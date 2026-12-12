// Tail Worker for Spike 0.10: one row in the spike D1's `cpu_trace` per trace item of `filigree-staging`
// (attached through `tail_consumers` in wrangler.jsonc). Stores the path only, never the query string
// (OAuth code and state), headers other than x-spike-run, cookies or IPs. Deleted when the spike ends.
// iso / iso_n / variant come from the `SPIKE {...}` line src/index.ts logs on every invocation.
interface TailEnv {
  DB: D1Database;
}

type Item = TraceItem & { cpuTime?: number; wallTime?: number };

export default {
  async tail(events: TraceItem[], env: TailEnv): Promise<void> {
    const rows = [];
    for (const raw of events) {
      const ev = raw as Item;
      const e = ev.event as TraceItemFetchEventInfo | null;
      const req = e && "request" in e ? e.request : null;
      const path = req ? new URL(req.url).pathname : `other:${e ? Object.keys(e).join("+") : "none"}`;
      let mark: { iso?: string; n?: number; variant?: string } = {};
      for (const log of ev.logs) {
        const m = (log.message as unknown[])[0];
        if (typeof m === "string" && m.startsWith("SPIKE ")) mark = JSON.parse(m.slice(6)) as typeof mark;
      }
      rows.push(
        env.DB.prepare(
          "INSERT INTO cpu_trace (ts, version, method, path, status, outcome, cpu_ms, wall_ms, run, iso, iso_n, variant) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        ).bind(
          ev.eventTimestamp ?? Date.now(),
          ev.scriptVersion?.id ?? null,
          req?.method ?? null,
          path,
          e && "response" in e ? (e.response?.status ?? null) : null,
          ev.outcome,
          ev.cpuTime ?? null,
          ev.wallTime ?? null,
          req?.headers["x-spike-run"] ?? null,
          mark.iso ?? null,
          mark.n ?? null,
          mark.variant ?? null,
        ),
      );
    }
    if (rows.length) await env.DB.batch(rows);
  },
} satisfies ExportedHandler<TailEnv>;
