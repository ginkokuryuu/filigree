// Loads a generated seed workspace into a running Filigree Worker through its dev endpoints (Task 1.8):
//   DEV_ENDPOINTS_KEY=<key> pnpm seed:load --url <origin> --preset <name> --slug <slug>
// Generates the preset locally, posts `seed/workspace`, then (unless the slug already existed) posts
// the rows table by table, one batch per request. Prints `{ workspaceId, ownerUserId }` as JSON.
// Comments and activity are skipped until their tables exist.
import { parseArgs } from "node:util";
import { generateWorkspace, PRESETS, type SeedOptions } from "./generate.ts";

/** At most 100 rows per request (decision 0002: 100 issues ≈ 5 ms object CPU, 600 rows written). */
const BATCH = 100;

const { values } = parseArgs({
  options: {
    url: { type: "string" },
    preset: { type: "string" },
    slug: { type: "string" },
  },
});

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

if (!values.url || !values.preset || !values.slug) {
  fail("Usage: DEV_ENDPOINTS_KEY=<key> pnpm seed:load --url <origin> --preset <name> --slug <slug>");
}
const preset = (PRESETS as Record<string, SeedOptions | undefined>)[values.preset];
if (!preset) fail(`Unknown preset "${values.preset}". Available: ${Object.keys(PRESETS).join(", ")}`);
const devKey = process.env.DEV_ENDPOINTS_KEY;
if (!devKey) fail("DEV_ENDPOINTS_KEY is not set");

const origin = new URL(values.url).origin;

async function post<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${origin}/api/dev/${path}`, {
    method: "POST",
    headers: { origin, "content-type": "application/json", "x-filigree-dev-key": devKey! },
    body: JSON.stringify(body),
  });
  if (!res.ok) fail(`POST /api/dev/${path} → ${res.status} ${await res.text()}`);
  return (await res.json()) as T;
}

const data = generateWorkspace(preset);
const seedProject = data.projects[0];
if (!seedProject) fail(`preset "${values.preset}" has no projects`);

const ws = await post<{ workspaceId: string; ownerUserId: string; projectId: string; created: boolean }>(
  "seed/workspace",
  { slug: values.slug, members: data.members, firstProject: { key: seedProject.key, name: seedProject.name } },
);

if (ws.created) {
  // The seed's first project becomes the one `init` made.
  const projectId = (id: string) => (id === seedProject.id ? ws.projectId : id);
  const tables: [string, Record<string, unknown>[]][] = [
    ["members", data.members],
    ["projects", data.projects.map((p) => ({ ...p, id: projectId(p.id) }))],
    ["workflow_states", data.workflowStates.map((s) => ({ ...s, project_id: projectId(s.project_id) }))],
    ["issues", data.issues.map((i) => ({ ...i, project_id: projectId(i.project_id) }))],
  ];
  for (const [table, rows] of tables) {
    for (let i = 0; i < rows.length; i += BATCH) {
      await post("seed/rows", { workspaceId: ws.workspaceId, table, rows: rows.slice(i, i + BATCH) });
    }
    console.error(`${table}: ${rows.length}`);
  }
}

console.log(JSON.stringify({ workspaceId: ws.workspaceId, ownerUserId: ws.ownerUserId }));
