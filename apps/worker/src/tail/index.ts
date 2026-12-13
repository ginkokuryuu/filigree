// Tail Worker (Task 1.9), deployed from wrangler.tail.jsonc and attached to staging only (`tail_consumers`
// under `env.staging` in wrangler.jsonc). It receives every trace item of the staging Worker and its
// workspace objects and writes Analytics Engine points for scripts/check-cpu-budget.ts (see trace.ts).
// It stores no URL, header, cookie, IP or log text beyond the route label and transaction id.
import { dataPoints } from "./trace";

export interface TailEnv {
  CPU: AnalyticsEngineDataset;
}

export default {
  tail(events: TraceItem[], env: TailEnv): void {
    for (const item of events) {
      for (const point of dataPoints(item)) env.CPU.writeDataPoint(point);
    }
  },
} satisfies ExportedHandler<TailEnv>;
