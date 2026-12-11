// Drives the measurement while `wrangler tail --format json` records cpuTime for every invocation.
// Usage: node scripts/measure.ts <phase> <rounds> <out.json> [bucket regex]
//   Buckets run round-robin (round i of every bucket, then round i+1), so drift over time spreads evenly.
//   Snapshot buckets are HTTP GETs through the Worker; catch-up buckets are `pull` messages on one
//   hibernatable WebSocket (only the Durable Object runs for those).
// Cursors for round i of n are spread evenly across the rows that still give a full page.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { BASE, call, ISSUES_LOADED, KEY, RUN_ID, SYNCLOG_INSERTS, SYNCLOG_UPDATES, webProject } from "./common.ts";

const [phase = "m", roundsArg = "50", out = "", filter = ""] = process.argv.slice(2);
const rounds = Number(roundsArg);
if (!out) throw new Error("out file required");

const INSERT_REGION: [number, number] = [0, SYNCLOG_INSERTS]; // `after` values: sync_id > after
const UPDATE_REGION: [number, number] = [SYNCLOG_INSERTS, SYNCLOG_INSERTS + SYNCLOG_UPDATES];

const web = webProject();
const loaded = [...web.issues].sort((a, b) => a.number - b.number).slice(0, ISSUES_LOADED);
const sortedIds = loaded.map((i) => i.id).sort(); // SQLite BINARY order == JS order for these ASCII ids
const visible = web.allProjectIds.join(","); // all 8 projects of `large`; only WEB's rows are loaded

type Bucket = { kind: string; size: number };
const SIZES = (process.env.SIZES ?? "250,500,1000,2000").split(",").map(Number);
let buckets: Bucket[] = [
  ...SIZES.map((size) => ({ kind: "snap", size })),
  ...SIZES.map((size) => ({ kind: "snaprpc", size })),
  ...SIZES.map((size) => ({ kind: "catchup-ins", size })),
  ...SIZES.map((size) => ({ kind: "catchup-upd", size })),
  ...SIZES.map((size) => ({ kind: "snap-sparse8", size })),
  ...SIZES.map((size) => ({ kind: "snap-naive", size })),
];
if (filter) buckets = buckets.filter((b) => new RegExp(filter).test(`${b.kind}:${b.size}`));

/** Position i of n spread evenly over [lo, hi]. */
const spread = (i: number, n: number, lo: number, hi: number) => Math.round(lo + ((hi - lo) * (i + 0.5)) / n);
const cursorFor = (afterIndex: number) => btoa(JSON.stringify({ entityIndex: 4, afterId: sortedIds[afterIndex - 1] ?? "" }));

type Rec = {
  runId: string; phase: string; kind: string; size: number; i: number; rid: string; at: string;
  status: number; bytes: number; clientMs: number; items: number; more: boolean | null; cursorIndex: number;
};
const recs: Rec[] = existsSync(out) ? (JSON.parse(readFileSync(out, "utf8")) as Rec[]) : [];
// Live tail can sample when events arrive fast; pacing keeps the capture complete (checked in analyze.ts).
const DELAY_MS = Number(process.env.DELAY_MS ?? "500");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---- one WebSocket for every catch-up pull ----
let ws: WebSocket | null = null;
let waiter: ((text: string) => void) | null = null;
async function socket(): Promise<WebSocket> {
  if (ws && ws.readyState === WebSocket.OPEN) return ws;
  const url = `${BASE.replace(/^http/, "ws")}/ws?label=${encodeURIComponent(`${RUN_ID}:ws-open:${phase}`)}&rid=${RUN_ID}-${phase}-wsopen-${Date.now()}&visible=${visible}`;
  // Node's WebSocket (undici) takes extra request headers in its init dictionary.
  const s = new WebSocket(url, { headers: { "x-spike-key": KEY } } as unknown as string[]);
  await new Promise<void>((resolve, reject) => {
    s.addEventListener("open", () => resolve(), { once: true });
    s.addEventListener("error", (e) => reject(new Error(`ws error ${String((e as ErrorEvent).message ?? e)}`)), { once: true });
  });
  s.addEventListener("message", (ev) => {
    const w = waiter;
    waiter = null;
    w?.(typeof ev.data === "string" ? ev.data : Buffer.from(ev.data as ArrayBuffer).toString("utf8"));
  });
  s.addEventListener("close", (ev) => console.error(`ws closed ${ev.code} ${ev.reason}`));
  ws = s;
  return s;
}

async function one(b: Bucket, i: number): Promise<void> {
  const rid = `${RUN_ID}-${phase}-${b.kind}-${b.size}-${i}`;
  const label = `${RUN_ID}:${b.kind}:${b.size}:${phase}`;
  if (DELAY_MS) await sleep(DELAY_MS);
  let status = 0;
  let text = "";
  let cursorIndex = -1;
  const at = new Date().toISOString();
  const t0 = performance.now();
  if (b.kind.startsWith("snap")) {
    const sparse = b.kind === "snap-sparse8";
    // Sparse pages step over ~8 rows per row returned, so their cursors must leave 8 x size rows behind them.
    const span = sparse ? Math.min(ISSUES_LOADED - 1, b.size * 8) : b.size;
    cursorIndex = spread(i, rounds, 1, Math.max(1, ISSUES_LOADED - span)); // >= 1: a mid-snapshot page
    const route = b.kind === "snaprpc" ? "/snapshot-rpc" : sparse ? "/snapshot-sparse" : b.kind === "snap-naive" ? "/snapshot-naive" : "/snapshot";
    const path = `${route}?label=${encodeURIComponent(label)}&rid=${rid}&limit=${b.size}&visible=${visible}&mod=8&cursor=${encodeURIComponent(cursorFor(cursorIndex))}`;
    const res = await call(path);
    text = await res.text();
    status = res.status;
  } else {
    const [lo, hi] = b.kind === "catchup-ins" ? INSERT_REGION : UPDATE_REGION;
    cursorIndex = spread(i, rounds, lo, hi - b.size);
    const s = await socket();
    const reply = new Promise<string>((resolve) => (waiter = resolve));
    s.send(JSON.stringify({ t: "pull", after: cursorIndex, limit: b.size, label, rid }));
    text = await Promise.race([reply, sleep(15000).then(() => "")]);
    status = text ? 200 : 0;
  }
  const clientMs = performance.now() - t0;
  let items = -1;
  let more: boolean | null = null;
  try {
    const body = JSON.parse(text) as { entities?: { rows: unknown[] }[]; changes?: unknown[]; more?: boolean };
    items = body.entities?.[0]?.rows.length ?? body.changes?.length ?? -1;
    more = body.more ?? null;
  } catch {
    console.error(`${rid}: status ${status} ${text.slice(0, 120)}`);
  }
  recs.push({ runId: RUN_ID, phase, kind: b.kind, size: b.size, i, rid, at, status, bytes: Buffer.byteLength(text), clientMs, items, more, cursorIndex });
}

for (let i = 0; i < rounds; i++) {
  for (const b of buckets) await one(b, i);
  writeFileSync(out, JSON.stringify(recs));
  console.log(`round ${i + 1}/${rounds}`);
}
ws?.close(1000, "done");
writeFileSync(out, JSON.stringify(recs));
console.log(`${recs.length} records in ${out}`);
