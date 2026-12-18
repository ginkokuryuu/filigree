// Task 4.10 (Gate 4): Simulates a full working day against a staging workspace (`loadtest`)
// and reads the account's daily usage from the Cloudflare GraphQL Analytics API.
//
// Usage:
//   DEV_ENDPOINTS_KEY=... CLOUDFLARE_ACCOUNT_ID=... CLOUDFLARE_API_TOKEN=... \
//   node scripts/day-simulation.ts --url=https://filigree-staging.<subdomain>.workers.dev \
//     --workspace-id=<id> --user=<ownerUserId> [--edits=4900] [--searches=200]
import assert from "node:assert/strict";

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

async function mintDevSession(url: string, uid: string, key: string): Promise<string> {
  const res = await fetch(`${url}/api/dev/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: url, "X-Dev-Key": key },
    body: JSON.stringify({ userId: uid }),
  });
  if (!res.ok) throw new Error(`POST /api/dev/session failed (${res.status}): ${await res.text()}`);
  const data = (await res.json()) as { token?: string };
  assert(typeof data.token === "string" && data.token.length > 0, "dev session returned no token");
  return `__Host-filigree_session=${data.token}`;
}

async function queryCloudflareUsage(acct: string, token: string): Promise<Record<string, unknown>> {
  const today = new Date().toISOString().slice(0, 10);
  const query = `query($accountTag: string!, $date: Date!) {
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
  const sessionCookie = explicitCookie ?? (await mintDevSession(targetUrl, userId!, devKey!));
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

  // 3. Run bulk-edit workload representing decision 0003's daily edit volume (20 issues/tx via /bulk).
  // `loadtest` has 5,000 issues; query a ~500-issue slice (priority:urgent,high or all) and iterate until >= edits.
  let totalUpdated = 0;
  let totalTxs = 0;
  let round = 0;
  while (totalUpdated < edits && round < 20) {
    const priority = ((round % 4) + 1) as 1 | 2 | 3 | 4;
    const res = await fetch(`${targetUrl}/api/w/${targetWorkspaceId}/bulk`, {
      method: "POST",
      headers: { Cookie: sessionCookie, Origin: targetUrl, "Content-Type": "application/json" },
      body: JSON.stringify({ query: "state:Todo", patch: { priority } }),
    });
    if (!res.ok) {
      throw new Error(`POST /bulk failed (${res.status}): ${await res.text()}`);
    }
    const data = (await res.json()) as { matched?: number; updated?: number; transactions?: number };
    const u = data.updated ?? 0;
    totalUpdated += u;
    totalTxs += data.transactions ?? 0;
    round++;
    if (u === 0) break;
  }
  console.log(`Edits completed: ${totalUpdated} issue updates across ${totalTxs} transactions (${round} bulk rounds)`);

  // 4. Sign out the minted dev session if we created it.
  if (!explicitCookie) {
    await fetch(`${targetUrl}/api/auth/sign-out`, {
      method: "POST",
      headers: { Cookie: sessionCookie, Origin: targetUrl },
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
