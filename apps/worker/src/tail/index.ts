// Tail Worker (Task 1.9), deployed from wrangler.tail.jsonc and attached to staging only (`tail_consumers`
// under `env.staging` in wrangler.jsonc). It receives every trace item of the staging Worker and its
// workspace objects and writes Analytics Engine points for scripts/check-cpu-budget.ts (see trace.ts).
// It stores no URL, header, cookie, IP or log text beyond the route label, transaction id and cold/warm flag.
import { dataPoints } from "./trace";

export interface TailEnv {
  CPU: AnalyticsEngineDataset;
}

export default {
  tail(events: TraceItem[], env: TailEnv): void {
    for (const item of events) {
      // One item that cannot be written must not drop the rest of the batch (an over-budget point among them).
      try {
        for (const point of dataPoints(item)) env.CPU.writeDataPoint(point);
      } catch (e) {
        console.error("tail: could not write a point", e);
      }
    }
  },
} satisfies ExportedHandler<TailEnv>;
