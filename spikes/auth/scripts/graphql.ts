// Cross-check of the Tail Worker numbers with Cloudflare's GraphQL Analytics API (every invocation, CPU in µs,
// but only as quantiles per time window and script, not per route). Each load bucket ran alone in its window
// (results/windows.jsonl, written by scripts/load.ts). Callback windows also contain the sign-in/social request
// that starts each synthetic callback, so half their invocations are that lighter route.
// Usage: node scripts/graphql.ts   (CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID set; prints no credentials)
import { readFileSync, writeFileSync } from "node:fs";

const token = process.env.CLOUDFLARE_API_TOKEN ?? "";
const account = process.env.CLOUDFLARE_ACCOUNT_ID ?? "";
const QUERY = `query($a: String!, $from: Time!, $to: Time!) { viewer { accounts(filter: { accountTag: $a }) {
  w: workersInvocationsAdaptive(limit: 10, filter: { scriptName: "filigree-staging", datetime_geq: $from, datetime_leq: $to }) {
    sum { requests } quantiles { cpuTimeP50 cpuTimeP99 cpuTimeP999 } max { cpuTime } } } } }`;

const windows = readFileSync(new URL("../results/windows.jsonl", import.meta.url), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { run: string; start: string; end: string });
const out = ["| window (bucket:variant) | invocations | CPU p50 (ms) | CPU p99 (ms) | p99.9 (ms) | max (ms) |", "|---|---|---|---|---|---|"];
const ms = (us: number | undefined) => (us === undefined ? "-" : (us / 1000).toFixed(2));
for (const w of windows) {
  const res = await fetch("https://api.cloudflare.com/client/v4/graphql", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ query: QUERY, variables: { a: account, from: w.start, to: w.end } }),
  });
  const body = (await res.json()) as { data?: { viewer: { accounts: { w: { sum: { requests: number }; quantiles: Record<string, number>; max: { cpuTime: number } }[] }[] } }; errors?: unknown };
  const g = body.data?.viewer.accounts[0]?.w[0];
  out.push(g ? `| ${w.run.replace(/^m[23]?:/, "")}${w.run.startsWith("m2:") ? " (2nd deploy)" : w.run.startsWith("m3:") ? " (3rd deploy)" : ""} | ${g.sum.requests} | ${ms(g.quantiles.cpuTimeP50)} | ${ms(g.quantiles.cpuTimeP99)} | ${ms(g.quantiles.cpuTimeP999)} | ${ms(g.max.cpuTime)} |` : `| ${w.run} | error ${JSON.stringify(body.errors).slice(0, 160)} | | | | |`);
}
writeFileSync(new URL("../results/graphql-crosscheck.md", import.meta.url), `# GraphQL cross-check (workersInvocationsAdaptive, filigree-staging)\n\n${out.join("\n")}\n`);
console.log(out.join("\n"));
