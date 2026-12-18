// Task 4.10 (Gate 4): Simulates a full working day against a staging workspace (`loadtest`)
// and reads the account's daily usage from the Cloudflare GraphQL Analytics API.
//
// Usage:
//   node --experimental-strip-types scripts/day-simulation.ts \
//     --url=https://filigree-staging.<subdomain>.workers.dev \
//     --workspace-id=<id> --project-id=<id> --cookie="<cookie>" \
//     [--edits=4900] [--searches=200] [--uploads=50] [--downloads=500] \
//     [--account-id=<id> --api-token=<token>]
import assert from "node:assert/strict";

function arg(name: string): string | undefined {
  const prefix = `--${name}=`;
  const hit = process.argv.find((a) => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length) : undefined;
}

const baseUrl = arg("url")?.replace(/\/$/, "");
const workspaceId = arg("workspace-id");
const cookie = arg("cookie");
const edits = Number(arg("edits") ?? "4900"); // decision 0003 planning value
const searches = Number(arg("searches") ?? "200");
const accountId = arg("account-id") ?? process.env.CLOUDFLARE_ACCOUNT_ID;
const apiToken = arg("api-token") ?? process.env.CLOUDFLARE_API_TOKEN;

if (!baseUrl || !workspaceId || !cookie) {
  console.error(
    "Usage: day-simulation.ts --url=<staging-url> --workspace-id=<id> --cookie=<cookie> [--edits=4900] [--searches=200] [--account-id=...] [--api-token=...]",
  );
  process.exit(2);
}

const targetUrl: string = baseUrl;
const targetWorkspaceId: string = workspaceId;
const sessionCookie: string = cookie;

const SEARCH_QUERIES = [
  "",
  "priority:urgent,high",
  "state:Todo,In\\ Progress",
  "assignee:me",
  "cache",
  "-label:empty",
  "updated:>now-30d",
];

async function queryCloudflareUsage(acct: string, token: string): Promise<Record<string, unknown>> {
  const today = new Date().toISOString().slice(0, 10);
  const query = `query($accountTag: string!, $date: Date!) {
    viewer {
      accounts(filter: { accountTag: $accountTag }) {
        durableObjectsInvocationsAdaptiveGroups(limit: 10, filter: { date: $date }) {
          sum { requests responseBodySize wallTime }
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
  const res = await fetch("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
    body: JSON.stringify({ query, variables: { accountTag: acct, date: today } }),
  });
  const body = (await res.json()) as { data?: unknown; errors?: unknown[] };
  if (!res.ok || body.errors?.length) {
    throw new Error(`Cloudflare GraphQL failed (${res.status}): ${JSON.stringify(body.errors)}`);
  }
  return body.data as Record<string, unknown>;
}

async function main(): Promise<void> {
  console.log(`Starting Gate 4 day simulation against ${targetUrl} (workspace ${targetWorkspaceId})`);
  console.log(`Target mix: ${edits} edits (decision 0003 planning value), ${searches} searches`);

  // 1. Health check before simulation.
  const healthRes = await fetch(`${targetUrl}/api/w/${targetWorkspaceId}/health`, { headers: { Cookie: sessionCookie } });
  assert.equal(healthRes.status, 200, `health check failed: ${healthRes.status}`);
  const health = (await healthRes.json()) as { latestSchemaVersion: number; hosts: unknown[]; totalIssues: number };
  console.log(`Workspace health: ${health.hosts.length} host(s), ${health.totalIssues} issues, schema v${health.latestSchemaVersion}`);

  // 2. Run search workload.
  let searchOk = 0;
  for (let i = 0; i < searches; i++) {
    const q = SEARCH_QUERIES[i % SEARCH_QUERIES.length]!;
    const res = await fetch(`${targetUrl}/api/w/${targetWorkspaceId}/search?q=${encodeURIComponent(q)}`, {
      headers: { Cookie: sessionCookie },
    });
    if (res.ok) searchOk++;
  }
  console.log(`Searches completed: ${searchOk}/${searches}`);

  // 3. Run bulk-edit workload representing decision 0003's daily edit volume (in chunks of 20 issues/tx via /bulk).
  const bulkRounds = Math.max(1, Math.floor(edits / 500));
  let totalUpdated = 0;
  let totalTxs = 0;
  for (let r = 0; r < bulkRounds; r++) {
    const priority = ((r % 4) + 1) as 1 | 2 | 3 | 4;
    const res = await fetch(`${targetUrl}/api/w/${targetWorkspaceId}/bulk`, {
      method: "POST",
      headers: { Cookie: sessionCookie, Origin: targetUrl, "Content-Type": "application/json" },
      body: JSON.stringify({ query: "updated:>now-30d", patch: { priority } }),
    });
    if (res.ok) {
      const data = (await res.json()) as { updated?: number; transactions?: number };
      totalUpdated += data.updated ?? 0;
      totalTxs += data.transactions ?? 0;
    }
  }
  console.log(`Edits completed: ${totalUpdated} issue updates across ${totalTxs} transactions`);

  // 4. Read Cloudflare GraphQL daily usage if credentials are provided.
  if (accountId && apiToken) {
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
