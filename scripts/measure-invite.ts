// Measures the invite routes' CPU on a deployed Worker (task invite-cpu), for a controller to run by hand:
//   DEV_ENDPOINTS_KEY=<key> node scripts/measure-invite.ts --url <origin> --workspace <workspaceId> --user <ownerUserId> [--runs <n>]
// (`--gap-ms` lowers the 5 s pause between requests; for tests only.)
// The workspace and owner are load-staging.ts's (the persistent `loadtest` workspace). Sessions come from
// `POST /api/dev/session`: the owner's, and the invitee's (`INVITEE`, a fixed dev user, created if missing).
//
// Setup, before the window: both sessions, and the invitee taken out of the workspace if a failed run left them
// in it. Then, inside the window, `--runs` times (default 5): the owner creates a single-use viewer link
// (`POST /api/w/:workspaceId/invites`), the invitee accepts it (`POST /api/invites/:token/accept`), and the owner
// removes the invitee again (`DELETE /api/w/:workspaceId/members/:userId`), so every accept takes the new-member
// path and the workspace does not grow (the flow is invite-flow.ts, shared with load-staging.ts). Each request
// starts 5 s after the previous one ended, so each invocation can be told apart by its time alone. After the
// window, again 5 s later, both sessions sign out.
//
// Nothing it prints holds an invite token or a session token: failures report paths and bodies redacted. A run
// that fails after creating a link revokes the link, signs both sessions out, then exits 1.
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
// least 5 s apart. The workspace object's invocations (`rpc memberRole` for a create, `rpc addMember` for an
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
import { inviteFlow, redactTokens, type Step } from "./invite-flow.ts";

const INVITEE = "measure-invitee";
const SESSION_COOKIE = "__Host-filigree_session";
/** The route marks of the three steps (apps/worker/src/tail/trace.ts labels). */
const ROUTE: Record<Step, string> = {
  create: "POST /api/w/:workspaceId/invites",
  accept: "POST /api/invites/:token/accept",
  remove: "DELETE /api/w/:workspaceId/members/:userId",
};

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
    // The pause between requests; 5 s keeps each invocation apart by time. Lower only for tests.
    "gap-ms": { type: "string", default: "5000" },
  },
});
const usage =
  "Usage: DEV_ENDPOINTS_KEY=<key> node scripts/measure-invite.ts --url <origin> --workspace <workspaceId> --user <ownerUserId> [--runs <n>] [--gap-ms <ms>]";
if (!values.url || !values.workspace || !values.user) fail(usage);
const runs = Number(values.runs);
if (!Number.isInteger(runs) || runs < 1 || runs > 20) fail(`--runs must be a whole number from 1 to 20\n${usage}`);
const gapMs = Number(values["gap-ms"]);
if (!Number.isInteger(gapMs) || gapMs < 0) fail(`--gap-ms must be a whole number of ms\n${usage}`);
const devKey = process.env.DEV_ENDPOINTS_KEY;
if (!devKey) fail("DEV_ENDPOINTS_KEY is not set");

const origin = new URL(values.url).origin;
const workspaceId = values.workspace;
const owner = values.user;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** One request to the Worker; returns whatever it answered. */
function send(method: "POST" | "DELETE", path: string, init: { token?: string; body?: unknown; dev?: boolean } = {}): Promise<Response> {
  // requireSameOrigin refuses any non-GET /api/* request without it.
  const headers: Record<string, string> = { origin };
  if (init.token !== undefined) headers.cookie = `${SESSION_COOKIE}=${init.token}`;
  if (init.dev) headers["x-filigree-dev-key"] = devKey!;
  if (init.body !== undefined) headers["content-type"] = "application/json";
  return fetch(`${origin}${path}`, { method, headers, ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }) });
}

/** `send`, failing the run on a status that is neither ok nor in `allow`. Paths and bodies are reported redacted. */
async function request(
  method: "POST" | "DELETE",
  path: string,
  init: { token?: string; body?: unknown; dev?: boolean; allow?: number[] } = {},
): Promise<Response> {
  const res = await send(method, path, init);
  if (!res.ok && !init.allow?.includes(res.status)) {
    fail(redactTokens(`${method} ${path} → ${res.status} ${(await res.text()).slice(0, 300)}`));
  }
  return res;
}

async function devSession(userId: string): Promise<string> {
  const res = await request("POST", "/api/dev/session", { body: { userId }, dev: true });
  return ((await res.json()) as { cookie: string }).cookie;
}

/** Signs both sessions out (best effort: a failure here is reported, not fatal). */
async function signOut(tokens: string[]): Promise<void> {
  for (const token of tokens) {
    const res = await send("POST", "/api/auth/sign-out", { token }).catch(() => null);
    if (res === null || !res.ok) console.error(`warning: a sign-out failed (${res?.status ?? "network"})`);
    await res?.body?.cancel();
  }
}

// Setup, outside the window.
const ownerToken = await devSession(owner);
const inviteeToken = await devSession(INVITEE);
await (await request("DELETE", `/api/w/${workspaceId}/members/${INVITEE}`, { token: ownerToken, allow: [404] })).body?.cancel();
console.error("setup: 2 sessions; the invitee is not in the workspace");
await sleep(gapMs);

type Timed = { run: number; step: Step; route: string; start: string; end: string; status: number };
const steps: Timed[] = [];

const since = new Date().toISOString();
for (let run = 1; run <= runs; run++) {
  const result = await inviteFlow({
    send: (method, path, init) => send(method, path, init),
    workspaceId,
    ownerToken,
    inviteeToken,
    inviteeId: INVITEE,
    // Each step `gapMs` after the previous one ended (the first of a run directly), with its start and end.
    around: async (step, go) => {
      if (step !== "create") await sleep(gapMs);
      const start = new Date().toISOString();
      const res = await go();
      steps.push({ run, step, route: ROUTE[step], start, end: new Date().toISOString(), status: res.status });
      return res;
    },
  });
  if (!result.ok) {
    // The flow revoked the link it made; the sessions go too. Nothing printed holds a token.
    await signOut([inviteeToken, ownerToken]);
    fail(`run ${run}/${runs} failed: ${result.message}`);
  }
  console.error(`run ${run}/${runs}: created, accepted, removed`);
  if (run < runs) await sleep(gapMs);
}
const until = new Date().toISOString();

// Cleanup, outside the window.
await sleep(gapMs);
await signOut([inviteeToken, ownerToken]);
console.error("cleanup: both sessions signed out");

console.log(JSON.stringify({ since, until, steps }));
