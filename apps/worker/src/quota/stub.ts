// The quota object's one stub accessor (Task 2.3). The single exception to decision 0004's rule 3 (only
// workspace/cross-project.ts gets Durable Object stubs): the quota object is per deployment, not per
// workspace or project, so a project split never moves it. eslint.config.js exempts this file alone.
import type { Env } from "../env";
import type { QuotaObject } from "./object";

/** The deployment's one quota object. */
export const QUOTA_OBJECT_NAME = "quota";

export function quotaStub(env: Pick<Env, "QUOTA">): DurableObjectStub<QuotaObject> {
  return env.QUOTA.getByName(QUOTA_OBJECT_NAME);
}
