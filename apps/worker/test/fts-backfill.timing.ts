// Task 3.4: one FTS5 backfill batch (one alarm) against the 10 ms CPU limit, on the text the staging object
// holds: the `loadtest` seed's issues (the persistent staging workspace, Task 1.9). Timed as in
// bulk-cpu.timing.ts: the workers pool runs workerd and SQLite, a batch has no I/O to wait on, so its wall time
// here is its CPU time on this machine (the clock is checked to move). Of 9 timed batches after a warm-up, the
// 8th fastest must be at or under the 7 ms design line (decision 0002: 30 % under the 10 ms limit).
import { env, runInDurableObject } from "cloudflare:test";
import { generateWorkspace, PRESETS } from "@filigree/seed";
import { describe, expect, it } from "vitest";
import { workspaceStub } from "../src/workspace/cross-project";
import {
  FTS_BACKFILL_BATCH_BYTES,
  FTS_BACKFILL_BATCH_ROWS,
  ftsBackfillBatch,
  readFtsBackfill,
} from "../src/workspace/fts-backfill";
import { migrate } from "../src/workspace/migrate";
import { WORKSPACE_MIGRATIONS } from "../src/workspace/schema";
import { createWorkspace, undoV9, type Stub } from "./helpers";

const DESIGN_LINE_MS = 7;
const RUNS = 9;

/** The 8th fastest of 9 runs is at or under the design line; the clock moved. */
function expectUnderLine(times: number[], label: string): void {
  const sorted = [...times].sort((x, y) => x - y);
  const runs = `${label} (ms): ${sorted.map((t) => t.toFixed(2)).join(", ")}`;
  console.log(runs);
  expect(sorted, runs).toHaveLength(RUNS);
  expect(sorted.reduce((a, b) => a + b, 0), runs).toBeGreaterThan(0);
  expect(sorted[RUNS - 2], runs).toBeLessThanOrEqual(DESIGN_LINE_MS);
}

/** A workspace whose issues hold `texts`, migrated as a deploy finds it: nothing indexed, the backfill pending. */
async function pending(texts: { title: string; description: string }[]): Promise<Stub> {
  const owner = `owner-${crypto.randomUUID().slice(0, 8)}`;
  const { workspaceId, projectId } = await createWorkspace(owner);
  const stub = workspaceStub(env, workspaceId);
  await runInDurableObject(stub, (_i, state) => {
    const sql = state.storage.sql;
    undoV9(sql);
    sql.exec("UPDATE meta SET value = '8' WHERE key = 'schema_version'");
    texts.forEach((t, i) =>
      sql.exec(
        "INSERT INTO issues (id, project_id, number, title, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, 0)",
        `i-${i}`,
        projectId,
        i + 1,
        t.title,
        t.description,
      ),
    );
    migrate(state.storage, WORKSPACE_MIGRATIONS);
  });
  return stub;
}

type Timed = { ms: number; indexed: number; rowsWritten: number; bytes: number };

/** One batch, as the alarm runs it but without the time check (so the row and byte bounds are what is timed). */
async function timedBatch(stub: Stub): Promise<Timed> {
  return runInDurableObject(stub, (_i, state) => {
    const sql = state.storage.sql;
    const before = readFtsBackfill(sql)!.done;
    const start = performance.now();
    const b = ftsBackfillBatch(state.storage, { maxMs: Number.POSITIVE_INFINITY });
    const ms = performance.now() - start;
    const after = readFtsBackfill(sql)!.done;
    const bytes = sql
      .exec<{ n: number }>("SELECT coalesce(sum(octet_length(title) + octet_length(description)), 0) AS n FROM issues WHERE rowid > ? AND rowid <= ?", before, after)
      .one().n;
    return { ms, indexed: b.indexed, rowsWritten: b.rowsWritten, bytes };
  });
}

const loadtest = generateWorkspace(PRESETS.loadtest).issues.map((i) => ({ title: i.title, description: i.description }));

// Wall time stands for CPU time only on an otherwise idle machine, so this file is named *.timing.ts and runs
// in the root config's `worker-cpu` project, after every other project; a miss is tried again up to twice.
describe("FTS5 backfill batch CPU", { retry: 2 }, () => {
  it("a full batch of loadtest issues stays under 7 ms CPU", async () => {
    // Enough issues for the warm-up and the timed batches, all full.
    const stub = await pending(loadtest.slice(0, (RUNS + 1) * FTS_BACKFILL_BATCH_ROWS));
    const times: number[] = [];
    for (let run = 0; run < RUNS + 1; run++) {
      const b = await timedBatch(stub);
      expect(b.indexed).toBe(FTS_BACKFILL_BATCH_ROWS); // the row bound, not the byte bound, stops these
      expect(b.rowsWritten).toBe(b.indexed + 1); // 1 per issue, the meta row 1
      if (run === 1) console.log(`loadtest batch: ${b.indexed} issues, ${b.bytes} bytes of text`);
      if (run > 0) times.push(b.ms);
    }
    expectUnderLine(times, `loadtest batches of ${FTS_BACKFILL_BATCH_ROWS}`);
  });

  it("a batch of long descriptions stops at the byte bound and stays under 7 ms CPU", async () => {
    // Descriptions of about 2,000 characters: the loadtest text repeated (long bug reports, pasted logs).
    const long = loadtest.map((t, i) => {
      let d = t.description;
      while (d.length < 2_000) d += ` ${loadtest[(i * 7 + d.length) % loadtest.length]!.description}`;
      return { title: t.title, description: d.slice(0, 2_000) };
    });
    const stub = await pending(long.slice(0, 1_000));
    const times: number[] = [];
    for (let run = 0; run < RUNS + 1; run++) {
      const b = await timedBatch(stub);
      expect(b.indexed).toBeLessThan(FTS_BACKFILL_BATCH_ROWS);
      expect(b.bytes).toBeLessThanOrEqual(FTS_BACKFILL_BATCH_BYTES);
      if (run === 1) console.log(`long batch: ${b.indexed} issues, ${b.bytes} bytes of text`);
      if (run > 0) times.push(b.ms);
    }
    expectUnderLine(times, `batches of 2,000-character descriptions`);
  });

  it("a full batch at depth (about 4,500 issues already indexed) stays under 7 ms CPU", async () => {
    // The last batches of a loadtest backfill: the index already holds DEPTH documents, written batch by batch as
    // the alarm writes them, so its segment tree and automerge work are what late batches meet.
    const DEPTH = 4_500;
    const stub = await pending(loadtest.slice(0, DEPTH + (RUNS + 1) * FTS_BACKFILL_BATCH_ROWS));
    const indexed = await runInDurableObject(stub, (_i, state) => {
      let n = 0;
      while (n < DEPTH) n += ftsBackfillBatch(state.storage, { maxMs: Number.POSITIVE_INFINITY }).indexed;
      return n;
    });
    expect(indexed).toBe(DEPTH);
    const times: number[] = [];
    for (let run = 0; run < RUNS + 1; run++) {
      const b = await timedBatch(stub);
      expect(b.indexed).toBe(FTS_BACKFILL_BATCH_ROWS);
      if (run > 0) times.push(b.ms);
    }
    expectUnderLine(times, `loadtest batches of ${FTS_BACKFILL_BATCH_ROWS} at depth ${DEPTH}`);
  });
});
