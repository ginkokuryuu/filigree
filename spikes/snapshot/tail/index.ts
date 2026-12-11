// Tail Worker for Spike 0.7: one Analytics Engine point per trace item of `filigree-spike-snapshot`.
// blobs: [rid, role, event, outcome, executionModel, label], doubles: [cpuTime, wallTime, eventTimestamp],
// indexes: [runId]. scripts/aeparse.ts reads them back through the Analytics Engine SQL API.
// The rid and role come from the `SPIKE {...}` log line each invocation of the spike Worker prints.
interface TailEnv {
  SPIKE_AE: AnalyticsEngineDataset;
}

type Item = TraceItem & { cpuTime?: number; wallTime?: number; executionModel?: string };

function eventName(e: Item["event"]): string {
  if (!e) return "none";
  if ("request" in e) return `fetch ${new URL(e.request.url).pathname}`;
  if ("rpcMethod" in e) return `rpc ${(e as { rpcMethod: string }).rpcMethod}`;
  if ("getWebSocketEvent" in e) return `ws ${(e as { getWebSocketEvent: { webSocketEventType: string } }).getWebSocketEvent.webSocketEventType}`;
  return `other ${Object.keys(e).join("+")}`;
}

export default {
  async tail(events: TraceItem[], env: TailEnv): Promise<void> {
    for (const raw of events) {
      const ev = raw as Item;
      let rid = "";
      let role = "";
      let label = "";
      for (const log of ev.logs) {
        const m = (log.message as unknown[])[0];
        if (typeof m !== "string" || !m.startsWith("SPIKE ")) continue;
        const o = JSON.parse(m.slice(6)) as Record<string, unknown>;
        if (!rid && typeof o.rid === "string") rid = o.rid;
        if (!label && typeof o.label === "string") label = o.label;
        if (!role && typeof o.role === "string" && !o.role.endsWith("-done")) role = o.role;
      }
      env.SPIKE_AE.writeDataPoint({
        blobs: [rid, role, eventName(ev.event), ev.outcome, ev.executionModel ?? "", label],
        doubles: [ev.cpuTime ?? -1, ev.wallTime ?? -1, ev.eventTimestamp ?? 0],
        indexes: [rid.split("-")[0] ?? ""],
      });
    }
  },
} satisfies ExportedHandler<TailEnv>;
