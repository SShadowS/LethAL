// PR-658 (R1336): the freeze watch, with a REAL worker. Freezes are made inside the worker (a test-only busy-wait on its
// own thread), never by freezing this process. Measured margins (spec): real load stays under 50 ms late, so a 400 ms
// main-thread block must read 0 freezes, and a 300 ms worker stall must read as one.
import { describe, expect, test } from "bun:test";
import {
  FREEZE_BLIND_CODE,
  FREEZE_CODE,
  FREEZE_LATE_MS,
  FREEZE_WATCH_ENV,
  type TestableFreezeWatch,
  defaultFreezeWatch,
  freezeWarnings,
  isFreeze,
  startFreezeWatch,
} from "../src/freeze-watch";

const busyMain = (ms: number) => {
  const t0 = performance.now();
  let x = 0;
  while (performance.now() - t0 < ms) x += Math.sqrt(x + 1);
  return x;
};

/** Review 5: wait until the worker has ticked, so a loaded run cannot start a stall before the first tick. */
const ticked = async (w: TestableFreezeWatch) => {
  for (let i = 0; i < 200 && w.ticksForTest() === 0; i++) await Bun.sleep(10);
  expect(w.ticksForTest()).toBeGreaterThan(0);
};

describe("PR-658: the freeze watch (a real worker)", () => {
  test("a 400 ms block of the MAIN thread is not a freeze: the worker keeps time on its own thread", async () => {
    const w = startFreezeWatch();
    await Bun.sleep(300);
    busyMain(400);
    const r = w.stop();
    expect(r.blind).toBeUndefined();
    expect(r.ticks).toBeGreaterThan(0);
    expect(r.freezes).toBe(0);
  });

  test("a 300 ms stall of the worker's own thread is a freeze, with its lateness and time", async () => {
    const w = startFreezeWatch();
    await Bun.sleep(300);
    const before = Date.now();
    w.stallWorkerForTest(300);
    await Bun.sleep(700);
    const r = w.stop();
    expect(r.blind).toBeUndefined();
    expect(r.freezes).toBeGreaterThanOrEqual(1);
    expect(r.maxLateMs).toBeGreaterThanOrEqual(250);
    expect(r.times[0]).toBeGreaterThanOrEqual(before - 100);
  });

  test("a freeze that has not fired its tick by the read is counted from the stale last tick", async () => {
    const w = startFreezeWatch();
    await ticked(w);
    w.stallWorkerForTest(1_500); // the worker cannot tick, or count, until the read has happened
    await Bun.sleep(450);
    const r = w.stop();
    expect(r.blind).toBeUndefined();
    expect(r.freezes).toBe(1);
    expect(r.maxLateMs).toBeGreaterThanOrEqual(FREEZE_LATE_MS);
    expect(r.times).toHaveLength(1);
    expect(r.lastAt).toBe(r.times[0]);
  });

  test("review 4: a live worker silent for over 1 s at the read is BLIND, not one freeze", async () => {
    const w = startFreezeWatch();
    await ticked(w);
    w.stallWorkerForTest(3_000);
    await Bun.sleep(1_400);
    const r = w.stop();
    expect(r.blind).toContain("last tick was");
    expect(r.freezes).toBe(0);
  });

  test("a worker that ended mid-run is BLIND, never clean", async () => {
    const w = startFreezeWatch();
    await Bun.sleep(300);
    w.terminateWorkerForTest();
    await Bun.sleep(1_300);
    const r = w.stop();
    expect(r.blind).toBeDefined();
    expect(r.freezes).toBe(0);
  });

  test("a worker that cannot start is BLIND, and starting never throws", () => {
    const w = startFreezeWatch(() => {
      throw new Error("no workers here");
    });
    expect(w.stop().blind).toContain("could not start (no workers here)");
  });

  test("a run shorter than the first tick is not blind and not a freeze", () => {
    const r = startFreezeWatch().stop();
    expect(r.blind).toBeUndefined();
    expect(r.freezes).toBe(0);
  });

  test("stop() is idempotent: the cleanup's second call returns the first reading", async () => {
    const w = startFreezeWatch();
    await Bun.sleep(120);
    const a = w.stop();
    await Bun.sleep(1_200);
    expect(w.stop()).toBe(a);
  });
});

describe("PR-658: the threshold, the env seam and the warnings", () => {
  test("150 ms late is a freeze; 149 ms is not", () => {
    expect(isFreeze(150)).toBe(true);
    expect(isFreeze(149)).toBe(false);
  });

  test(`${FREEZE_WATCH_ENV}: off runs no watch; any other value throws`, () => {
    expect(defaultFreezeWatch({ [FREEZE_WATCH_ENV]: "off" })).toBeUndefined();
    expect(() => defaultFreezeWatch({ [FREEZE_WATCH_ENV]: "0" })).toThrow("is not valid");
    const w = defaultFreezeWatch({});
    expect(w).toBeDefined();
    w?.stop();
  });

  const at = Date.parse("2026-12-04T06:44:49Z");
  test("freezes give run-froze, naming the count, the largest, the times and the timeout-killed risk", () => {
    const ws = freezeWarnings(
      {
        freezes: 2,
        maxLateMs: 974,
        blind: undefined,
        times: [at, at + 30_000],
        lastAt: at + 30_000,
        ticks: 9,
      },
      0,
    );
    expect(ws.map((w) => w.code)).toEqual([FREEZE_CODE]);
    expect(ws[0]?.message).toContain("2 freeze(s) of 150 ms or more (largest 974 ms)");
    expect(ws[0]?.message).toContain("between 2026-12-04T06:44:49Z and 2026-12-04T06:45:19Z");
    expect(ws[0]?.message).toContain("a timeout-killed verdict may come from the host");
    expect(ws[0]?.message).not.toContain("clock also saw");
  });

  test("review 1: past the kept times, the message's last time is the LAST freeze, not the 64th", () => {
    const ws = freezeWarnings(
      {
        freezes: 100,
        maxLateMs: 900,
        blind: undefined,
        times: [at, at + 30_000],
        lastAt: at + 3_600_000,
        ticks: 9,
      },
      0,
    );
    expect(ws[0]?.message).toContain("between 2026-12-04T06:44:49Z and 2026-12-04T07:44:49Z");
  });

  test("a real suspend shows on both: the message says so when the clock saw one too", () => {
    const ws = freezeWarnings(
      { freezes: 1, maxLateMs: 400, blind: undefined, times: [at], lastAt: at, ticks: 9 },
      1,
    );
    expect(ws[0]?.message).toContain(
      "LethAL's clock also saw 1 suspend(s): a real suspend shows on both",
    );
  });

  test("blind is its own code, never run-froze; blind after freezes gives both", () => {
    const none = { maxLateMs: 0, times: [], lastAt: undefined };
    const blind = freezeWarnings({ ...none, freezes: 0, blind: "x", ticks: 0 }, 0);
    expect(blind.map((w) => w.code)).toEqual([FREEZE_BLIND_CODE]);
    const both = freezeWarnings(
      { freezes: 1, maxLateMs: 200, blind: "x", times: [at], lastAt: at, ticks: 5 },
      0,
    );
    expect(both.map((w) => w.code)).toEqual([FREEZE_CODE, FREEZE_BLIND_CODE]);
    expect(freezeWarnings({ ...none, freezes: 0, blind: undefined, ticks: 5 }, 0)).toEqual([]);
  });
});
