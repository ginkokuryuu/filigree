// First-request (cold) samples. Run once after each fresh `wrangler deploy` (a new version restarts the
// isolate and the Durable Object). Usage: node scripts/cold.ts <cycle> <snapSize> <catchupSize> <out.json>
//   1. one snapshot page through the Worker: the first request the new version and the object see;
//   2. open a WebSocket, stay idle IDLE_MS (default 75 s) so the object hibernates, then send one
//      insert-heavy `pull`: the wake-from-hibernation case of Task 1.7's catch-up.
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { BASE, call, ISSUES_LOADED, KEY, RUN_ID, SYNCLOG_INSERTS, webProject } from "./common.ts";

const [cycle = "0", snapSize = "500", catchupSize = "500", out = ""] = process.argv.slice(2);
if (!out) throw new Error("out file required");
const IDLE_MS = Number(process.env.IDLE_MS ?? "75000");
const web = webProject();
const sortedIds = [...web.issues].sort((a, b) => a.number - b.number).slice(0, ISSUES_LOADED).map((i) => i.id).sort();
const visible = web.allProjectIds.join(",");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const recs = existsSync(out) ? (JSON.parse(readFileSync(out, "utf8")) as unknown[]) : [];
const c = Number(cycle);

// 1. snapshot page, cursor varies per cycle
{
  const size = Number(snapSize);
  const k = 1 + ((c * 397) % (ISSUES_LOADED - size));
  const rid = `${RUN_ID}-cold-snap-${size}-${c}`;
  const label = `${RUN_ID}:snap:${size}:cold`;
  const cursor = btoa(JSON.stringify({ entityIndex: 4, afterId: sortedIds[k - 1] ?? "" }));
  const t0 = performance.now();
  const res = await call(`/snapshot?label=${encodeURIComponent(label)}&rid=${rid}&limit=${size}&visible=${visible}&cursor=${encodeURIComponent(cursor)}`);
  const text = await res.text();
  recs.push({ runId: RUN_ID, phase: "cold", kind: "snap", size, i: c, rid, at: new Date().toISOString(), status: res.status, bytes: Buffer.byteLength(text), clientMs: performance.now() - t0, items: (JSON.parse(text) as { entities: { rows: unknown[] }[] }).entities[0]?.rows.length ?? -1, more: null, cursorIndex: k });
}

// 2. catch-up pull after the object hibernated
{
  const size = Number(catchupSize);
  const after = (c * 211) % (SYNCLOG_INSERTS - size);
  const rid = `${RUN_ID}-cold-catchup-ins-${size}-${c}`;
  const label = `${RUN_ID}:catchup-ins:${size}:cold`;
  const url = `${BASE.replace(/^http/, "ws")}/ws?label=${encodeURIComponent(`${RUN_ID}:ws-open:cold`)}&rid=${RUN_ID}-cold-wsopen-${c}&visible=${visible}`;
  const ws = new WebSocket(url, { headers: { "x-spike-key": KEY } } as unknown as string[]);
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("ws error")), { once: true });
  });
  await sleep(IDLE_MS);
  const reply = new Promise<string>((resolve) => ws.addEventListener("message", (ev) => resolve(String(ev.data)), { once: true }));
  const t0 = performance.now();
  ws.send(JSON.stringify({ t: "pull", after, limit: size, label, rid }));
  const text = await Promise.race([reply, sleep(15000).then(() => "")]);
  const body = text ? (JSON.parse(text) as { changes: unknown[]; more: boolean }) : null;
  recs.push({ runId: RUN_ID, phase: "cold", kind: "catchup-ins", size, i: c, rid, at: new Date().toISOString(), status: text ? 200 : 0, bytes: Buffer.byteLength(text), clientMs: performance.now() - t0, items: body?.changes.length ?? -1, more: body?.more ?? null, cursorIndex: after });
  ws.close(1000, "done");
}
writeFileSync(out, JSON.stringify(recs));
console.log(`cold cycle ${c}: ${recs.length} records in ${out}`);
