// Plan-dependent limits (Global Constraints, Task 4.3, decision 0009).
// Everything works on the Workers Free plan by default; a Paid account sets `PLAN = "paid"` as a dashboard
// variable (never in wrangler.jsonc) and gets higher per-object headroom.

export type Plan = "free" | "paid";

export interface PlanLimits {
  /** Per-Durable-Object SQLite storage limit (Free 1 GiB, Paid 10 GiB). */
  objectStorageBytes: number;
  /** Issue count in the workspace object above which new projects get their own `ProjectObject` (decision 0009). */
  newProjectObjectIssues: number;
  /** Storage size in the workspace object above which new projects get their own `ProjectObject` (decision 0009). */
  newProjectObjectBytes: number;
}

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;

const LIMITS: Record<Plan, PlanLimits> = {
  free: {
    objectStorageBytes: 1 * GiB,
    newProjectObjectIssues: 5_000,
    newProjectObjectBytes: 50 * MiB,
  },
  paid: {
    objectStorageBytes: 10 * GiB,
    newProjectObjectIssues: 25_000,
    newProjectObjectBytes: 250 * MiB,
  },
};

/** Resolves `PLAN` env var: `"paid"` gets Paid limits; missing or anything else defaults to `"free"`. */
export function resolvePlan(raw?: string): Plan {
  return raw?.trim().toLowerCase() === "paid" ? "paid" : "free";
}

/** Limits for `plan` (or a raw `PLAN` env string; missing/unknown defaults to `"free"`). */
export function planLimits(plan?: string): PlanLimits {
  return LIMITS[resolvePlan(plan)];
}
