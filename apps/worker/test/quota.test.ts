// Task 2.3: the quota object. Its counters across period boundaries (driven with chosen times through the
// counting functions), the in-memory download count and its flush, and the one alarm the flush shares
// with the daily reconcile sweep.
import { evictDurableObject, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  AVATAR_LOCK_MS,
  FLUSH_DELAY_MS,
  QuotaObject,
  avatarStored,
  flushReads,
  nextSweepAt,
  readAvatar,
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
        const r = reserveUpload(s, user, 10, { ...BIG, ...limits }, at(now));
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
      reserveUpload(s, "u1", 1000, BIG, now);
      reserveUpload(s, "u1", 500, BIG, now);
      releaseUpload(s, 500);
      removeBytes(s.sql, 300);
      return readUsage(s.sql, now);
    });
    expect(u).toMatchObject({ storedBytes: 700, classAMonth: 2, uploadsDay: 2 });
  });

  it("an avatar replacement frees the recorded avatar's size, once: a second one waits for the first", async () => {
    const steps = await inQuota((_i, state) => {
      const s = state.storage;
      const now = Date.now();
      const stored = () => readUsage(s.sql, now).storedBytes;
      const lockOf = (r: ReturnType<typeof reserveUpload>) => (r.ok ? r.lock! : "");
      const out: unknown[] = [];
      const first = reserveUpload(s, "u1", 200, BIG, now, true);
      out.push(first.ok, typeof lockOf(first), stored(), readAvatar(s.sql, "u1", now));
      // While the first is in flight, a second avatar upload is refused, and so frees nothing.
      out.push(reserveUpload(s, "u1", 50, BIG, now, true), stored());
      avatarStored(s.sql, "u1", lockOf(first));
      // Replacing 200 bytes with 50.
      const second = reserveUpload(s, "u1", 50, BIG, now, true);
      out.push(second.ok, stored());
      // That upload fails: only its own version's key was deleted, so the 200-byte avatar is still there,
      // counted again, and its size is the one a later replacement frees.
      releaseUpload(s, 50, { userId: "u1", lock: lockOf(second) });
      out.push(stored(), readAvatar(s.sql, "u1", now));
      // A lock whose outcome never came lapses.
      reserveUpload(s, "u1", 70, BIG, now, true);
      out.push(reserveUpload(s, "u1", 80, BIG, now + AVATAR_LOCK_MS + 1, true).ok, readUsage(s.sql, now + AVATAR_LOCK_MS + 1).storedBytes);
      return out;
    });
    expect(steps).toEqual([
      true,
      "string",
      200,
      { bytes: 200, locked: true },
      { ok: false, limit: "avatar_busy", rowsWritten: 0 },
      200,
      true,
      50,
      200,
      { bytes: 200, locked: false },
      true,
      80,
    ]);
  });

  it("only the upload that holds the avatar lock clears it: a lapsed one cannot unlock or zero a newer one", async () => {
    const result = await inQuota((_i, state) => {
      const s = state.storage;
      const now = Date.now();
      const later = now + AVATAR_LOCK_MS + 1;
      const old = reserveUpload(s, "u1", 300, BIG, now, true);
      // The old upload's lock lapses and a newer upload takes it.
      const newer = reserveUpload(s, "u1", 120, BIG, later, true);
      const oldLock = old.ok ? old.lock! : "";
      const newerLock = newer.ok ? newer.lock! : "";
      // The old upload's outcome arrives late: neither its success nor its failure touches the newer one's.
      const staleStored = avatarStored(s.sql, "u1", oldLock);
      const staleRelease = releaseUpload(s, 300, { userId: "u1", lock: oldLock });
      const afterStale = readAvatar(s.sql, "u1", later);
      const ownStored = avatarStored(s.sql, "u1", newerLock);
      return { staleStored, staleRelease, afterStale, ownStored, after: readAvatar(s.sql, "u1", later) };
    });
    expect(result).toEqual({
      staleStored: 0,
      // The bytes only.
      staleRelease: 1,
      afterStale: { bytes: 120, locked: true },
      ownStored: 1,
      after: { bytes: 120, locked: false },
    });
  });

  it("the reconcile corrects each listed avatar's recorded size from R2, skipping one in flight", async () => {
    // u1's upload died before its put landed: 900 recorded, 400 still in R2. u2's upload is in flight.
    // u1's avatar is at a versioned key; u2's at the key from before versions.
    await env.FILES!.put("avatars/u1/1765000000000", new Uint8Array(400));
    await env.FILES!.put("avatars/u2", new Uint8Array(250));
    await inQuota((_i, state) => {
      const before = Date.now() - AVATAR_LOCK_MS - 1000;
      reserveUpload(state.storage, "u1", 900, BIG, before, true);
      reserveUpload(state.storage, "u2", 600, BIG, Date.now(), true);
    });
    const r = await inQuota((_i, state) => sweepPage(state.storage, env.FILES!, Date.now()));
    // The reconcile (usage), the end of the sweep, and u1's one correction.
    expect(r).toEqual({ done: true, rowsWritten: 3 });
    const sizes = await inQuota((_i, state) => [readAvatar(state.storage.sql, "u1", Date.now()), readAvatar(state.storage.sql, "u2", Date.now())]);
    expect(sizes).toEqual([
      { bytes: 400, locked: false },
      { bytes: 600, locked: true },
    ]);
    // So u1's next replacement frees what R2 really replaces.
    await inQuota((_i, state) => reserveUpload(state.storage, "u1", 100, BIG, Date.now(), true));
    // The sweep counted u2 as the 250 R2 held (its upload was in flight: a bounded under-count, decision
    // 0006); u1 now frees its real 400.
    expect((await usage()).storedBytes).toBe(400 + 250 - 400 + 100);
  });

  it("the reconcile takes a user's newest avatar version when an older one was left behind", async () => {
    // An older version whose delete failed, and the current one.
    await env.FILES!.put("avatars/u5/1765000000000", new Uint8Array(700));
    await env.FILES!.put("avatars/u5/1765000009999", new Uint8Array(150));
    await inQuota((_i, state) => {
      const before = Date.now() - AVATAR_LOCK_MS - 1000;
      const r = reserveUpload(state.storage, "u5", 999, BIG, before, true);
      avatarStored(state.storage.sql, "u5", r.ok ? r.lock! : "");
    });
    await inQuota((_i, state) => sweepPage(state.storage, env.FILES!, Date.now()));
    expect(await inQuota((_i, state) => readAvatar(state.storage.sql, "u5", Date.now()))).toEqual({ bytes: 150, locked: false });
  });

  it("rows written stay in budget (the quota object's rows per upload, release, removal and flush)", async () => {
    const rows = await inQuota((_i, state) => {
      const s = state.storage;
      const now = Date.now();
      const first = reserveUpload(s, "u1", 10, BIG, now).rowsWritten;
      const again = reserveUpload(s, "u1", 10, BIG, now).rowsWritten;
      const otherUser = reserveUpload(s, "u2", 10, BIG, now).rowsWritten;
      const nextHour = reserveUpload(s, "u1", 10, BIG, now + 3_600_000).rowsWritten;
      const refused = reserveUpload(s, "u1", 10, { ...BIG, storageCapBytes: 0 }, now).rowsWritten;
      const avatarA = reserveUpload(s, "u3", 10, BIG, now, true);
      const avatarB = reserveUpload(s, "u4", 10, BIG, now, true);
      return {
        uploads: [first, again, otherUser, nextHour, refused],
        avatar: avatarA.rowsWritten,
        avatarStored: avatarStored(s.sql, "u3", avatarA.ok ? avatarA.lock! : ""),
        release: releaseUpload(s, 10),
        avatarRelease: releaseUpload(s, 10, { userId: "u4", lock: avatarB.ok ? avatarB.lock! : "" }),
        removal: removeBytes(s.sql, 10),
        flush: flushReads(s.sql, readUsage(s.sql, now).month, 3),
      };
    });
    expect(rows).toEqual({ uploads: [2, 2, 2, 2, 0], avatar: 2, avatarStored: 1, release: 1, avatarRelease: 2, removal: 1, flush: 1 });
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
  const alarm = () => inQuota((_i, state) => state.storage.getAlarm());
  /**
   * Waits until the sweep a call started has run and applied. A call that sets the alarm to now lets Miniflare
   * fire it on its own, at once: `runDurableObjectAlarm` then finds no alarm and returns while that run is still
   * awaiting its R2 list, so reading the object straight after can see the reconcile not yet applied (CI,
   * 2026-12-14). This runs any alarm still set and polls, bounded, until no sweep is running, the next one is
   * not due, and no alarm is left: the state a finished run leaves. The assertions after it are unchanged.
   */
  const settleSweep = () =>
    vi.waitFor(
      async () => {
        await runDurableObjectAlarm(quota());
        const sweep = await inQuota((_i, state) => readSweep(state.storage.sql));
        expect(sweep.running).toBe(0);
        expect(sweep.due_at).toBeGreaterThan(Date.now());
        expect(await alarm()).toBeNull();
      },
      { timeout: 5000, interval: 20 },
    );
  /** Counts the object's `setAlarm` calls from now on (a `setAlarm` may be billed as a row written). */
  const countSetAlarm = () =>
    inQuota((_i, state) => {
      const calls: number[] = [];
      const original = state.storage.setAlarm.bind(state.storage);
      state.storage.setAlarm = (time, options) => {
        calls.push(Number(time));
        return original(time, options);
      };
      return calls;
    });

  it("the alarm is set only while something is pending, and a count never sets it twice", async () => {
    // Fresh: nothing pending (the daily sweep is not due yet), so no alarm.
    expect(await alarm()).toBeNull();
    const sweepDue = await inQuota((_i, state) => readSweep(state.storage.sql).due_at);
    expect(sweepDue).toBeGreaterThan(Date.now());

    const calls = await countSetAlarm();
    const before = Date.now();
    for (let i = 0; i < 5; i++) await quota().countRead(100);
    // One setAlarm for the flush, however many counts.
    expect(calls).toHaveLength(1);
    const flushAlarm = (await alarm())!;
    expect(flushAlarm).toBeGreaterThanOrEqual(before + FLUSH_DELAY_MS);
    expect(flushAlarm).toBeLessThan(before + FLUSH_DELAY_MS + 1000);

    // The alarm flushes; nothing is left pending, so it sets no alarm again.
    await runDurableObjectAlarm(quota());
    expect((await usage()).classBMonth).toBe(5);
    expect(await alarm()).toBeNull();
    expect(calls).toHaveLength(1);
  });

  it("a call that finds the daily sweep due runs it, and its list counts as a Class A operation", async () => {
    await env.FILES!.put("w1/att/a", new Uint8Array(400));
    await inQuota((_i, state) => void state.storage.sql.exec("UPDATE sweep SET due_at = ? WHERE id = 1", Date.now() - 1000));
    await quota().reserve("u1", 100, BIG);
    // Miniflare may already be running the alarm the call set at once.
    await settleSweep();
    const sweep = await inQuota((_i, state) => readSweep(state.storage.sql));
    expect(sweep).toMatchObject({ running: 0, pages: 0 });
    expect(sweep.due_at).toBe(nextSweepAt(Date.now()));
    // The upload, then the sweep's one list page.
    expect((await usage()).classAMonth).toBe(2);
    expect(await alarm()).toBeNull();
  });

  it("a reservation stands even when arming the due sweep fails", async () => {
    await inQuota((instance, state) => {
      state.storage.sql.exec("UPDATE sweep SET due_at = ? WHERE id = 1", Date.now() - 1000);
      state.storage.setAlarm = () => Promise.reject(new Error("setAlarm failed"));
      void instance;
    });
    const spy = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(await quota().reserve("u1", 123, BIG)).toEqual({ ok: true });
    expect(spy).toHaveBeenCalledWith("filigree: arming the reconcile sweep failed", expect.any(Error));
    expect((await usage()).storedBytes).toBe(123);
    spy.mockRestore();
    // A fresh instance has the real setAlarm back.
    await evictDurableObject(quota());
  });

  it("reserve and removed resume a running sweep whose alarm was dropped", async () => {
    await env.FILES!.put("w1/att/a", new Uint8Array(300));
    for (const call of [() => quota().reserve("u1", 10, BIG), () => quota().removed(10)]) {
      // A sweep left running with no alarm (its retries ran out), on a fresh instance.
      await inQuota(async (_i, state) => {
        state.storage.sql.exec("UPDATE sweep SET running = 1, cursor = NULL, listed_bytes = 0, reserved_at_start = 0, pages = 0, due_at = ? WHERE id = 1", Date.now() + 86_400_000);
        await state.storage.deleteAlarm();
      });
      await evictDurableObject(quota());
      expect(await alarm()).toBeNull();
      await call();
      // The call set the alarm; Miniflare may already be running it.
      await settleSweep();
      expect(await inQuota((_i, state) => readSweep(state.storage.sql).running)).toBe(0);
    }
  });

  it("one alarm run both flushes the download counts and runs a sweep page", async () => {
    await env.FILES!.put("w1/att/a", new Uint8Array(400));
    await env.FILES!.put("avatars/u1", new Uint8Array(100));
    // Stored bytes drifted: a reservation whose answer was lost was never released.
    await inQuota((_i, state) => reserveUpload(state.storage, "u1", 9999, BIG, Date.now() - 86_400_000 * 40));
    await quota().countRead(100);
    await quota().countRead(100);
    // The sweep is due now (the alarm may already be running it: Miniflare fires due alarms itself).
    await quota().startSweep();
    await settleSweep();

    const u = await usage();
    expect(u.classBMonth).toBe(2);
    // One page held the whole bucket: reconciled to what R2 holds, its list counted.
    expect(u.storedBytes).toBe(500);
    expect(u.classAMonth).toBe(1);
    const sweep = await inQuota((_i, state) => readSweep(state.storage.sql));
    expect(sweep).toMatchObject({ running: 0, cursor: null });
    expect(sweep.due_at).toBe(nextSweepAt(Date.now()));
    // Nothing left pending: no alarm until the next sweep is due and noticed.
    expect(await alarm()).toBeNull();
  });

  it("the sweep pages through the bucket, one sweep row per page, counting its lists and reservations made meanwhile", async () => {
    for (let i = 0; i < 5; i++) await env.FILES!.put(`w1/att/${i}`, new Uint8Array(100 * (i + 1)));
    const page = () =>
      inQuota(async (_i, state) => {
        const r = await sweepPage(state.storage, env.FILES!, Date.now(), 2);
        return { ...r, sweep: readSweep(state.storage.sql) };
      });
    expect((await env.FILES!.list()).objects.map((o) => o.key)).toEqual(["w1/att/0", "w1/att/1", "w1/att/2", "w1/att/3", "w1/att/4"]);
    expect(await page()).toMatchObject({ done: false, rowsWritten: 1, sweep: { running: 1, listed_bytes: 300, pages: 1 } });
    // An upload reserved while the sweep runs, its object not listed yet. Through the counting function:
    // the RPC would also set the running sweep's alarm, and Miniflare would run the next page itself.
    await inQuota((_i, state) => reserveUpload(state.storage, "u1", 77, BIG, Date.now()));
    expect(await page()).toMatchObject({ done: false, rowsWritten: 1, sweep: { running: 1, listed_bytes: 1000, pages: 2 } });
    // The last page: the reconcile (usage, with the 3 lists) and the end of the sweep.
    expect(await page()).toMatchObject({ done: true, rowsWritten: 2, sweep: { running: 0, listed_bytes: 0, pages: 0 } });
    const u = await usage();
    expect(u.storedBytes).toBe(1500 + 77);
    // The upload and the 3 list pages.
    expect(u.classAMonth).toBe(1 + 3);
  });
});

describe("month rollover of in-memory reads", () => {
  type Pending = { pendingReads: number; pendingMonth: string; flushDueAt: number | null };
  const setPending = (p: Pending) => inQuota((instance) => void Object.assign(instance as unknown as Pending, p));
  const rawMonth = () => inQuota((_i, state) => state.storage.sql.exec<{ month: string; class_b_month: number }>("SELECT month, class_b_month FROM usage").one());

  it("reads counted in a month that has ended are flushed to it before this month's count starts", async () => {
    await setPending({ pendingReads: 3, pendingMonth: "2000-01", flushDueAt: Date.now() + FLUSH_DELAY_MS });
    expect(await quota().countRead(100)).toEqual({ ok: true });
    // The old month's 3 went to it; this month starts at 0 plus the new count in memory.
    expect(await rawMonth()).toEqual({ month: "2000-01", class_b_month: 3 });
    expect((await usage()).classBMonth).toBe(0);
    await runDurableObjectAlarm(quota());
    expect((await usage()).classBMonth).toBe(1);
  });

  it("reads of a month already superseded in storage are dropped", async () => {
    await quota().countRead(100);
    await runDurableObjectAlarm(quota());
    await setPending({ pendingReads: 4, pendingMonth: "2000-01", flushDueAt: Date.now() + FLUSH_DELAY_MS });
    await quota().countRead(100);
    await runDurableObjectAlarm(quota());
    expect((await usage()).classBMonth).toBe(2);
  });
});
