// Measures the invite routes' CPU on a deployed Worker (task invite-cpu), for a controller to run by hand:
//   DEV_ENDPOINTS_KEY=<key> node scripts/measure-invite.ts --url <origin> --workspace <workspaceId> --user <ownerUserId> [--runs <n>]
// The workspace and owner are load-staging.ts's (the persistent `loadtest` workspace). Sessions come from
// `POST /api/dev/session`: the owner's, and the invitee's (`INVITEE`, a fixed dev user, created if missing).
//
// Setup, before the window: both sessions, and the invitee taken out of the workspace if a failed run left them
// in it. Then, inside the window, `--runs` times (default 5): the owner creates a single-use viewer link
// (`POST /api/w/:workspaceId/invites`), the invitee accepts it (`POST /api/invites/:token/accept`), and the owner
// removes the invitee again (`DELETE /api/w/:workspaceId/members/:userId`), so every accept takes the new-member
// path and the workspace does not grow. Each request starts `GAP_MS` after the previous one ended, so each
// invocation can be told apart by its time alone. After the window, again `GAP_MS` later, both sessions sign out.
//
// Prints on stdout `{"since":"<iso>","until":"<iso>","steps":[{"run","step","route","start","end","status"},…]}`.
// Progress goes to stderr. It reads no metrics itself.
//
// How to read the result (the Workers Logs dataset needs a token permission the staging token lacks; the SQL
// API's `events.workersInvocations` works with Account Analytics Read and has per-invocation CPU in µs, but no
// URL): drive nothing else at staging during the window (no CI run, no browser), then query
//   POST https://api.cloudflare.com/client/v4/accounts/<account id>/analytics/sql
// with a statement such as
//   SELECT * FROM events.workersInvocations
//   WHERE scriptName = 'filigree-staging' AND <time column> >= '<since>' AND <time column> <= '<until>'
//   ORDER BY <time column>
// (confirm the time column and the other names first with
//   GET …/accounts/<account id>/analytics/sql/introspection?dataset_name=events.workersInvocations&include_columns=true).
// The Worker invocations come in the order of `steps`, one per step: [create, accept, remove] × runs, each at
// least `GAP_MS` apart. The workspace object's invocations (`rpc memberRole` for a create, `rpc addMember` for an
// accept, `rpc checkRemoval` and `rpc submit` for a removal) may be in that dataset too, told apart by their
// invocation type; if so they fall between their step's `start` and `end`. For each accept read `cpuTimeUs`
// (µs, the invocation's CPU without isolate startup) and `startupCpuTimeUs` (non-zero only on an isolate's first
// invocation: a cold start, whose `cpuTimeUs` still counts against the limit). The goal: every warm accept at or
// under 5,000 µs, and none at or over 10,000 µs (the Free plan's limit). The first accept of a run is usually the
// route's first run in its isolate (an accept is rare in real use); the later ones show the warm path.
//
// Rows written per run: in D1 the link, its use and the membership row, then the membership delete (4); in the
// object the member and its change, then `member.remove`'s 3 (5). Each run leaves one used-up link in D1 `invites`.
import { parseArgs } from "node:util";

const INVITEE = "measure-invitee";
const GAP_MS = 5_000;
const SESSION_COOKIE = "__Host-filigree_session";
/** An invite token as the link carries it (32 random bytes, base64url). */
const INVITE_TOKEN = /^[A-Za-z0-9_-]{43}$/;
/** The route marks of the three steps (apps/worker/src/tail/trace.ts labels). */
const ROUTE = {
  create: "POST /api/w/:workspaceId/invites",
  accept: "POST /api/invites/:token/accept",
  remove: "DELETE /api/w/:workspaceId/members/:userId",
} as const;
type Step = keyof typeof ROUTE;

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

const { values } = parseArgs({
  options: {
    url: { type: "string" },
    workspace: { type: "string" },
    user: { type: "string" },
    runs: { type: "string", default: "5" },
  },
});
const usage = "Usage: DEV_ENDPOINTS_KEY=<key> node scripts/measure-invite.ts --url <origin> --workspace <workspaceId> --user <ownerUserId> [--runs <n>]";
if (!values.url || !values.workspace || !values.user) fail(usage);
const runs = Number(values.runs);
if (!Number.isInteger(runs) || runs < 1 || runs > 20) fail(`--runs must be a whole number from 1 to 20\n${usage}`);
const devKey = process.env.DEV_ENDPOINTS_KEY;
if (!devKey) fail("DEV_ENDPOINTS_KEY is not set");

const origin = new URL(values.url).origin;
const workspaceId = values.workspace;
const owner = values.user;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** One request to the Worker. Fails the run on a status that is neither ok nor in `allow`. */
async function request(
  method: "GET" | "POST" | "DELETE",
  path: string,
  init: { token?: string; body?: unknown; dev?: boolean; allow?: number[] } = {},
): Promise<Response> {
  const headers: Record<string, string> = {};
  // requireSameOrigin refuses any non-GET /api/* request without it.
  if (method !== "GET") headers.origin = origin;
  if (init.token !== undefined) headers.cookie = `${SESSION_COOKIE}=${init.token}`;
  if (init.dev) headers["x-filigree-dev-key"] = devKey!;
  if (init.body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(`${origin}${path}`, { method, headers, ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }) });
  // Never echo a body that could hold a session token: only the dev session answers with one, and it is ok here.
  if (!res.ok && !init.allow?.includes(res.status)) fail(`${method} ${path} → ${res.status} ${(await res.text()).slice(0, 300)}`);
  return res;
}

async function devSession(userId: string): Promise<string> {
  const res = await request("POST", "/api/dev/session", { body: { userId }, dev: true });
  return ((await res.json()) as { cookie: string }).cookie;
}

const removePath = `/api/w/${workspaceId}/members/${INVITEE}`;

// Setup, outside the window.
const ownerToken = await devSession(owner);
const inviteeToken = await devSession(INVITEE);
await (await request("DELETE", removePath, { token: ownerToken, allow: [404] })).body?.cancel();
console.error("setup: 2 sessions; the invitee is not in the workspace");
await sleep(GAP_MS);

type Timed = { run: number; step: Step; route: string; start: string; end: string; status: number };
const steps: Timed[] = [];

/** Runs one step after `GAP_MS`, recording when it started and ended. */
async function step(run: number, name: Step, send: () => Promise<Response>): Promise<Response> {
  const start = new Date().toISOString();
  const res = await send();
  steps.push({ run, step: name, route: ROUTE[name], start, end: new Date().toISOString(), status: res.status });
  return res;
}

const since = new Date().toISOString();
for (let run = 1; run <= runs; run++) {
  const created = await step(run, "create", () =>
    request("POST", `/api/w/${workspaceId}/invites`, { token: ownerToken, body: { role: "viewer", maxUses: 1 } }),
  );
  const token = new URL(((await created.json()) as { url: string }).url).pathname.split("/").pop() ?? "";
  if (!INVITE_TOKEN.test(token)) fail("the create step returned a link without an invite token");
  await sleep(GAP_MS);
  const accepted = await step(run, "accept", () => request("POST", `/api/invites/${token}/accept`, { token: inviteeToken }));
  const joined = (await accepted.json()) as { workspaceId?: string };
  if (joined.workspaceId !== workspaceId) fail(`the accept joined ${JSON.stringify(joined)}, not workspace ${workspaceId}`);
  await sleep(GAP_MS);
  await (await step(run, "remove", () => request("DELETE", removePath, { token: ownerToken }))).body?.cancel();
  console.error(`run ${run}/${runs}: created, accepted, removed`);
  if (run < runs) await sleep(GAP_MS);
}
const until = new Date().toISOString();

// Cleanup, outside the window.
await sleep(GAP_MS);
for (const token of [inviteeToken, ownerToken]) await (await request("POST", "/api/auth/sign-out", { token })).body?.cancel();
console.error("cleanup: both sessions signed out");

console.log(JSON.stringify({ since, until, steps }));
