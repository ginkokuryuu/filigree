// Cross-check of the tail numbers with Cloudflare's GraphQL Analytics API, which counts every invocation
// (the live tail never delivered about a third of the Durable Object trace items) and reports cpuTime in
// microseconds, but only as quantiles per time window. So each checked bucket ran alone in its own window
// (results/graphql-windows.jsonl, written by the block run described in the task report).
// Usage: node scripts/graphql.ts <windows.jsonl>   (CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID set)
// Durable Object rows come back with scriptName "__unknown__", so they are grouped by namespaceId; the spike's
// namespace is the one whose invocation count matches the window's requests.
import { readFileSync } from "node:fs";

const token = process.env.CLOUDFLARE_API_TOKEN ?? "";
const account = process.env.CLOUDFLARE_ACCOUNT_ID ?? "";

const QUERY = `query($a: String!, $from: Time!, $to: Time!) { viewer { accounts(filter: { accountTag: $a }) {
  worker: workersInvocationsAdaptive(limit: 10, filter: { scriptName: "filigree-spike-snapshot", datetime_geq: $from, datetime_leq: $to }) {
    sum { requests } quantiles { cpuTimeP50 cpuTimeP99 } max { cpuTime } dimensions { status } }
  durableObject: durableObjectsInvocationsAdaptiveGroups(limit: 10, filter: { datetime_geq: $from, datetime_leq: $to }) {
    sum { requests } quantiles { cpuTimeP50 cpuTimeP99 cpuTimeP999 } dimensions { scriptName namespaceId } }
} } }`;

type Group = { sum: { requests: number }; quantiles: Record<string, number>; max?: { cpuTime: number }; dimensions: Record<string, string> };

const windows = readFileSync(process.argv[2] ?? "", "utf8").trim().split("\n").map((l) => JSON.parse(l) as { bucket: string; start: string; end: string });
console.log("| bucket | invocation | invocations | CPU p50 (ms) | CPU p99 (ms) | max or p99.9 (ms) |");
console.log("|---|---|---|---|---|---|");
for (const w of windows) {
  const res = await fetch("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ query: QUERY, variables: { a: account, from: w.start, to: w.end } }),
  });
  const body = (await res.json()) as { data?: { viewer: { accounts: { worker: Group[]; durableObject: Group[] }[] } }; errors?: unknown };
  const acc = body.data?.viewer.accounts[0];
  if (!acc) {
    console.log(`| ${w.bucket} | error | ${JSON.stringify(body.errors).slice(0, 200)} | | | |`); // never prints the token
    continue;
  }
  const ms = (us: number | undefined) => (us === undefined ? "-" : (us / 1000).toFixed(2));
  for (const g of acc.worker) {
    console.log(`| ${w.bucket} | Worker (${g.dimensions.status}) | ${g.sum.requests} | ${ms(g.quantiles.cpuTimeP50)} | ${ms(g.quantiles.cpuTimeP99)} | max ${ms(g.max?.cpuTime)} |`);
  }
  for (const g of acc.durableObject) {
    console.log(`| ${w.bucket} | Durable Object (ns ${g.dimensions.namespaceId?.slice(0, 8)}) | ${g.sum.requests} | ${ms(g.quantiles.cpuTimeP50)} | ${ms(g.quantiles.cpuTimeP99)} | p99.9 ${ms(g.quantiles.cpuTimeP999)} |`);
  }
}
