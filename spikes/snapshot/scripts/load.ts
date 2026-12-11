// Throwaway loader. Usage (SPIKE_URL, SPIKE_KEY, RUN_ID set):
//   node scripts/load.ts setup
//   node scripts/load.ts issues <from> <to> <batch>          WEB's issues [from, to) by issue number
//   node scripts/load.ts synclog-inserts <from> <to> <batch> insert Changes: data = the full issue row
//   node scripts/load.ts synclog-updates <from> <to> <batch> update Changes: data = one changed field (WEB activity)
// Every response's rowsWritten (sum of cursor.rowsWritten in the object) is appended to results/rows-written.json.
import { readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { call, RUN_ID, toIssue15, webProject } from "./common.ts";

const LEDGER = new URL("../results/rows-written.json", import.meta.url);
type Entry = { runId: string; at: string; step: string; batch: number; rows: number; rowsWritten: number; status: number; clientMs: number; rid: string };
const ledger: Entry[] = existsSync(LEDGER) ? (JSON.parse(readFileSync(LEDGER, "utf8")) as Entry[]) : [];
const save = () => {
  mkdirSync(new URL("../results/", import.meta.url), { recursive: true });
  writeFileSync(LEDGER, JSON.stringify(ledger, null, 1));
};

const [step = "", a = "0", b = "0", c = "100"] = process.argv.slice(2);
const from = Number(a);
const to = Number(b);
const batch = Number(c);
const fakeTxId = (n: number) => `0193a000-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;

async function post(path: string, rows: unknown[], i: number): Promise<void> {
  const rid = `${RUN_ID}-load-${step}-${from}-${i}`;
  const t0 = performance.now();
  const res = await call(`${path}?label=${encodeURIComponent(`load:${step}:${rows.length}`)}&rid=${rid}`, {
    method: "POST",
    body: JSON.stringify(rows),
  });
  const text = await res.text();
  const clientMs = performance.now() - t0;
  let written = -1;
  try {
    written = (JSON.parse(text) as { rowsWritten: number }).rowsWritten;
  } catch {
    console.error(`  ${rid}: HTTP ${res.status} ${text.slice(0, 200)}`);
  }
  ledger.push({ runId: RUN_ID, at: new Date().toISOString(), step, batch: i, rows: rows.length, rowsWritten: written, status: res.status, clientMs, rid });
  save();
  console.log(`  ${rid}: ${rows.length} rows -> rowsWritten ${written} (HTTP ${res.status}, ${clientMs.toFixed(0)} ms)`);
  if (!res.ok) throw new Error(`stopping: ${rid} failed`);
  // Pace the load so `wrangler tail` keeps every event (it samples when events arrive fast).
  await new Promise((r) => setTimeout(r, 1000));
}

if (step === "setup") {
  const res = await call(`/admin/setup?label=setup&rid=${RUN_ID}-setup`, { method: "POST" });
  const { rowsWritten } = (await res.json()) as { rowsWritten: number };
  ledger.push({ runId: RUN_ID, at: new Date().toISOString(), step, batch: 0, rows: 0, rowsWritten, status: res.status, clientMs: 0, rid: `${RUN_ID}-setup` });
  save();
  console.log(`setup: rowsWritten ${rowsWritten}`);
} else {
  const web = webProject();
  const byNumber = [...web.issues].sort((x, y) => x.number - y.number);
  let rows: unknown[];
  let path: string;
  if (step === "issues") {
    path = "/admin/load-issues";
    rows = byNumber.slice(from, to).map(toIssue15);
  } else if (step === "synclog-inserts") {
    path = "/admin/load-synclog";
    rows = byNumber.slice(from, to).map((i, k) => ({
      tx_id: fakeTxId(from + k),
      actor: JSON.stringify({ userId: i.creator_id, via: null }),
      entity: "issue",
      entity_id: i.id,
      project_id: i.project_id,
      action: "insert",
      data: JSON.stringify(toIssue15(i)),
      created_at: i.created_at,
    }));
  } else if (step === "synclog-updates") {
    path = "/admin/load-synclog";
    rows = web.activity.slice(from, to).map((act, k) => ({
      tx_id: fakeTxId(1_000_000 + from + k),
      actor: JSON.stringify({ userId: act.actor, via: null }),
      entity: "issue",
      entity_id: act.issue_id,
      project_id: act.project_id,
      action: "update",
      data: JSON.stringify({ [act.field]: act.field === "priority" ? Number(act.to_value) : act.to_value }),
      created_at: act.created_at,
    }));
  } else {
    throw new Error(`unknown step ${step}`);
  }
  console.log(`${step}: ${rows.length} rows in batches of ${batch}`);
  for (let i = 0; i * batch < rows.length; i++) {
    await post(path, rows.slice(i * batch, (i + 1) * batch), i);
  }
}
const mine = ledger.filter((e) => e.runId === RUN_ID);
console.log(`run ${RUN_ID} total rowsWritten so far: ${mine.reduce((s, e) => s + Math.max(0, e.rowsWritten), 0)}`);
