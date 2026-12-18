// Loads a generated seed workspace into a running Filigree Worker through its dev endpoints (Task 1.8):
//   DEV_ENDPOINTS_KEY=<key> pnpm seed:load --url <origin> --preset <name> --slug <slug>
//     [--tables <t1,t2,…>] [--comments-per-issue <n>] [--activity-per-issue <n>]
// Generates the preset locally and posts `seed/workspace`. A new workspace then gets the rows of
// `--tables` (default: members, projects, workflow_states, issues, labels, issue_labels), table by table, one batch per request.
// An existing one (the slug already taken) gets only the tables `--tables` names: a top-up, such as
// comments for the staging `loadtest` workspace (Task 2.1), against the same generated issue ids.
// `--comments-per-issue` and `--activity-per-issue` keep at most that many of each issue's rows, so a
// top-up fits the Free plan's 100,000 rows written a day (a comment writes 2 rows: the row and its
// index; an activity row 1). Prints `{ workspaceId, ownerUserId, memberUserId, issues }` as JSON.
import { parseArgs } from "node:util";
import { generateWorkspace, PRESETS, type SeedData, type SeedOptions } from "./generate.ts";

/**
 * Rows per request: `SEED_ISSUE_ROWS_MAX` (25) issues, `SEED_ROWS_MAX` (100) of anything else, the server's caps
 * (apps/worker/src/workspace/dev-seed.ts). Since Task 3.4 an issue writes 7 rows (6 plus its FTS5 document):
 * 25 issues measured 4-6 ms of object CPU (8th of 9: 5-6 ms) and write 175 rows; 100 issues took 21-28 ms.
 */
const batchOf = (table: string): number => (table === "issues" ? 25 : 100);

/** The dev seed's tables, in load order (`seedRowSchemas` in the worker's dev-seed.ts). */
const TABLES = ["members", "projects", "workflow_states", "issues", "labels", "issue_labels", "comments", "activity"] as const;
type Table = (typeof TABLES)[number];
/**
 * What a new workspace gets without `--tables`: comments and activity of a large preset are far over a day's
 * rows. Labels are few; a preset without them (every one but `perf`) sends none.
 */
const DEFAULT_TABLES: readonly Table[] = ["members", "projects", "workflow_states", "issues", "labels", "issue_labels"];

const { values } = parseArgs({
  options: {
    url: { type: "string" },
    preset: { type: "string" },
    slug: { type: "string" },
    tables: { type: "string" },
    "comments-per-issue": { type: "string" },
    "activity-per-issue": { type: "string" },
    recent: { type: "boolean", default: false },
  },
});

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

if (!values.url || !values.preset || !values.slug) {
  fail(
    "Usage: DEV_ENDPOINTS_KEY=<key> pnpm seed:load --url <origin> --preset <name> --slug <slug> " +
      "[--tables <t1,t2,…>] [--comments-per-issue <n>] [--activity-per-issue <n>]",
  );
}
const preset = (PRESETS as Record<string, SeedOptions | undefined>)[values.preset];
if (!preset) fail(`Unknown preset "${values.preset}". Available: ${Object.keys(PRESETS).join(", ")}`);
const devKey = process.env.DEV_ENDPOINTS_KEY;
if (!devKey) fail("DEV_ENDPOINTS_KEY is not set");

let named: Table[] | null = null;
if (values.tables !== undefined) {
  const list = values.tables.split(",").map((t) => t.trim()).filter((t) => t !== "");
  const unknown = list.filter((t) => !(TABLES as readonly string[]).includes(t));
  if (unknown.length > 0 || list.length === 0) fail(`--tables takes a list of: ${TABLES.join(", ")}`);
  named = TABLES.filter((t) => list.includes(t)); // load order
}

function perIssue(flag: "comments-per-issue" | "activity-per-issue"): number {
  const raw = values[flag];
  if (raw === undefined) return Infinity;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) fail(`--${flag} must be a whole number, got "${raw}"`);
  return n;
}
const commentsPerIssue = perIssue("comments-per-issue");
const activityPerIssue = perIssue("activity-per-issue");

/** At most `max` rows per issue, the first ones generated. */
function capPerIssue<T extends { issue_id: string }>(rows: readonly T[], max: number): T[] {
  if (max === Infinity) return [...rows];
  const seen = new Map<string, number>();
  return rows.filter((row) => {
    const n = seen.get(row.issue_id) ?? 0;
    seen.set(row.issue_id, n + 1);
    return n < max;
  });
}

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

const data: SeedData = generateWorkspace(preset);
if (values.recent) {
  // Keep every seeded issue within the last 150 days so partial sync's 180-day active window (Task 4.1)
  // includes all of them (used by the `perf` e2e seed, which benchmarks 10,000 active issues).
  const DAY = 86_400_000;
  const now = Date.now();
  const minT = Math.min(...data.issues.map((i) => i.created_at));
  const maxT = Math.max(...data.issues.map((i) => i.updated_at));
  const span = Math.max(1, maxT - minT);
  const targetStart = now - 150 * DAY;
  const targetSpan = 149 * DAY;
  const mapTime = (t: number) => Math.round(targetStart + ((t - minT) / span) * targetSpan);
  for (const i of data.issues) {
    i.created_at = mapTime(i.created_at);
    i.updated_at = mapTime(i.updated_at);
  }
  for (const c of data.comments) {
    c.created_at = mapTime(c.created_at);
    c.updated_at = mapTime(c.updated_at);
  }
  for (const a of data.activity) {
    a.created_at = mapTime(a.created_at);
  }
}
const seedProject = data.projects[0];
if (!seedProject) fail(`preset "${values.preset}" has no projects`);

const ws = await post<{ workspaceId: string; ownerUserId: string; projectId: string; created: boolean }>(
  "seed/workspace",
  { slug: values.slug, members: data.members, firstProject: { key: seedProject.key, name: seedProject.name } },
);

const tables = named ?? (ws.created ? DEFAULT_TABLES : []);
if (!ws.created && tables.length > 0) console.error(`${values.slug} exists: topping up ${tables.join(", ")}`);

// The seed's first project is the one `init` made.
const projectId = (id: string) => (id === seedProject.id ? ws.projectId : id);
const rowsOf: Record<Table, () => Record<string, unknown>[]> = {
  members: () => data.members,
  projects: () => data.projects.map((p) => ({ ...p, id: projectId(p.id) })),
  workflow_states: () => data.workflowStates.map((s) => ({ ...s, project_id: projectId(s.project_id) })),
  issues: () => data.issues.map((i) => ({ ...i, project_id: projectId(i.project_id) })),
  labels: () => data.labels,
  issue_labels: () => data.issueLabels.map((l) => ({ ...l, project_id: projectId(l.project_id) })),
  comments: () => capPerIssue(data.comments, commentsPerIssue).map((c) => ({ ...c, project_id: projectId(c.project_id) })),
  activity: () => capPerIssue(data.activity, activityPerIssue).map((a) => ({ ...a, project_id: projectId(a.project_id) })),
};
for (const table of tables) {
  const rows = rowsOf[table]();
  const batch = batchOf(table);
  for (let i = 0; i < rows.length; i += batch) {
    await post("seed/rows", { workspaceId: ws.workspaceId, table, rows: rows.slice(i, i + batch) });
  }
  console.error(`${table}: ${rows.length}`);
}

// `memberUserId`: the first seeded member whose role is `member` (the e2e tests sign in as them); `issues` the
// issues the preset holds.
const member = data.members.find((m) => m.role === "member");
console.log(
  JSON.stringify({ workspaceId: ws.workspaceId, ownerUserId: ws.ownerUserId, memberUserId: member?.user_id ?? null, issues: data.issues.length }),
);
