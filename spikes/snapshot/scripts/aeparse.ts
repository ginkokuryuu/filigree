// Reads the Tail Worker's Analytics Engine points back (SQL API) and compares them with the live tail capture.
// Usage: node scripts/aeparse.ts <runId> <measure.json> <tail.json>   (CLOUDFLARE_API_TOKEN/ACCOUNT_ID set)
// Prints, per invocation role, how many requests each source has a trace item for, and the CPU each reports
// for the same invocation (they must match: both are the same TraceItem.cpuTime).
import { readFileSync, writeFileSync } from "node:fs";
import { parseTail } from "./tailparse.ts";

const [runId = "", measureFile = "", tailFile = ""] = process.argv.slice(2);
const token = process.env.CLOUDFLARE_API_TOKEN ?? "";
const account = process.env.CLOUDFLARE_ACCOUNT_ID ?? "";

const sql = `SELECT blob1 AS rid, blob2 AS role, blob3 AS event, blob4 AS outcome, double1 AS cpuTime, double2 AS wallTime, _sample_interval AS si
  FROM filigree_spike_snapshot WHERE index1 = '${runId}' AND timestamp > NOW() - INTERVAL '1' DAY FORMAT JSON`;
const res = await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/analytics_engine/sql`, {
  method: "POST",
  headers: { authorization: `Bearer ${token}` },
  body: sql,
});
const text = await res.text();
if (!res.ok) throw new Error(`AE SQL HTTP ${res.status}: ${text.slice(0, 300)}`);
type Point = { rid: string; role: string; event: string; outcome: string; cpuTime: number; wallTime: number; si: number };
const points = (JSON.parse(text) as { data: Point[] }).data.map((p) => ({ ...p, cpuTime: Number(p.cpuTime), wallTime: Number(p.wallTime), si: Number(p.si) }));
writeFileSync(new URL(`../results/ae-${runId}.json`, import.meta.url), JSON.stringify(points));

type Rec = { rid: string; kind: string; size: number };
const recs = JSON.parse(readFileSync(measureFile, "utf8")) as Rec[];
const live = parseTail(tailFile).filter((i) => i.rid.startsWith(`${runId}-`));
const key = (rid: string, role: string) => `${rid}|${role}`;
const ae = new Map(points.map((p) => [key(p.rid, p.role), p]));
const lv = new Map(live.map((i) => [key(i.rid, i.role), i]));
console.log(`AE points for ${runId}: ${points.length} (sample intervals: ${[...new Set(points.map((p) => p.si))].join(",")})`);
for (const role of ["worker", "do"]) {
  const expected = recs.filter((r) => role === "do" || !r.kind.startsWith("catchup"));
  const inAe = expected.filter((r) => ae.has(key(r.rid, role))).length;
  const inLive = expected.filter((r) => lv.has(key(r.rid, role))).length;
  const both = expected.filter((r) => ae.has(key(r.rid, role)) && lv.has(key(r.rid, role)));
  const mismatched = both.filter((r) => ae.get(key(r.rid, role))?.cpuTime !== lv.get(key(r.rid, role))?.cpuTime).length;
  console.log(`${role}: expected ${expected.length}, Tail Worker ${inAe}, live tail ${inLive}, both ${both.length}, cpuTime differs in ${mismatched}`);
}
