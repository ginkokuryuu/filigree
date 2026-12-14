// The measured load of the CPU budget check (Task 1.9), run by CI deploy-staging after each deploy:
//   DEV_ENDPOINTS_KEY=<key> node scripts/load-staging.ts --url <origin> --workspace <workspaceId> --user <ownerUserId>
// The workspace is the persistent `loadtest` one (`pnpm seed:load --preset loadtest --slug loadtest` prints
// both ids). Sessions come from `POST /api/dev/session`: all for the owner, who is in the object's `members`
// and in D1 `workspace_memberships`, but one for the invitee (`INVITEE`, a fixed dev user, below).
//
// 1. Setup: mints the sessions, and removes the invitee from the workspace if a failed run left them in it
//    (excluded from the check).
// 2. Warm-up: one request per measured route, because the first request after a deploy can exceed 10 ms
//    (decision 0002). With R2 on, that includes one upload and one download, removed on the warm-up socket; it
//    includes one run of the invite flow (below).
// 3. Takes the timestamp the check starts from, then the measured load. The routes that write no object
//    rows get at least 100 invocations each, enough for a per-route p99 (Task 2.10; `routeCounts`, below):
//    - full snapshot walks until at least 100 pages are measured (5 walks of the 21-page loadtest);
//    - 110 `GET /api/me` on one session;
//    - 110 `POST /api/auth/sign-out`, each on its own session (then the invitee's and the main session's own);
//    - the invite flow (task invite-cpu, scripts/invite-flow.ts), once: the owner creates a single-use viewer
//      link, the invitee accepts it, and the owner removes the invitee again, so the workspace does not grow.
//      Warmed up like every other route, so the gate (the 10 ms rule alone, as for every route under 100
//      invocations) catches a regression rather than a route's first run in its isolate; that first-run case,
//      the common one in real use, is what scripts/measure-invite.ts's first run shows. A failed flow revokes
//      the link it made, and no failure message holds a token. The sign-in callback with an invite needs a
//      real provider and is left to a manual sign-in.
//    - one sync socket: `hello`, then 50 one-field edits, each awaiting its ack. Edits stay at 50 (decision
//      0003's rows-written reserve), so `ws tx` is gated by the 10 ms rule only. Then one bulk edit (Task 2.5):
//      the bulk bar's largest transaction, `BULK_TX_MAX_ISSUES` issues reassigned to a member other than the
//      owner, so the event includes the notification write (one row per issue) as well as apply and broadcast.
//    - attachments (Task 2.3), when `GET /api/me` reports `features.attachments` (staging has R2): 3 uploads of
//      100 KB by the owner, 20 downloads, then `attachment.remove` of the 3 on the same socket, so staging's
//      storage does not grow. Under 100 invocations each, so the upload and download routes are gated by the
//      10 ms rule alone. A 429 `user_uploads_per_hour` or `deployment_uploads_per_day` skips the rest of the
//      attachment load with a warning (4 a push, the warm-up's included, leave room for 7 pushes an hour and 75
//      a day); any other failure fails the run.
//    - server search (Task 3.6): the 20 `SEARCHES` (`GET /api/w/:id/search`), 14 structured and 6 with free text,
//      among them `imp*`, which matches about 20 % of the loadtest issues (bm25 ranks the whole match set: the
//      worst case), with a second page of one structured and one free-text query; then the 4 `FACETS`
//      (`GET /api/w/:id/facets`). Each is one Worker and one object invocation (`rpc search`, `rpc facets`).
//      While the object's FTS5 backfill runs (Task 3.4), free text answers 503 `index_building`: such a request
//      is tried `INDEX_TRIES` times, `INDEX_WAIT_MS` apart, then reported as "skipped: index building
//      (progress p)" on stderr, and the run goes on. Structured queries must always answer; anything else fails
//      the run. Search writes no rows.
//
// Prints `{"since":"<iso>","until":"<iso>","invocations":<n>,"workerInvocations":<n>,"objectInvocations":<n>,
// "routeCounts":{"<route>":<n>,…}}` on stdout. `since` and `until` bound the measured load for
// `check-cpu-budget.ts`; `since` is taken `QUIET_GAP_MS` (5 s) after the warm-ups end, more than the check's
// clock-skew margin, so widening the window never takes in a warm-up. `workerInvocations` and
// `objectInvocations` are the Worker and the Durable Object invocations the measured load caused (socket close
// events, whose rows are not certain, left out), counted per route mark from the requests actually sent, for the
// check's `--worker-invocations` and `--object-invocations`; `invocations` is their sum. `routeCounts` lists the
// routes the load gave 100+ invocations, with the exact number it sent: the current check has no route label and
// does not read it; Task 2.10's per-route rule will. Progress goes to stderr.
//
// Fails when the walk sees fewer issues than the loadtest preset has: a partially seeded workspace would
// silently measure less than the worst case (delete the workspace and let CI seed it again).
//
// Rows written per run: 51 edits (about 7 object rows each); one bulk edit of `BULK_TX_MAX_ISSUES` (20) issues (6 rows each, 1
// `applied_tx` row and 20 notification rows: 141); 113 sessions created and signed out in D1; with
// R2 on, 4 uploads (4 object rows and 2 quota rows each), their 4 removals (3 rows and 1 quota row each) and
// at most 1 download flush: about 41; the invite flow: in D1 the link, its use and the membership row, then the
// membership delete (4), in the object the member and its change, then `member.remove`'s 3 (about 5), twice
// (warm-up and measured). Each run leaves two used-up links in D1 `invites` and four changes in the object's
// log; the member rows do not grow.
import { parseArgs } from "node:util";
import { BULK_TX_MAX_ISSUES } from "../packages/sync/src/budgets.ts";
import { PROTOCOL_HEADER, PROTOCOL_VERSION } from "../packages/sync/src/constants.ts";
import { PRESETS } from "../tools/seed/src/generate.ts";
import { P99_MIN_INVOCATIONS } from "./cpu-gate.ts";
import { inviteFlow, redactTokens, type Step } from "./invite-flow.ts";

const EDITS = 50;
const ME_REQUESTS = 110;
const SIGN_OUTS = 110;
const SNAPSHOT_PAGES_MIN = 100;
/** Nothing is sent this long between the warm-ups and `since`: more than check-cpu-budget.ts's `SKEW_MS`. */
const QUIET_GAP_MS = 5_000;
const UPLOADS = 3;
const UPLOAD_BYTES = 100 * 1024;
const DOWNLOADS = 20;
/** The upload refusals that skip the attachment load instead of failing the run. */
const SKIP_LIMITS = new Set(["user_uploads_per_hour", "deployment_uploads_per_day"]);
const LOADTEST_ISSUES = PRESETS.loadtest.projects * PRESETS.loadtest.issuesPerProject;
/** Route marks (apps/worker/src/route-mark.ts) of the invocations this load causes. */
const ROUTE = {
  devSession: "POST /api/dev/session",
  me: "GET /api/me",
  signOut: "POST /api/auth/sign-out",
  snapshot: "GET /api/w/:workspaceId/snapshot",
  objectSnapshot: "object GET /api/w/:workspaceId/snapshot",
  sync: "GET /api/w/:workspaceId/sync",
  objectSync: "object GET /api/w/:workspaceId/sync",
  hello: "ws hello",
  tx: "ws tx",
  upload: "POST /api/w/:workspaceId/issues/:issueId/attachments",
  uploadTarget: "rpc uploadTarget",
  reserve: "quota rpc reserve",
  submit: "rpc submit",
  download: "GET /api/w/:workspaceId/files/:attachmentId",
  downloadTarget: "rpc downloadTarget",
  countRead: "quota rpc countRead",
  removed: "quota rpc removed",
  createInvite: "POST /api/w/:workspaceId/invites",
  memberRole: "rpc memberRole",
  accept: "POST /api/invites/:token/accept",
  addMember: "rpc addMember",
  removeMember: "DELETE /api/w/:workspaceId/members/:userId",
  checkRemoval: "rpc checkRemoval",
  search: "GET /api/w/:workspaceId/search",
  objectSearch: "rpc search",
  facets: "GET /api/w/:workspaceId/facets",
  objectFacets: "rpc facets",
} as const;

/**
 * The measured searches (Task 3.6), 20 requests: `pages` 2 asks for the second page too. `free`: the query has
 * free text, so it may meet `index_building` while the FTS5 backfill runs. The loadtest workspace has one
 * project (WEB), the default states, 40 members and no labels.
 */
const SEARCHES: { q: string; free: boolean; pages?: 2 }[] = [
  { q: "", free: false, pages: 2 },
  { q: "state: Todo", free: false },
  { q: 'state: "In Progress", Done', free: false },
  { q: "assignee: empty", free: false },
  { q: "-assignee: empty priority: urgent, high", free: false },
  { q: "priority: low -state: Canceled", free: false },
  { q: "created: >2026-06-01", free: false },
  { q: "updated: 2026-03-01..2026-04-30", free: false },
  { q: "label: empty", free: false },
  { q: "-label: empty", free: false }, // no issue matches: every row is read
  { q: "(state: Todo or priority: urgent) -assignee: empty", free: false },
  { q: "reporter: me", free: false },
  { q: "assignee: me state: Todo, Backlog", free: false },
  { q: "imp*", free: true, pages: 2 }, // about 20 % of the issues (implement, import, improve)
  { q: "support", free: true },
  { q: "WEB-42", free: true },
  { q: "-cache", free: true },
  { q: "login bug", free: true },
];
/** The measured facets calls (Task 3.6). */
const FACETS: { q: string; field: "state" | "assignee" | "priority" | "label"; free: boolean }[] = [
  { q: "", field: "state", free: false },
  { q: "priority: urgent", field: "assignee", free: false },
  { q: "", field: "label", free: false },
  { q: "imp*", field: "priority", free: true },
];
/** Tries of a free-text search that meets `index_building`, `INDEX_WAIT_MS` apart, before it is skipped. */
const INDEX_TRIES = 3;
const INDEX_WAIT_MS = 2_000;
const SESSION_COOKIE = "__Host-filigree_session";
const WAIT_MS = 30_000;
/** The dev user who accepts the invite link and is removed again (created by `POST /api/dev/session` if missing). */
const INVITEE = "loadtest-invitee";

const { values } = parseArgs({
  options: {
    url: { type: "string" },
    workspace: { type: "string" },
    user: { type: "string" },
  },
});

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

if (!values.url || !values.workspace || !values.user) {
  fail("Usage: DEV_ENDPOINTS_KEY=<key> node scripts/load-staging.ts --url <origin> --workspace <workspaceId> --user <ownerUserId>");
}
const devKey = process.env.DEV_ENDPOINTS_KEY;
if (!devKey) fail("DEV_ENDPOINTS_KEY is not set");

const origin = new URL(values.url).origin;
const workspaceId = values.workspace;
const userId = values.user;

/** Worker plus object invocations caused so far, by route mark (cleared after the warm-up). */
const sent = new Map<string, number>();
const count = (route: string) => sent.set(route, (sent.get(route) ?? 0) + 1);
/** A Worker route mark starts with its HTTP method; an object's with `object`, `ws`, `rpc` or `quota rpc`. */
const isWorkerRoute = (route: string) => /^[A-Z]+ /.test(route);
/** The Worker (`worker` true) or object invocations counted so far. */
const invocations = (worker: boolean) => [...sent].reduce((sum, [route, n]) => (isWorkerRoute(route) === worker ? sum + n : sum), 0);

/** One HTTP request to the Worker, returning whatever it answered (not counted: see `call`). */
function send(method: string, path: string, init: { token?: string; body?: unknown; dev?: boolean } = {}): Promise<Response> {
  const headers: Record<string, string> = {};
  // requireSameOrigin refuses any non-GET /api/* request without it.
  if (method !== "GET") headers.origin = origin;
  if (init.token !== undefined) headers.cookie = `${SESSION_COOKIE}=${init.token}`;
  if (init.dev) headers["x-filigree-dev-key"] = devKey!;
  // The snapshot route answers 426 to a request without the current protocol version.
  headers[PROTOCOL_HEADER] = String(PROTOCOL_VERSION);
  if (init.body !== undefined) headers["content-type"] = "application/json";
  return fetch(`${origin}${path}`, {
    method,
    headers,
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
}

/**
 * One HTTP request to the Worker, counted; `route` is the route mark it gets, and its method is the request's.
 * Fails the run on a status that is neither ok nor in `allow`, with the path and body redacted (no token).
 */
async function call(
  route: string,
  path: string,
  init: { token?: string; body?: unknown; dev?: boolean; allow?: number[] } = {},
): Promise<Response> {
  const method = route.slice(0, route.indexOf(" "));
  count(route);
  const res = await send(method, path, init);
  if (!res.ok && !init.allow?.includes(res.status)) fail(redactTokens(`${method} ${path} → ${res.status} ${(await res.text()).slice(0, 500)}`));
  return res;
}

async function devSession(user = userId): Promise<string> {
  const res = await call(ROUTE.devSession, "/api/dev/session", { body: { userId: user }, dev: true });
  return ((await res.json()) as { cookie: string }).cookie;
}

/** Removes the invitee from the workspace (the owner's `DELETE`); a 404 means they were not in it. */
async function removeInvitee(ownerToken: string, allowAbsent: boolean): Promise<void> {
  const res = await call(ROUTE.removeMember, `/api/w/${workspaceId}/members/${INVITEE}`, {
    token: ownerToken,
    ...(allowAbsent ? { allow: [404] } : {}),
  });
  count(ROUTE.checkRemoval);
  if (res.ok) count(ROUTE.submit); // `member.remove` through the object's submit; a 404 stops at the dry run
  await res.body?.cancel();
}

/** The Worker and object invocations each invite step causes, by route mark. */
const INVITE_STEP_ROUTES: Record<Step, string[]> = {
  create: [ROUTE.createInvite, ROUTE.memberRole], // the route asks the object for the creator's role
  accept: [ROUTE.accept, ROUTE.addMember],
  remove: [ROUTE.removeMember, ROUTE.checkRemoval, ROUTE.submit], // `member.remove` through the object's submit
};

/**
 * The invite flow (task invite-cpu, scripts/invite-flow.ts), counted. On a failure the flow has revoked the link
 * it made; the run then fails with a message that holds no token.
 */
async function invites(ownerToken: string, inviteeToken: string, what: string): Promise<void> {
  const result = await inviteFlow({
    send: (method, path, init) => send(method, path, init),
    workspaceId,
    ownerToken,
    inviteeToken,
    inviteeId: INVITEE,
    around: (step, go) => {
      for (const route of INVITE_STEP_ROUTES[step]) count(route);
      return go();
    },
  });
  if (!result.ok) fail(`invite flow (${what}) failed: ${result.message}`);
}

/**
 * One search or facets request (Task 3.6), counted with its object invocation. A free-text request that meets
 * 503 `index_building` is tried `INDEX_TRIES` times, then skipped (null) with a line on stderr; any other
 * failure, or `index_building` for a structured query, fails the run.
 */
async function searchRequest(kind: "search" | "facets", params: Record<string, string>, token: string, free: boolean): Promise<unknown> {
  const [route, objectRoute] = kind === "search" ? [ROUTE.search, ROUTE.objectSearch] : [ROUTE.facets, ROUTE.objectFacets];
  const path = `/api/w/${workspaceId}/${kind}?${new URLSearchParams(params).toString()}`;
  for (let attempt = 1; ; attempt++) {
    count(route);
    count(objectRoute);
    const res = await send("GET", path, { token });
    if (res.ok) return res.json();
    const text = await res.text();
    let refusal: { error?: unknown; progress?: unknown } = {};
    try {
      refusal = JSON.parse(text) as typeof refusal;
    } catch {
      // not JSON: fails below
    }
    if (res.status === 503 && refusal.error === "index_building" && free) {
      if (attempt < INDEX_TRIES) {
        await new Promise((resolve) => setTimeout(resolve, INDEX_WAIT_MS));
        continue;
      }
      console.error(`${kind} ${JSON.stringify(params)}: skipped: index building (progress ${String(refusal.progress)})`);
      return null;
    }
    fail(redactTokens(`GET ${path} → ${res.status} ${text.slice(0, 500)}`));
  }
}

/** The measured searches and facets (Task 3.6). Returns how many requests answered and how many were skipped. */
async function searchLoad(token: string): Promise<{ answered: number; skipped: number }> {
  let answered = 0;
  let skipped = 0;
  for (const { q, free, pages } of SEARCHES) {
    let cursor: string | null = null;
    for (let page = 1; page <= (pages ?? 1); page++) {
      const params: Record<string, string> = cursor === null ? { q } : { q, cursor };
      const result = (await searchRequest("search", params, token, free)) as { nextCursor: string | null } | null;
      if (result === null) {
        skipped++;
        break;
      }
      answered++;
      cursor = result.nextCursor;
      if (cursor === null) break;
    }
  }
  for (const { q, field, free } of FACETS) {
    if ((await searchRequest("facets", { q, field }, token, free)) === null) skipped++;
    else answered++;
  }
  return { answered, skipped };
}

type IssueRef = { id: string; projectId: string; assigneeId: string | null };
type SnapshotPage = {
  object: string | null;
  syncId: number | null;
  entities: { entity: string; rows: Record<string, unknown>[] }[];
  nextCursor: string | null;
};

type Walk = { object: string; syncId: number; issues: IssueRef[]; memberIds: string[]; pages: number };

/** Snapshot pages from the first, `maxPages` of them (all when omitted): page 1's `object` and `syncId`, and the issues seen. */
async function walkSnapshot(token: string, maxPages = Infinity): Promise<Walk> {
  let cursor: string | null = null;
  let object = "";
  let syncId = 0;
  const issues: IssueRef[] = [];
  const memberIds: string[] = [];
  let pages = 0;
  do {
    const query: string = cursor === null ? "" : `?cursor=${encodeURIComponent(cursor)}`;
    const page = (await (await call(ROUTE.snapshot, `/api/w/${workspaceId}/snapshot${query}`, { token })).json()) as SnapshotPage;
    count(ROUTE.objectSnapshot); // the object's invocation behind the Worker's
    if (pages === 0) {
      object = page.object ?? "";
      syncId = page.syncId ?? 0;
    }
    pages++;
    for (const group of page.entities) {
      if (group.entity === "member") for (const row of group.rows) memberIds.push(String(row.userId));
      if (group.entity !== "issue") continue;
      for (const row of group.rows) {
        issues.push({ id: String(row.id), projectId: String(row.projectId), assigneeId: row.assigneeId == null ? null : String(row.assigneeId) });
      }
    }
    cursor = page.nextCursor;
  } while (cursor !== null && pages < maxPages);
  return { object, syncId, issues, memberIds, pages };
}

type ServerMessage = { t: string; txId?: string; code?: string; message?: string };

/** An attachment the load uploaded, to remove at the end. */
type Uploaded = { id: string; projectId: string };

/** `size` bytes that sniff as a PNG (the upload route reads the type from the first bytes). */
function samplePng(size: number): Uint8Array {
  const bytes = new Uint8Array(size);
  bytes.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  for (let i = 8; i < size; i++) bytes[i] = (i * 7) % 251;
  return bytes;
}

/**
 * `uploads` uploads to `issue` and `downloads` downloads of them (Task 2.3). Returns what was uploaded, to
 * remove on the socket; stops early, with a warning, on a rate-limit refusal that skips the load.
 */
async function attachmentLoad(token: string, issue: IssueRef, stamp: string, uploads = UPLOADS, downloads = DOWNLOADS): Promise<Uploaded[]> {
  const uploaded: Uploaded[] = [];
  const body = samplePng(UPLOAD_BYTES);
  for (let i = 0; i < uploads; i++) {
    count(ROUTE.upload);
    count(ROUTE.uploadTarget);
    count(ROUTE.reserve);
    const res = await fetch(`${origin}/api/w/${workspaceId}/issues/${issue.id}/attachments`, {
      method: "POST",
      headers: {
        origin,
        cookie: `${SESSION_COOKIE}=${token}`,
        "content-type": "image/png",
        "x-filename": encodeURIComponent(`load ${stamp} ${i + 1}.png`),
      },
      body,
    });
    if (res.status === 429) {
      const refusal = (await res.json()) as { limit?: string };
      if (refusal.limit !== undefined && SKIP_LIMITS.has(refusal.limit)) {
        console.error(`warning: attachment load skipped: upload ${i + 1} refused (${refusal.limit})`);
        return uploaded;
      }
      fail(`upload ${i + 1} → 429 ${JSON.stringify(refusal)}`);
    }
    if (res.status !== 201) fail(`upload ${i + 1} → ${res.status} ${await res.text()}`);
    count(ROUTE.submit);
    uploaded.push({ id: String(((await res.json()) as { id: string }).id), projectId: issue.projectId });
  }
  for (let i = 0; i < downloads; i++) {
    const file = uploaded[i % uploaded.length]!;
    count(ROUTE.download);
    count(ROUTE.downloadTarget);
    count(ROUTE.countRead);
    const res = await fetch(`${origin}/api/w/${workspaceId}/files/${file.id}`, { headers: { cookie: `${SESSION_COOKIE}=${token}` } });
    if (!res.ok) fail(`download ${i + 1} → ${res.status} ${await res.text()}`);
    const got = (await res.arrayBuffer()).byteLength;
    if (got !== UPLOAD_BYTES) fail(`download ${i + 1} returned ${got} bytes, not ${UPLOAD_BYTES}`);
  }
  console.error(`attachments: ${uploaded.length} uploaded, ${downloads} downloads`);
  return uploaded;
}

/** One bulk-bar transaction (Task 2.5): every issue of `issues` (one project) reassigned to `assigneeId`. */
type Bulk = { issues: IssueRef[]; assigneeId: string };

/**
 * One sync socket: `hello`, then `edits` one-field issue updates, then the `bulk` transaction, then an
 * `attachment.remove` of each of `removals`, each awaiting its ack; then a clean close.
 */
async function syncSession(
  token: string,
  walk: Walk,
  edits: IssueRef[],
  stamp: string,
  removals: Uploaded[] = [],
  bulk: Bulk | null = null,
): Promise<void> {
  const url = new URL(`/api/w/${workspaceId}/sync`, origin);
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  // The Worker's upgrade and the object's.
  count(ROUTE.sync);
  count(ROUTE.objectSync);
  // Node's WebSocket (undici) takes headers; the upgrade's Origin must equal the Worker's own.
  const ws = new WebSocket(url, { headers: { cookie: `${SESSION_COOKIE}=${token}`, origin } });
  const inbox: ServerMessage[] = [];
  let waiter: (() => void) | null = null;
  let closed = false;
  ws.addEventListener("message", (e) => {
    inbox.push(JSON.parse(String(e.data)) as ServerMessage);
    waiter?.();
  });
  ws.addEventListener("close", () => {
    closed = true;
    waiter?.();
  });
  ws.addEventListener("error", () => fail("sync socket error"));
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("close", (e) => reject(new Error(`sync socket closed before open: ${e.code} ${e.reason}`)), { once: true });
  });

  /** The next message matching `match`, skipping others. */
  async function next(match: (m: ServerMessage) => boolean, what: string): Promise<ServerMessage> {
    const deadline = Date.now() + WAIT_MS;
    for (;;) {
      const i = inbox.findIndex(match);
      if (i >= 0) {
        const [m] = inbox.splice(0, i + 1).slice(-1);
        return m!;
      }
      if (closed) fail(`sync socket closed while waiting for ${what}`);
      const left = deadline - Date.now();
      if (left <= 0) fail(`timed out waiting for ${what}`);
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, left);
        waiter = () => {
          clearTimeout(timer);
          resolve();
        };
      });
      waiter = null;
    }
  }

  ws.send(JSON.stringify({ t: "hello", v: PROTOCOL_VERSION, object: walk.object, lastSyncId: walk.syncId }));
  count(ROUTE.hello);
  // `resnapshot` (the log moved past the catch-up limit) is fine here: transactions need no hello.
  await next((m) => m.t === "caught-up" || m.t === "resnapshot", "caught-up");
  for (const [i, issue] of edits.entries()) {
    const txId = crypto.randomUUID();
    const patch = { title: `Load test ${stamp} edit ${i + 1}` };
    ws.send(JSON.stringify({ t: "tx", tx: { id: txId, projectId: issue.projectId, ops: [{ kind: "issue.update", issueId: issue.id, patch }] } }));
    count(ROUTE.tx);
    const reply = await next((m) => (m.t === "ack" || m.t === "reject") && m.txId === txId, `ack of ${txId}`);
    if (reply.t === "reject") fail(`edit ${i + 1} rejected: ${reply.code} ${reply.message}`);
  }
  if (bulk !== null) {
    const txId = crypto.randomUUID();
    const ops = bulk.issues.map((issue) => ({ kind: "issue.update", issueId: issue.id, patch: { assigneeId: bulk.assigneeId } }));
    ws.send(JSON.stringify({ t: "tx", tx: { id: txId, projectId: bulk.issues[0]!.projectId, ops } }));
    count(ROUTE.tx);
    const reply = await next((m) => (m.t === "ack" || m.t === "reject") && m.txId === txId, `ack of ${txId}`);
    if (reply.t === "reject") fail(`bulk edit rejected: ${reply.code} ${reply.message}`);
  }
  for (const file of removals) {
    const txId = crypto.randomUUID();
    ws.send(JSON.stringify({ t: "tx", tx: { id: txId, projectId: file.projectId, ops: [{ kind: "attachment.remove", attachmentId: file.id }] } }));
    count(ROUTE.tx);
    // The object deletes the R2 object and subtracts its bytes after the commit.
    count(ROUTE.removed);
    const reply = await next((m) => (m.t === "ack" || m.t === "reject") && m.txId === txId, `ack of ${txId}`);
    if (reply.t === "reject") fail(`removing attachment ${file.id} rejected: ${reply.code} ${reply.message}`);
  }
  ws.close(1000, "done");
  await new Promise<void>((resolve) => (closed ? resolve() : ws.addEventListener("close", () => resolve(), { once: true })));
}

const stamp = new Date().toISOString();

// 1. Setup.
const mainToken = await devSession();
const warmUpSignOut = await devSession();
const signOutTokens: string[] = [];
for (let i = 0; i < SIGN_OUTS; i++) signOutTokens.push(await devSession());
const inviteeToken = await devSession(INVITEE);
// A run that failed between the accept and the removal leaves the invitee in the workspace: the accept would then
// take its already-a-member path, so take them out first.
await removeInvitee(mainToken, true);
console.error(`setup: ${SIGN_OUTS + 3} sessions`);

// 2. Warm-up: one request per route (and one socket message of each kind). `/api/me` also says whether
// staging has R2 for the attachment load.
const attachmentsOn = ((await (await call(ROUTE.me, "/api/me", { token: mainToken })).json()) as { features?: { attachments?: boolean } }).features
  ?.attachments === true;
await call(ROUTE.signOut, "/api/auth/sign-out", { token: warmUpSignOut });
const first = await walkSnapshot(mainToken, 1);
const warmUpIssue = first.issues[0];
if (!warmUpIssue) fail("the workspace's first snapshot page has no issues: was it seeded with --preset loadtest?");
const warmUpFiles = attachmentsOn ? await attachmentLoad(mainToken, warmUpIssue, `${stamp} warm-up`, 1, 1) : [];
await syncSession(mainToken, first, [warmUpIssue], `${stamp} warm-up`, warmUpFiles);
await invites(mainToken, inviteeToken, "warm-up");
// One structured search and one facets call (never `index_building`).
await searchRequest("search", { q: "state: Todo" }, mainToken, false);
await searchRequest("facets", { q: "", field: "state" }, mainToken, false);
console.error("warm-up: done");

// 3. Measured load, after a quiet gap: check-cpu-budget.ts widens the window by its clock-skew margin, which
// must not reach back into the warm-ups.
await new Promise((resolve) => setTimeout(resolve, QUIET_GAP_MS));
const since = new Date().toISOString();
sent.clear();
const walk = await walkSnapshot(mainToken);
if (walk.issues.length < LOADTEST_ISSUES) {
  fail(`the snapshot has ${walk.issues.length} issues, the loadtest preset ${LOADTEST_ISSUES}: a partial seed? Delete the workspace and let CI seed it again.`);
}
let pages = walk.pages;
let walks = 1;
while (pages < SNAPSHOT_PAGES_MIN) {
  pages += (await walkSnapshot(mainToken)).pages;
  walks++;
}
console.error(`snapshot: ${walks} walks, ${pages} pages, ${walk.issues.length} issues each`);
for (let i = 0; i < ME_REQUESTS; i++) await call(ROUTE.me, "/api/me", { token: mainToken });
for (const token of signOutTokens) await call(ROUTE.signOut, "/api/auth/sign-out", { token });
console.error(`me: ${ME_REQUESTS}, sign-out: ${SIGN_OUTS}`);
await invites(mainToken, inviteeToken, "measured");
console.error("invite: created, accepted, invitee removed");
const searched = await searchLoad(mainToken);
console.error(`search: ${searched.answered} answered, ${searched.skipped} skipped (index building)`);
const uploaded = attachmentsOn ? await attachmentLoad(mainToken, walk.issues[0]!, stamp) : [];
if (!attachmentsOn) console.error("attachments: off (no R2)");
// The bulk edit: the next BULK_TX_MAX_ISSUES issues of the first one's project, all reassigned to a member who
// is neither the owner (an actor is never notified) nor the first one's current assignee, so the issues change
// on every run and each notifies.
const bulkIssues = walk.issues.filter((i) => i.projectId === walk.issues[0]!.projectId).slice(EDITS, EDITS + BULK_TX_MAX_ISSUES);
const bulkAssignee = walk.memberIds.find((m) => m !== userId && m !== bulkIssues[0]?.assigneeId);
if (bulkIssues.length < BULK_TX_MAX_ISSUES || bulkAssignee === undefined) fail("the workspace has too few issues or members for the bulk edit");
await syncSession(mainToken, walk, walk.issues.slice(0, EDITS), stamp, uploaded, { issues: bulkIssues, assigneeId: bulkAssignee });
console.error(`edits: ${EDITS}, bulk edit: ${bulkIssues.length} issues, attachments removed: ${uploaded.length}`);
// Leave no session behind.
await call(ROUTE.signOut, "/api/auth/sign-out", { token: inviteeToken });
await call(ROUTE.signOut, "/api/auth/sign-out", { token: mainToken });

const until = new Date().toISOString();

const routeCounts = Object.fromEntries([...sent].filter(([, n]) => n >= P99_MIN_INVOCATIONS));
console.error(`measured invocations by route: ${JSON.stringify(Object.fromEntries(sent))}`);
const workerInvocations = invocations(true);
const objectInvocations = invocations(false);
console.log(JSON.stringify({ since, until, invocations: workerInvocations + objectInvocations, workerInvocations, objectInvocations, routeCounts }));
