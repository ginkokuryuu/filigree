// Loads the `perf` seed preset (Task 2.5: 10,000 issues in one project, a few labels, no comments and no
// activity) into the e2e server once per run, through the dev endpoints, under a fresh slug. The list,
// board and display specs (and Task 2.8's) open it as its owner or one of its members (`perfSeed()` in
// fixtures.ts). Runs after Playwright has started the web server.
//
// First it resets the local deployment's daily quota counters (POST /api/dev/quota/reset-daily): the local state
// persists across runs, and repeated runs would otherwise spend the UTC day's upload cap (and, since Task 3.9,
// its client registration cap), failing the attachment specs and blocking the perf gate until midnight UTC. Then it
// deletes the perf workspaces earlier runs left that are over an hour old (POST /api/dev/workspaces/prune, local only).
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { BASE_URL, PERF_SEED_ENV, type PerfSeed } from "./fixtures";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

/** Sets the local quota object's daily counters back to 0 (a dev endpoint, behind the dev key). */
async function resetDailyQuotas(): Promise<void> {
  const origin = new URL(BASE_URL).origin;
  const res = await fetch(`${origin}/api/dev/quota/reset-daily`, {
    method: "POST",
    headers: { origin, "content-type": "application/json", "x-filigree-dev-key": process.env.DEV_ENDPOINTS_KEY ?? "" },
    body: "{}",
  });
  if (!res.ok) throw new Error(`resetting the local quotas failed: ${res.status} ${await res.text()}`);
}

/** The perf workspaces earlier runs left are dropped once they are this old (a run still going keeps its own). */
const PERF_KEEP_MS = 60 * 60 * 1000;

/**
 * Deletes the perf workspaces earlier runs left in the local D1 (a dev endpoint, local only, a batch a request).
 * Each run seeds a new one under the same owner, and the owner's `/api/me` lists at most 200 workspaces.
 */
async function pruneOldPerfWorkspaces(): Promise<number> {
  const origin = new URL(BASE_URL).origin;
  let deleted = 0;
  for (;;) {
    const res = await fetch(`${origin}/api/dev/workspaces/prune`, {
      method: "POST",
      headers: { origin, "content-type": "application/json", "x-filigree-dev-key": process.env.DEV_ENDPOINTS_KEY ?? "" },
      body: JSON.stringify({ slugPrefix: "perf-", olderThanMs: PERF_KEEP_MS }),
    });
    if (!res.ok) throw new Error(`pruning the old perf workspaces failed: ${res.status} ${await res.text()}`);
    const page = (await res.json()) as { deleted: number; more: boolean };
    deleted += page.deleted;
    if (!page.more) return deleted;
  }
}

export default async function globalSetup(): Promise<void> {
  await resetDailyQuotas();
  const pruned = await pruneOldPerfWorkspaces();
  if (pruned > 0) console.error(`perf seed: deleted ${pruned} perf workspaces left by earlier runs`);
  const slug = `perf-${randomUUID().slice(0, 8)}`;
  const started = Date.now();
  const out = execFileSync(process.execPath, ["tools/seed/src/load.ts", "--url", BASE_URL, "--preset", "perf", "--slug", slug, "--recent"], {
    cwd: repoRoot,
    env: process.env,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  });
  const loaded = JSON.parse(out.trim().split("\n").at(-1)!) as {
    workspaceId: string;
    ownerUserId: string;
    memberUserId: string | null;
    issues: number;
  };
  if (loaded.memberUserId === null) throw new Error("the perf preset has no member");
  // The preset's one project is the one the workspace was created with: WEB.
  const seed: PerfSeed = { slug, ...loaded, memberUserId: loaded.memberUserId, projectKey: "WEB" };
  process.env[PERF_SEED_ENV] = JSON.stringify(seed);
  console.error(`perf seed: ${slug}, ${seed.issues} issues, loaded in ${Math.round((Date.now() - started) / 1000)} s`);
}
