// CATCHUP_MAX arithmetic from the measured per-invocation CPU (results/invocations-*.csv).
// Usage: node scripts/catchupmax.ts <invocations.csv> <SNAPSHOT_PAGE_SIZE> <CATCHUP_BATCH> <projectRows>
//
// Cost of a resnapshot of a project with R visible rows: ceil(R / S) snapshot requests, each costing the mean
// CPU of one request (Worker + Durable Object invocation) at page size S.
// Cost of catching up N changes: ceil(N / B) `pull` messages, each costing the mean Durable Object CPU of one
// catch-up batch of size B. Break-even N* = (R / S) * snapCpu / catchupCpu * B.
// The per-row slope of a least-squares line over all four sizes is printed as a cross-check, because
// tail cpuTime is whole milliseconds and the means of small values carry that rounding (decision 0002 gives
// the break-even as a range for this reason, with a GraphQL-p50 estimate as the upper end).
import { readFileSync } from "node:fs";

const [csvFile = "", sArg = "500", bArg = "500", rArg = "5000"] = process.argv.slice(2);
const S = Number(sArg);
const B = Number(bArg);
const R = Number(rArg);
const rows = readFileSync(csvFile, "utf8").trim().split("\n").slice(1).map((l) => l.split(","));
// columns: runId,phase,kind,size,i,rid,role,event,cpuTime,wallTime,outcome,bytes,items,more,status,clientMs
type Inv = { kind: string; size: number; rid: string; role: string; cpu: number; bytes: number };
const invs: Inv[] = rows.map((c) => ({ kind: c[2] ?? "", size: Number(c[3]), rid: c[5] ?? "", role: c[6] ?? "", cpu: Number(c[8]), bytes: Number(c[11]) }));

/**
 * Mean CPU per request (sum over the request's invocations). Only complete requests count: the object's trace
 * item must be present, and for HTTP (snapshot) requests the Worker's too, so a lost trace item cannot
 * understate the total.
 */
function perRequest(kind: string, size: number): { mean: number; n: number; bytes: number } {
  const byRid = new Map<string, Inv[]>();
  for (const i of invs.filter((x) => x.kind === kind && x.size === size)) byRid.set(i.rid, [...(byRid.get(i.rid) ?? []), i]);
  const totals = [...byRid.values()].filter((l) => l.some((i) => i.role === "do") && (kind.startsWith("catchup") || l.some((i) => i.role === "worker"))).map((l) => l.reduce((s, i) => s + i.cpu, 0));
  const bytes = [...byRid.values()].map((l) => l[0]?.bytes ?? 0);
  return { mean: totals.reduce((a, c) => a + c, 0) / totals.length, n: totals.length, bytes: bytes.reduce((a, c) => a + c, 0) / bytes.length };
}

function slope(kind: string): { perRowUs: number; interceptMs: number } {
  const pts = [250, 500, 1000, 2000].map((size) => [size, perRequest(kind, size).mean] as const);
  const mx = pts.reduce((a, [x]) => a + x, 0) / pts.length;
  const my = pts.reduce((a, [, y]) => a + y, 0) / pts.length;
  const b = pts.reduce((a, [x, y]) => a + (x - mx) * (y - my), 0) / pts.reduce((a, [x]) => a + (x - mx) ** 2, 0);
  return { perRowUs: b * 1000, interceptMs: my - b * mx };
}

const snap = perRequest("snap", S);
console.log(`resnapshot: R = ${R} rows, S = ${S}: ${Math.ceil(R / S)} requests x ${snap.mean.toFixed(2)} ms (n=${snap.n}) = ${(Math.ceil(R / S) * snap.mean).toFixed(1)} ms CPU, ${((R / S) * snap.bytes / 1e6).toFixed(2)} MB`);
for (const kind of ["catchup-upd", "catchup-ins"]) {
  const c = perRequest(kind, B);
  const nStar = (R / S) * (snap.mean / c.mean) * B;
  const bytesStar = ((R / S) * snap.bytes) / (c.bytes / B);
  console.log(`${kind}: B = ${B}: ${c.mean.toFixed(2)} ms per pull (n=${c.n}), ${(c.bytes / B).toFixed(0)} bytes per change -> CPU break-even N* = ${R}/${S} x ${snap.mean.toFixed(2)}/${c.mean.toFixed(2)} x ${B} = ${nStar.toFixed(0)} changes; bytes break-even ${bytesStar.toFixed(0)} changes`);
}
for (const kind of ["snap", "catchup-upd", "catchup-ins"]) {
  const { perRowUs, interceptMs } = slope(kind);
  console.log(`fit ${kind}: ${perRowUs.toFixed(2)} us per row + ${interceptMs.toFixed(2)} ms per request`);
}
const s = slope("snap");
for (const kind of ["catchup-upd", "catchup-ins"]) {
  const c = slope(kind);
  const snapCost = Math.ceil(R / S) * (s.interceptMs + (s.perRowUs / 1000) * S);
  const perPull = c.interceptMs + (c.perRowUs / 1000) * B;
  console.log(`fit-based break-even (${kind}): ${snapCost.toFixed(1)} ms / ${perPull.toFixed(2)} ms per pull x ${B} = ${((snapCost / perPull) * B).toFixed(0)} changes`);
}
