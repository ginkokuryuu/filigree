// Task 2.3: the quota object. Its counters across period boundaries (driven with chosen times through the
// counting functions), the in-memory download count and its flush, and the one alarm the flush shares
// with the daily reconcile sweep.
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import {
  FLUSH_DELAY_MS,
  QuotaObject,
  flushReads,
  nextSweepAt,
  readSweep,
  readUsage,
  releaseUpload,
  removeBytes,
  reserveUpload,
  sweepPage,
  type UploadLimits,
} from "../src/quota/object";
import { quotaStub } from "../src/quota/stub";
import { resetQuota } from "./helpers";

const quota = () => quotaStub(env);
const inQuota = <T>(fn: (instance: QuotaObject, state: DurableObjectState) => T | Promise<T>) => runInDurableObject(quota(), fn);
const usage = () => inQuota((_i, state) => readUsage(state.storage.sql, Date.now()));

const BIG: UploadLimits = { storageCapBytes: 1e12, monthlyUploads: 1e9, userUploadsPerHour: 1e9, deploymentUploadsPerDay: 1e9 };
const at = (iso: string) => Date.parse(iso);

beforeEach(async () => {
  await resetQuota();
  // Nothing in the bucket from an earlier test, for the sweep.
  const listed = await env.FILES!.list();
  if (listed.objects.length > 0) await env.FILES!.delete(listed.objects.map((o) => o.key));
});

describe("counters", () => {
  it("the monthly counters reset at the month boundary (and the hourly and daily ones at theirs)", async () => {
    const results = await inQuota((_i, state) => {
      const s = state.storage;
      const one = (limits: Partial<UploadLimits>, user: string, now: string) => {
        const r = reserveUpload(s, user, 10, 0, { ...BIG, ...limits }, at(now));
        return r.ok ? "ok" : r.limit;
      };
      const monthly = { monthlyUploads: 1 };
      const daily = { deploymentUploadsPerDay: 1 };
      const hourly = { userUploadsPerHour: 1 };
      return {
        month: [
          one(monthly, "m1", "2026-11-30T23:59:59.000Z"),
          one(monthly, "m2", "2026-11-30T23:59:59.500Z"),
          one(monthly, "m3", "2026-12-01T00:00:00.000Z"),
        ],
        day: [
          one(daily, "d1", "2026-12-02T23:59:00.000Z"),
          one(daily, "d2", "2026-12-02T23:59:30.000Z"),
          one(daily, "d3", "2026-12-03T00:00:01.000Z"),
        ],
        hour: [
          one(hourly, "h1", "2026-12-04T10:59:00.000Z"),
          one(hourly, "h1", "2026-12-04T10:59:59.000Z"),
          // Another user is not held up by h1's hour.
          one(hourly, "h2", "2026-12-04T10:59:59.000Z"),
          one(hourly, "h1", "2026-12-04T11:00:00.000Z"),
        ],
        // A counter whose period passed reads 0 before any write.
        later: readUsage(s.sql, at("2027-01-15T00:00:00.000Z")),
        users: s.sql.exec<{ n: number }>("SELECT count(*) AS n FROM user_uploads WHERE user_id = 'h1'").one().n,
      };
    });
    expect(results.month).toEqual(["ok", "monthly_uploads", "ok"]);
    expect(results.day).toEqual(["ok", "deployment_uploads_per_day", "ok"]);
    expect(results.hour).toEqual(["ok", "user_uploads_per_hour", "ok", "ok"]);
    expect(results.later).toMatchObject({ classAMonth: 0, classBMonth: 0, uploadsDay: 0 });
    // Reset in place: one row per uploader, however many hours.
    expect(results.users).toBe(1);

    // Downloads: this month's count, then 0 in the next.
    const reads = await inQuota((_i, state) => {
      const sql = state.storage.sql;
      flushReads(sql, "2027-02", 7);
      return [readUsage(sql, at("2027-02-28T23:00:00.000Z")).classBMonth, readUsage(sql, at("2027-03-01T00:00:00.000Z")).classBMonth];
    });
    expect(reads).toEqual([7, 0]);
  });

  it("stored bytes: a reservation adds, a release and a removal subtract; a release keeps the counts", async () => {
    const u = await inQuota((_i, state) => {
      const s = state.storage;
      const now = Date.now();
      reserveUpload(s, "u1", 1000, 0, BIG, now);
      reserveUpload(s, "u1", 500, 0, BIG, now);
      releaseUpload(s.sql, 500);
      removeBytes(s.sql, 300);
      // An avatar replacing 200 bytes with 50.
      reserveUpload(s, "u1", 50, 200, BIG, now);
      return readUsage(s.sql, now);
    });
    expect(u).toMatchObject({ storedBytes: 550, classAMonth: 3, uploadsDay: 3 });
  });

  it("rows written stay in budget (the quota object's rows per upload, release, removal and flush)", async () => {
    const rows = await inQuota((_i, state) => {
      const s = state.storage;
      const now = Date.now();
      const first = reserveUpload(s, "u1", 10, 0, BIG, now).rowsWritten;
      const again = reserveUpload(s, "u1", 10, 0, BIG, now).rowsWritten;
      const otherUser = reserveUpload(s, "u2", 10, 0, BIG, now).rowsWritten;
      const nextHour = reserveUpload(s, "u1", 10, 0, BIG, now + 3_600_000).rowsWritten;
      const refused = reserveUpload(s, "u1", 10, 0, { ...BIG, storageCapBytes: 0 }, now).rowsWritten;
      return {
        uploads: [first, again, otherUser, nextHour, refused],
        release: releaseUpload(s.sql, 10),
        removal: removeBytes(s.sql, 10),
        flush: flushReads(s.sql, readUsage(s.sql, now).month, 3),
      };
    });
    expect(rows).toEqual({ uploads: [2, 2, 2, 2, 0], release: 1, removal: 1, flush: 1 });
  });
});

describe("download counts", () => {
  it("download counts flush and survive an object restart up to the last flush", async () => {
    for (let i = 0; i < 3; i++) expect(await quota().countRead(100)).toEqual({ ok: true });
    // Counted in memory only.
    expect((await usage()).classBMonth).toBe(0);
    expect(await runDurableObjectAlarm(quota())).toBe(true);
    expect((await usage()).classBMonth).toBe(3);

    for (let i = 0; i < 2; i++) await quota().countRead(100);
    await evictDurableObject(quota());
    // The flushed 3 survive the restart; the 2 counted after it do not.
    expect((await usage()).classBMonth).toBe(3);
  });

  it("an idle gap loses only the unflushed count", async () => {
    await quota().countRead(5);
    await runDurableObjectAlarm(quota());
    await quota().countRead(5);
    await quota().countRead(5);
    // The object goes idle and is evicted before its alarm: the 2 unflushed reads are lost.
    await evictDurableObject(quota());
    // The alarm that fires later has nothing to flush and changes nothing.
    await runDurableObjectAlarm(quota());
    expect((await usage()).classBMonth).toBe(1);
    // The cap still holds from what was flushed: 4 more fit under 5, then none.
    for (let i = 0; i < 4; i++) expect(await quota().countRead(5)).toEqual({ ok: true });
    expect(await quota().countRead(5)).toEqual({ ok: false, limit: "monthly_downloads" });
  });

  it("the in-memory count enforces the cap between flushes", async () => {
    expect(await quota().countRead(2)).toEqual({ ok: true });
    expect(await quota().countRead(2)).toEqual({ ok: true });
    expect(await quota().countRead(2)).toEqual({ ok: false, limit: "monthly_downloads" });
    await runDurableObjectAlarm(quota());
    expect(await quota().countRead(2)).toEqual({ ok: false, limit: "monthly_downloads" });
  });
});

describe("one alarm for the flush and the sweep", () => {
  it("the alarm is armed at the earliest pending time: the flush, the sweep, or both", async () => {
    // Fresh: only the daily sweep is pending.
    const alarm = () => inQuota((_i, state) => state.storage.getAlarm());
    const sweepDue = await inQuota((_i, state) => readSweep(state.storage.sql).due_at);
    expect(sweepDue).toBeGreaterThan(Date.now());
    expect(sweepDue).toBe(nextSweepAt(sweepDue - 1));

    // A download count arms the flush, which is due before the sweep (unless the sweep is within 5 minutes).
    const before = Date.now();
    await quota().countRead(100);
    const flushAlarm = await alarm();
    expect(flushAlarm).toBe(Math.min(sweepDue, flushAlarm!));
    if (sweepDue - before > FLUSH_DELAY_MS + 1000) {
      expect(flushAlarm).toBeGreaterThanOrEqual(before + FLUSH_DELAY_MS);
      expect(flushAlarm).toBeLessThan(before + FLUSH_DELAY_MS + 1000);
    }

    // The alarm flushes; with nothing left to flush it is re-armed for the sweep alone.
    await runDurableObjectAlarm(quota());
    expect((await usage()).classBMonth).toBe(1);
    expect(await alarm()).toBe(sweepDue);
  });

  it("one alarm run both flushes the download counts and runs a sweep page", async () => {
    await env.FILES!.put("w1/att/a", new Uint8Array(400));
    await env.FILES!.put("avatars/u1", new Uint8Array(100));
    // Stored bytes drifted: a reservation whose answer was lost was never released.
    await inQuota((_i, state) => reserveUpload(state.storage, "u1", 9999, 0, BIG, Date.now() - 86_400_000 * 40));
    await quota().countRead(100);
    await quota().countRead(100);
    // The sweep is due now (the alarm may already be running it: Miniflare fires due alarms itself).
    await quota().startSweep();
    await runDurableObjectAlarm(quota());

    const u = await usage();
    expect(u.classBMonth).toBe(2);
    // One page held the whole bucket: reconciled to what R2 holds, and the next sweep is tomorrow's.
    expect(u.storedBytes).toBe(500);
    const sweep = await inQuota((_i, state) => readSweep(state.storage.sql));
    expect(sweep).toMatchObject({ running: 0, cursor: null });
    expect(sweep.due_at).toBe(nextSweepAt(Date.now()));
    // Nothing left to flush: the alarm waits for that sweep alone.
    expect(await inQuota((_i, state) => state.storage.getAlarm())).toBe(sweep.due_at);
  });

  it("the sweep pages through the bucket, one sweep row per page, and counts reservations made meanwhile", async () => {
    for (let i = 0; i < 5; i++) await env.FILES!.put(`w1/att/${i}`, new Uint8Array(100 * (i + 1)));
    const page = () =>
      inQuota(async (_i, state) => {
        const r = await sweepPage(state.storage, env.FILES!, Date.now(), 2);
        return { ...r, sweep: readSweep(state.storage.sql) };
      });
    expect(await page()).toMatchObject({ done: false, rowsWritten: 1, sweep: { running: 1, listed_bytes: 300 } });
    // An upload reserved while the sweep runs, its object not listed yet.
    await quota().reserve("u1", 77, BIG);
    expect(await page()).toMatchObject({ done: false, rowsWritten: 1, sweep: { running: 1, listed_bytes: 1000 } });
    // The last page: the reconcile (usage) and the end of the sweep.
    expect(await page()).toMatchObject({ done: true, rowsWritten: 2, sweep: { running: 0, listed_bytes: 0 } });
    expect((await usage()).storedBytes).toBe(1500 + 77);
  });
});
