// Loads the `perf` seed preset (Task 2.5: 10,000 issues in one project, a few labels, no comments and no
// activity) into the e2e server once per run, through the dev endpoints, under a fresh slug. The list,
// board and display specs (and Task 2.8's) open it as its owner or one of its members (`perfSeed()` in
// fixtures.ts). Runs after Playwright has started the web server.
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { BASE_URL, PERF_SEED_ENV, type PerfSeed } from "./fixtures";

const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

export default function globalSetup(): void {
  const slug = `perf-${randomUUID().slice(0, 8)}`;
  const started = Date.now();
  const out = execFileSync(process.execPath, ["tools/seed/src/load.ts", "--url", BASE_URL, "--preset", "perf", "--slug", slug], {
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
