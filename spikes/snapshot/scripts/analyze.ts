// Joins measure.ts records with the `wrangler tail` capture by rid and prints per-bucket CPU tables.
// Usage: node scripts/analyze.ts <measure.json> <tail.json> <phases> [--take N] [--csv out.csv] [--summary out.json]
//   <phases> is a comma list (e.g. "m,m2"), records kept in send order.
//   --take N keeps, per bucket, the first N requests (in send order) whose Durable Object trace item arrived.
//   Live tail never delivered about a third of the Durable Object trace items (the same ones were missing
//   from two tail sessions run side by side), so the measurement sent extra rounds and takes the first 50.
// Percentiles are nearest-rank: p(q) = sorted[ceil(q * n) - 1]. With n = 50, p99 is the 50th value, i.e. the max.
// Every request is kept: nothing is dropped as warm-up. Round 0 (the first request of each bucket) is listed
// separately so first-request outliers are visible.
import { readFileSync, writeFileSync } from "node:fs";
import { parseTail, type Invocation } from "./tailparse.ts";

const args = process.argv.slice(2);
const opt = (name: string) => (args.indexOf(name) >= 0 ? args[args.indexOf(name) + 1] : undefined);
const [measureFile = "", tailFile = "", phase = "m"] = args;
const phases = phase.split(",");
const take = Number(opt("--take") ?? "0");
const csvOut = opt("--csv");
const summaryOut = opt("--summary");

type Rec = { runId: string; phase: string; kind: string; size: number; i: number; rid: string; status: number; bytes: number; clientMs: number; items: number; more: boolean | null };
const sent = (JSON.parse(readFileSync(measureFile, "utf8")) as Rec[]).filter((r) => phases.includes(r.phase));
const byRid = new Map<string, Invocation[]>();
for (const inv of parseTail(tailFile)) {
  if (!inv.rid) continue;
  const list = byRid.get(inv.rid) ?? [];
  list.push(inv);
  byRid.set(inv.rid, list);
}

const hasDo = (r: Rec) => (byRid.get(r.rid) ?? []).some((i) => i.role === "do");
const sentPerBucket = new Map<string, number>();
for (const r of sent) sentPerBucket.set(`${r.kind}:${r.size}`, (sentPerBucket.get(`${r.kind}:${r.size}`) ?? 0) + 1);
const recs = take
  ? [...new Set(sent.map((r) => `${r.kind}:${r.size}`))].flatMap((b) => sent.filter((r) => `${r.kind}:${r.size}` === b && hasDo(r)).slice(0, take))
  : sent;

const sorted = (xs: number[]) => [...xs].sort((a, b) => a - b);
const q = (xs: number[], p: number) => sorted(xs)[Math.max(0, Math.ceil(p * xs.length) - 1)] ?? NaN;
const mean = (xs: number[]) => (xs.length ? xs.reduce((a, c) => a + c, 0) / xs.length : NaN);

const buckets = [...new Set(recs.map((r) => `${r.kind}:${r.size}`))];
const csv: string[] = ["runId,phase,kind,size,i,rid,role,event,cpuTime,wallTime,outcome,bytes,items,more,status,clientMs"];
const summary: Record<string, unknown>[] = [];
console.log(`run=${recs[0]?.runId} phases=${phase} take=${take || "all"}; CPU and wall time in ms (wrangler tail, integer ms)`);
console.log("| bucket | invocation | n (captured/sent) | CPU p50 | CPU p90 | CPU p99 | CPU max | CPU mean | wall p50 | wall p99 | outcomes | bytes/response (median, max) | items | client ms p50 |");
console.log("|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
for (const b of buckets) {
  const rs = recs.filter((r) => `${r.kind}:${r.size}` === b);
  const bytes = rs.map((r) => r.bytes);
  const items = [...new Set(rs.map((r) => r.items))].join("/");
  const per = (role: string) => rs.flatMap((r) => (byRid.get(r.rid) ?? []).filter((i) => i.role === role));
  const lines: { name: string; cpu: number[]; wall: number[]; outcomes: string }[] = [];
  for (const role of ["worker", "do"]) {
    const invs = per(role);
    if (invs.length === 0) continue;
    const outcomes = Object.entries(invs.reduce<Record<string, number>>((acc, i) => ({ ...acc, [i.outcome]: (acc[i.outcome] ?? 0) + 1 }), {}))
      .map(([k, v]) => `${k}:${v}`)
      .join(" ");
    lines.push({ name: role === "worker" ? "Worker" : "Durable Object", cpu: invs.map((i) => i.cpuTime), wall: invs.map((i) => i.wallTime), outcomes });
  }
  // The 10 ms limit applies to each invocation; "worst" is the larger of the request's invocations.
  const complete = rs.filter((r) => {
    const invs = byRid.get(r.rid) ?? [];
    return invs.some((i) => i.role === "do") && (r.kind.startsWith("catchup") || invs.some((i) => i.role === "worker"));
  });
  const worst = complete.map((r) => Math.max(...(byRid.get(r.rid) ?? []).map((i) => i.cpuTime)));
  if (lines.length > 1) lines.push({ name: "worst invocation per request", cpu: worst, wall: [], outcomes: "" });
  for (const l of lines) {
    console.log(
      `| ${b} | ${l.name} | ${l.cpu.length}/${rs.length} | ${q(l.cpu, 0.5)} | ${q(l.cpu, 0.9)} | ${q(l.cpu, 0.99)} | ${Math.max(...l.cpu)} | ${mean(l.cpu).toFixed(2)} | ${l.wall.length ? q(l.wall, 0.5) : ""} | ${l.wall.length ? q(l.wall, 0.99) : ""} | ${l.outcomes} | ${q(bytes, 0.5)}, ${Math.max(...bytes)} | ${items} | ${q(rs.map((r) => r.clientMs), 0.5).toFixed(0)} |`,
    );
  }
  const doLine = lines.find((l) => l.name === "Durable Object");
  const wLine = lines.find((l) => l.name === "Worker");
  summary.push({
    bucket: b, sent: sentPerBucket.get(b), used: rs.length, captured: complete.length,
    worst: { p50: q(worst, 0.5), p90: q(worst, 0.9), p99: q(worst, 0.99), max: Math.max(...worst), mean: mean(worst) },
    do: doLine && { p50: q(doLine.cpu, 0.5), p99: q(doLine.cpu, 0.99), max: Math.max(...doLine.cpu), wallP50: q(doLine.wall, 0.5), wallP99: q(doLine.wall, 0.99) },
    worker: wLine && { p50: q(wLine.cpu, 0.5), p99: q(wLine.cpu, 0.99), max: Math.max(...wLine.cpu) },
    bytesMedian: q(bytes, 0.5), bytesMax: Math.max(...bytes), items, clientMsP50: q(rs.map((r) => r.clientMs), 0.5),
    round0: (byRid.get(sent.find((r) => `${r.kind}:${r.size}` === b && r.i === 0 && r.phase === phases[0])?.rid ?? "") ?? []).map((i) => ({ role: i.role, cpuTime: i.cpuTime, wallTime: i.wallTime })),
    nonOk: rs.filter((r) => r.status !== 200).length,
  });
  for (const r of rs) {
    for (const i of byRid.get(r.rid) ?? []) {
      csv.push([r.runId, r.phase, r.kind, r.size, r.i, r.rid, i.role, i.event, i.cpuTime, i.wallTime, i.outcome, r.bytes, r.items, r.more, r.status, r.clientMs.toFixed(1)].join(","));
    }
  }
}
console.log("\nRound 0 (first request of each bucket in this run; [] = its Durable Object trace item never arrived):");
for (const s of summary) console.log(`  ${s.bucket}: ${JSON.stringify(s.round0)}`);
const missing = sent.filter((r) => !hasDo(r));
console.log(`\nsent ${sent.length}; without a Durable Object trace item: ${missing.length}`);
for (const [b, n] of sentPerBucket) console.log(`  ${b}: sent ${n}, with DO trace ${sent.filter((r) => `${r.kind}:${r.size}` === b && hasDo(r)).length}`);
console.log(`non-200 responses: ${sent.filter((r) => r.status !== 200).length}`);
if (csvOut) writeFileSync(csvOut, `${csv.join("\n")}\n`);
if (summaryOut) writeFileSync(summaryOut, JSON.stringify(summary, null, 1));

// Bias check for the missing trace items: compare what is known for every request (the Worker invocation's
// wall time for HTTP buckets, which contains the object's work; the client round trip for WebSocket buckets)
// between requests whose Durable Object trace item arrived and those whose did not.
console.log("\nbias check (median ms, with DO trace vs without; n in brackets):");
for (const b of sentPerBucket.keys()) {
  const rs = sent.filter((r) => `${r.kind}:${r.size}` === b);
  const metric = (r: Rec) =>
    b.startsWith("catchup") ? r.clientMs : ((byRid.get(r.rid) ?? []).find((i) => i.role === "worker")?.wallTime ?? NaN);
  const yes = rs.filter(hasDo).map(metric).filter((x) => !Number.isNaN(x));
  const no = rs.filter((r) => !hasDo(r)).map(metric).filter((x) => !Number.isNaN(x));
  const what = b.startsWith("catchup") ? "client round trip" : "Worker wall time";
  console.log(`  ${b} (${what}): ${q(yes, 0.5).toFixed(0)} [${yes.length}] vs ${no.length ? q(no, 0.5).toFixed(0) : "-"} [${no.length}]`);
}
