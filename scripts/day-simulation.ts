// Task 4.10 (Gate 4): Simulates a full working day against a staging workspace (`loadtest`)
// and reads the account's daily usage from the Cloudflare GraphQL Analytics API.
//
// Usage:
//   DEV_ENDPOINTS_KEY=... CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... \
//   node scripts/day-simulation.ts --url=https://filigree-staging.<subdomain>.workers.dev \
//     --workspace-id=<id> --user=<ownerUserId> [--edits=4900] [--searches=200]
import assert from "node:assert/strict";
import { PROTOCOL_HEADER, PROTOCOL_VERSION } from "../packages/sync/src/constants.ts";

function arg(name: string): string | undefined {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
}

const baseUrl = arg("url")?.replace(/\/$/, "");
const workspaceId = arg("workspace-id");
const explicitCookie = arg("cookie");
const userId = arg("user");
const devKey = arg("dev-key") ?? process.env.DEV_ENDPOINTS_KEY;
const edits = Number(arg("edits") ?? "4900"); // decision 0003 planning value
const searches = Number(arg("searches") ?? "200");
const accountId = arg("account-id") ?? process.env.CLOUDFLARE_ACCOUNT_ID;
const apiToken = arg("api-token") ?? process.env.CLOUDFLARE_API_TOKEN;

if (!baseUrl || !workspaceId || (!explicitCookie && !(userId && devKey))) {
  console.error(
    "Usage: day-simulation.ts --url=<staging-url> --workspace-id=<id> (--cookie=<cookie> | --user=<ownerUserId> with DEV_ENDPOINTS_KEY)",
  );
  process.exit(2);
}

const targetUrl: string = baseUrl;
const targetWorkspaceId: string = workspaceId;

const SEARCH_QUERIES = [
  "",
  "priority:urgent,high",
  'state:Todo,"In Progress"',
  "assignee:me",
  "cache",
  "-label:empty",
  "updated:>now-30d",
];

type ServerMessage =
  | { t: "ack"; txId: string }
  | { t: "reject"; txId: string; code: string; message: string }
  | { t: string; [k: string]: unknown };

async function mintDevSession(url: string, uid: string, key: string): Promise<string> {
  const res = await fetch(`${url}/api/dev/session`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: url,
      "x-filigree-dev-key": key,
      [PROTOCOL_HEADER]: String(PROTOCOL_VERSION),
    },
    body: JSON.stringify({ userId: uid }),
  });
  if (!res.ok) throw new Error(`POST /api/dev/session failed (${res.status}): ${await res.text()}`);
  const data = (await res.json()) as { cookie?: string };
  assert(typeof data.cookie === "string" && data.cookie.length > 0, "dev session returned no cookie");
  return `__Host-filigree_session=${data.cookie}`;
}

async function runGraphql(token: string, query: string, variables: Record<string, unknown>): Promise<Record<string, unknown>> {
  const res = await fetch("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables }),
  });
  const body = (await res.json()) as { data?: unknown; errors?: unknown[] };
  if (!res.ok || body.errors?.length) {
    throw new Error(`Cloudflare GraphQL failed (${res.status}): ${JSON.stringify(body.errors)}`);
  }
  return body.data as Record<string, unknown>;
}

async function queryCloudflareUsage(acct: string, token: string): Promise<Record<string, unknown>> {
  const today = new Date().toISOString().slice(0, 10);
  const coreQuery = `query($accountTag: string!, $date: Date!) {
    viewer {
      accounts(filter: { accountTag: $accountTag }) {
        durableObjectsInvocationsAdaptiveGroups(limit: 10, filter: { date: $date }) {
          sum { requests responseBodySize wallTime }
        }
        durableObjectsPeriodicGroups(limit: 10, filter: { date: $date }) {
          sum { activeTime }
        }
        durableObjectsStorageGroups(limit: 10, filter: { date: $date }) {
          max { storedBytes }
        }
        workersInvocationsAdaptive(limit: 10, filter: { date: $date }) {
          sum { requests subrequests errors }
        }
        kvOperationsAdaptiveGroups(limit: 10, filter: { date: $date }) {
          dimensions { actionType }
          sum { requests }
        }
      }
    }
  }`;
  const core = await runGraphql(token, coreQuery, { accountTag: acct, date: today });

  // Optional SQLite row metrics (field availability varies by Cloudflare GraphQL schema version).
  const rowsQuery = `query($accountTag: string!, $date: Date!) {
    viewer {
      accounts(filter: { accountTag: $accountTag }) {
        durableObjectsPeriodicGroups(limit: 10, filter: { date: $date }) {
          sum { rowsRead rowsWritten }
        }
      }
    }
  }`;
  let sqliteRows: unknown;
  try {
    sqliteRows = await runGraphql(token, rowsQuery, { accountTag: acct, date: today });
  } catch (err) {
    sqliteRows = { unavailable: err instanceof Error ? err.message : String(err) };
  }

  return { date: today, core, sqliteRows };
}

async function runWebsocketEdits(
  url: string,
  wsId: string,
  sessionCookie: string,
  issues: { id: string; projectId: string }[],
  totalEdits: number,
): Promise<{ acked: number; rejected: number }> {
  const wsUrl = new URL(`/api/w/${wsId}/sync`, url);
  wsUrl.protocol = wsUrl.protocol === "https:" ? "wss:" : "ws:";
  const ws = new WebSocket(wsUrl, { headers: { cookie: sessionCookie, origin: url } });

  const pending = new Map<string, (msg: ServerMessage) => void>();
  let closed = false;
  ws.addEventListener("message", (e) => {
    const msg = JSON.parse(String(e.data)) as ServerMessage;
    if ((msg.t === "ack" || msg.t === "reject") && typeof msg.txId === "string") {
      const resolve = pending.get(msg.txId);
      if (resolve) {
        pending.delete(msg.txId);
        resolve(msg);
      }
    }
  });
  ws.addEventListener("close", () => {
    closed = true;
  });

  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("close", (e) => reject(new Error(`sync socket closed before open: ${e.code} ${e.reason}`)), { once: true });
    ws.addEventListener("error", () => reject(new Error("sync socket error before open")), { once: true });
  });

  const PIPELINE = 20;
  let acked = 0;
  let rejected = 0;

  for (let start = 0; start < totalEdits; start += PIPELINE) {
    if (closed) throw new Error(`sync socket closed after ${acked} edits`);
    const end = Math.min(start + PIPELINE, totalEdits);
    const batch: Promise<ServerMessage>[] = [];
    for (let i = start; i < end; i++) {
      const issue = issues[i % issues.length]!;
      const txId = crypto.randomUUID();
      const priority = ((i % 4) + 1) as 1 | 2 | 3 | 4;
      const p = new Promise<ServerMessage>((resolve, reject) => {
        const timer = setTimeout(() => {
          pending.delete(txId);
          reject(new Error(`timed out waiting for ack of edit ${i + 1}`));
        }, 30_000);
        pending.set(txId, (msg) => {
          clearTimeout(timer);
          resolve(msg);
        });
      });
      batch.push(p);
      ws.send(
        JSON.stringify({
          t: "tx",
          tx: {
            id: txId,
            projectId: issue.projectId,
            ops: [{ kind: "issue.update", issueId: issue.id, patch: { priority } }],
          },
        }),
      );
    }
    const results = await Promise.all(batch);
    for (const r of results) {
      if (r.t === "ack") acked++;
      else rejected++;
    }
  }

  ws.close();
  return { acked, rejected };
}

async function main(): Promise<void> {
  const startedAt = Date.now();
  const sessionCookie = explicitCookie ?? (await mintDevSession(targetUrl, userId!, devKey!));
  const commonHeaders = { Cookie: sessionCookie, [PROTOCOL_HEADER]: String(PROTOCOL_VERSION) };
  console.log(`Starting Gate 4 day simulation against ${targetUrl} (workspace ${targetWorkspaceId})`);
  console.log(`Target mix: ${edits} edits (decision 0003 planning value), ${searches} searches`);

  // 1. Health check before simulation.
  const healthRes = await fetch(`${targetUrl}/api/w/${targetWorkspaceId}/health`, { headers: commonHeaders });
  assert.equal(healthRes.status, 200, `health check failed: ${healthRes.status}`);
  const health = (await healthRes.json()) as { latestSchemaVersion: number; hosts: unknown[]; totalIssues: number };
  console.log(`Workspace health: ${health.hosts.length} host(s), ${health.totalIssues} issues, schema v${health.latestSchemaVersion}`);

  // 2. Run search workload and collect sample issues for edits.
  let searchOk = 0;
  let sampleIssues: { id: string; projectId: string }[] = [];
  for (let i = 0; i < searches; i++) {
    const q = SEARCH_QUERIES[i % SEARCH_QUERIES.length]!;
    const res = await fetch(`${targetUrl}/api/w/${targetWorkspaceId}/search?q=${encodeURIComponent(q)}`, {
      headers: commonHeaders,
    });
    if (res.ok) {
      searchOk++;
      if (sampleIssues.length === 0 && q === "") {
        const page = (await res.json()) as { issues?: { id: string; projectId: string }[] };
        sampleIssues = page.issues ?? [];
      } else {
        await res.body?.cancel();
      }
    }
  }
  console.log(`Searches completed: ${searchOk}/${searches}`);
  assert(sampleIssues.length > 0, "search returned no sample issues to edit");

  // 3. Run single-issue edit workload over WebSocket representing decision 0003's daily edit volume.
  const { acked, rejected } = await runWebsocketEdits(targetUrl, targetWorkspaceId, sessionCookie, sampleIssues, edits);
  const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
  console.log(`Edits completed: ${acked} acked, ${rejected} rejected (${elapsedSec}s total)`);
  assert.equal(rejected, 0, `${rejected} edits were rejected`);
  assert.equal(acked, edits, `expected ${edits} acked edits, got ${acked}`);

  // 4. Sign out the minted dev session if we created it.
  if (!explicitCookie) {
    await fetch(`${targetUrl}/api/auth/sign-out`, {
      method: "POST",
      headers: { ...commonHeaders, Origin: targetUrl },
    }).catch(() => undefined);
  }

  // 5. Read Cloudflare GraphQL daily usage if credentials are provided.
  if (accountId && apiToken) {
    // Wait briefly so Cloudflare Analytics ingests the final batch.
    await new Promise((r) => setTimeout(r, 15_000));
    const usage = await queryCloudflareUsage(accountId, apiToken);
    console.log("Cloudflare GraphQL daily usage:");
    console.log(JSON.stringify(usage, null, 2));
  } else {
    console.log("Skipping Cloudflare GraphQL read (pass --account-id and --api-token or set env vars).");
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
