// PR-847 (R1400): whether a batch's tier is known not to have slowed. Spec:
// docs/superpowers/specs/2026-12-13-r1400-evidence-needs-known-tier.md. The monitor alone, on injected clocks; the runs are in
// pr671-acting-walk.test.ts and the side file in pr653-replay-reuse.test.ts.
import { describe, expect, test } from "bun:test";
import { feedTierSlowdown } from "../src/orchestrator";
import type { SleepVerdict } from "../src/sleep-log";
import {
  type TierSlowdownGuarded,
  TierSlowdownMonitor,
  type TierSlowdownStop,
  tierBatchState,
} from "../src/tier-slowdown";

const CLEAN: SleepVerdict = { verdict: "clean" };
const UNKNOWN: SleepVerdict = { verdict: "unknown", why: "a writer gap" };

/** Reference 100 ms for every test, so a ratio is the row's own ms / 100. Rows are a second apart unless said otherwise. */
function rig(o: { minReadings?: number } = {}) {
  const triggers: TierSlowdownStop[] = [];
  const guarded: TierSlowdownGuarded[] = [];
  const state = {
    t: 0,
    id: 0,
    psi: 5 as number | null,
    reference: 100 as number | undefined,
    /** The suspend log's answer; a function that throws is an unreadable log, `undefined` is no log. */
    sleep: ((_start, _end) => CLEAN) as (start: number, end: number) => SleepVerdict | undefined,
    snapshotThrows: false,
  };
  const mon = new TierSlowdownMonitor({
    reference: () => state.reference,
    scoredSeq: () => 1,
    snapshotId: () => {
      if (state.snapshotThrows) throw new Error("planted: the store read failed");
      return 1;
    },
    now: () => state.t,
    psi: () => state.psi,
    load1: () => 1,
    stopMode: false,
    onTrigger: (s) => triggers.push(s),
    onGuarded: (g) => guarded.push(g),
    sleep: (start, end) => state.sleep(start, end),
    wallNow: () => 1_000_000_000_000 + state.t,
    ...o,
  });
  /** Through `feedTierSlowdown`, so an error in the monitor is caught as it is in a run. */
  const rows = (n: number, ratio: number, stepMs = 1000) => {
    for (let i = 0; i < n; i++) {
      state.id += 1;
      feedTierSlowdown(
        mon,
        {
          mutantCode: "M1",
          outcome: "pass",
          ownDurationMs: ratio * 100,
          ref: { codeunitId: 1, codeunitName: "T", method: "T" },
        },
        0,
        state.id,
      );
      state.t += stepMs;
    }
  };
  mon.beginBatch();
  return { mon, triggers, guarded, state, rows };
}

const answer = (m: TierSlowdownMonitor) => {
  const s = m.judgeBatch();
  return s.state === "unknown" ? s.reason : s.state;
};

describe("PR-847: one batch's tier state", () => {
  test("control: 50 readings at their baseline speed are not slowed, and the arming line is unchanged", () => {
    const r = rig();
    r.rows(50, 1);
    expect(r.mon.judgeBatch()).toEqual({
      state: "not-slowed",
      kept: 50,
      dropped: 0,
      skipped: 0,
      blockMedians: [1],
    });
    expect(r.mon.armingLine()).toEndWith("; not triggered");
  });

  test("no monitor is unknown, never not-slowed", () => {
    expect(tierBatchState(undefined)).toMatchObject({ state: "unknown", reason: "no monitor" });
  });

  test("row 1: a triggered monitor is slowed, in its batch and in every later one", () => {
    const r = rig();
    r.rows(120, 6, 60_000);
    expect(r.triggers).toHaveLength(1);
    expect(answer(r.mon)).toBe("slowed"); // row 4 would also store nothing, so the answer itself is asserted
    r.mon.beginBatch();
    r.rows(60, 1);
    expect(answer(r.mon)).toBe("slowed");
    expect(r.mon.armingLine()).toContain("; TRIGGERED");
  });

  test("row 2: an error in every reading is unknown, though `fed` counted the readings", () => {
    const r = rig();
    r.state.snapshotThrows = true;
    r.rows(60, 1);
    expect(r.mon.fed).toBe(60);
    expect(r.mon.judgeBatch()).toMatchObject({
      state: "unknown",
      reason: "monitor error",
      kept: 0,
    });
  });

  test("row 2: an error is the batch's own; a later batch without one is judged on its readings", () => {
    const r = rig();
    r.rows(60, 1);
    r.state.snapshotThrows = true;
    r.rows(1, 1);
    r.state.snapshotThrows = false;
    expect(answer(r.mon)).toBe("monitor error");
    r.mon.beginBatch();
    r.rows(60, 1);
    expect(answer(r.mon)).toBe("not-slowed");
  });

  test("row 3: more than 5% of the readings lost to the suspend log is unknown; exactly 5% is not", () => {
    const r = rig();
    r.rows(95, 1);
    r.state.sleep = () => UNKNOWN;
    r.rows(5, 1);
    expect(r.mon.judgeBatch()).toMatchObject({ state: "not-slowed", kept: 95, dropped: 5 });
    r.rows(1, 1);
    expect(answer(r.mon)).toBe("suspend log");
  });

  test("row 3: a fully unreadable log names the suspend log, not too few readings", () => {
    const r = rig();
    r.state.sleep = () => {
      throw new Error("planted: malformed log");
    };
    r.rows(60, 1);
    expect(r.mon.judgeBatch()).toMatchObject({ reason: "suspend log", kept: 0, dropped: 60 });
    expect(r.mon.armingLine()).toEndWith("; could not judge: suspend log");
  });

  test("row 3: a log that vanishes mid-run is unknown; a host without any log is judged", () => {
    const r = rig();
    r.rows(60, 1);
    r.state.sleep = () => undefined;
    r.rows(60, 1);
    expect(answer(r.mon)).toBe("suspend log");
    r.mon.beginBatch();
    r.rows(60, 1);
    expect(answer(r.mon)).toBe("suspend log"); // still gone
    const none = rig();
    none.state.sleep = () => undefined;
    none.rows(60, 1);
    expect(answer(none.mon)).toBe("not-slowed");
  });

  test("row 4: a slow tail that does not fill a block is seen", () => {
    const r = rig();
    r.rows(100, 1);
    r.rows(49, 6);
    expect(r.mon.judgeBatch()).toMatchObject({
      state: "unknown",
      reason: "hot, not confirmed",
      blockMedians: [1, 1],
    });
  });

  test("row 4: one hot block in the middle is enough, and it stays for later batches", () => {
    const r = rig();
    r.rows(50, 1);
    r.rows(50, 2.5);
    r.rows(50, 1);
    expect(answer(r.mon)).toBe("hot, not confirmed");
    r.mon.beginBatch();
    r.rows(60, 1);
    expect(answer(r.mon)).toBe("hot, not confirmed");
  });

  test("row 4: a hot batch that another row answers is still remembered", () => {
    const r = rig();
    r.rows(60, 6);
    r.state.snapshotThrows = true;
    r.rows(1, 1);
    r.state.snapshotThrows = false;
    expect(answer(r.mon)).toBe("monitor error");
    r.mon.beginBatch();
    r.rows(60, 1);
    expect(answer(r.mon)).toBe("hot, not confirmed");
  });

  test("row 4: a hot window that a guard held back is unknown, also when this batch's own blocks are not hot", () => {
    const r = rig();
    r.state.psi = 50;
    r.rows(120, 6, 60_000);
    expect(r.triggers).toHaveLength(0);
    expect(r.mon.guardedChecks).toBeGreaterThan(0);
    r.mon.beginBatch();
    r.rows(60, 1);
    expect(answer(r.mon)).toBe("hot, not confirmed");
  });

  test("row 4: a hot window that the suspend log held back is unknown too", () => {
    const r = rig();
    // Each reading's own window is clean; the hour-long span a stop would rest on is not.
    r.state.sleep = (start, end) => (end - start > 600_000 ? UNKNOWN : CLEAN);
    r.rows(120, 6, 60_000);
    expect(r.triggers).toHaveLength(0);
    expect(r.mon.sleepGuardedChecks).toBeGreaterThan(0);
    expect(r.mon.guardedChecks).toBe(0);
    r.mon.beginBatch();
    r.rows(20, 1); // no check falls due, so only the earlier guard can say hot
    expect(answer(r.mon)).toBe("hot, not confirmed");
  });

  test("row 5: 49 readings are too few, and never hot", () => {
    const r = rig();
    r.rows(49, 1);
    expect(answer(r.mon)).toBe("too few readings");
    r.mon.beginBatch();
    r.rows(30, 6);
    expect(answer(r.mon)).toBe("too few readings");
    r.mon.beginBatch();
    r.rows(60, 1);
    expect(answer(r.mon)).toBe("not-slowed"); // too few is the batch's own
  });

  test("a long good batch never vouches for a later batch that read nothing", () => {
    const r = rig();
    r.rows(6000, 1);
    expect(answer(r.mon)).toBe("not-slowed");
    r.mon.beginBatch();
    expect(answer(r.mon)).toBe("too few readings");
    r.mon.beginBatch();
    r.state.sleep = () => UNKNOWN;
    r.rows(300, 1);
    expect(r.mon.judgeBatch()).toMatchObject({ reason: "suspend log", kept: 0, dropped: 300 });
  });

  test("readings without a usable baseline are counted as skipped, per batch", () => {
    const r = rig();
    r.state.reference = 10;
    r.rows(7, 1);
    r.mon.beginBatch();
    r.rows(3, 1);
    r.state.reference = undefined;
    r.rows(2, 1);
    expect(r.mon.judgeBatch()).toMatchObject({ kept: 0, dropped: 0, skipped: 5 });
  });

  test("beginBatch and judgeBatch change neither the trigger nor the drop warning", () => {
    const run = (batches: boolean) => {
      const r = rig();
      const edge = () => {
        if (!batches) return;
        r.mon.judgeBatch();
        r.mon.beginBatch();
      };
      r.state.sleep = () => UNKNOWN;
      r.rows(40, 1, 60_000);
      edge();
      r.state.sleep = () => CLEAN;
      r.rows(30, 1, 60_000);
      const warning = r.mon.sleepDropWarning();
      edge();
      r.rows(130, 6, 60_000);
      return { warning, triggers: r.triggers, fed: r.mon.fed, checks: r.mon.checks };
    };
    const split = run(true);
    expect(split.warning).toBeDefined();
    expect(split.triggers).toHaveLength(1);
    expect(split).toEqual(run(false));
  });

  test("the seam lowers the fewest readings, and the tail is then that many", () => {
    const r = rig({ minReadings: 5 });
    r.rows(5, 1);
    expect(answer(r.mon)).toBe("not-slowed");
    r.rows(5, 6);
    expect(answer(r.mon)).toBe("hot, not confirmed");
  });
});
