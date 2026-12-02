// PR-589 (R1293): the tier-slowdown monitor ignores readings whose wall-clock window the server1 suspend log marks
// suspended or cannot vouch for, and never stops on a window the log cannot vouch for. Spec: /coord/handoff/PR-589/
// design.md. Every direction is pinned by a test that goes red when that direction is reverted.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type SleepVerdict, cachedSleepJudge } from "../src/sleep-log";
import {
  TIER_SLOWDOWN_WALL_MARGIN_MS,
  type TierSlowdownGuarded,
  TierSlowdownMonitor,
  type TierSlowdownStop,
} from "../src/tier-slowdown";

const MIN = 60_000;
const CLEAN: SleepVerdict = { verdict: "clean" };
const SUSPENDED: SleepVerdict = {
  verdict: "suspended",
  overlaps: [{ suspended: "a", resumed: "b", seconds: 600, kind: "suspend" }],
};
const UNKNOWN: SleepVerdict = { verdict: "unknown", why: "a writer gap" };

/**
 * Reference 100 ms for every test (a row's ratio is its own ms / 100). The monotonic and the wall clock both advance by
 * `stepMs` per row. `judge` answers the suspend log for a wall window; `undefined` means "no log on this host".
 */
function rig(
  judge: ((start: number, end: number) => SleepVerdict | undefined) | "absent",
  stopMode = true,
) {
  const triggers: TierSlowdownStop[] = [];
  const guarded: TierSlowdownGuarded[] = [];
  const asked: { start: number; end: number }[] = [];
  const state = { t: 0, wall: 1_000_000_000_000 };
  const mon = new TierSlowdownMonitor({
    reference: () => 100,
    scoredSeq: () => 1,
    snapshotId: () => 1,
    now: () => state.t,
    psi: () => 5,
    load1: () => 1,
    stopMode,
    onTrigger: (s) => triggers.push(s),
    onGuarded: (g) => guarded.push(g),
    ...(judge === "absent"
      ? {}
      : {
          sleep: (start: number, end: number) => {
            asked.push({ start, end });
            return judge(start, end);
          },
          wallNow: () => state.wall,
        }),
  });
  const rows = (n: number, ratio: number, firstId: number, stepMs = MIN) => {
    for (let i = 0; i < n; i++) {
      mon.feed({ codeunitId: 1, method: "T", batchIndex: 0, ownMs: ratio * 100 }, firstId + i);
      state.t += stepMs;
      state.wall += stepMs;
    }
  };
  return { mon, triggers, guarded, asked, state, rows };
}

/** A per-reading window is short (a row's own ms plus the margin); a trigger's span is an hour. */
const isSpan = (start: number, end: number) => end - start > 10 * MIN;

describe("PR-589: each reading is judged by the suspend log", () => {
  test("control: no judge wired (as before PR-589), 100 slow rows trigger", () => {
    const r = rig("absent");
    r.rows(100, 6, 1);
    expect(r.triggers).toHaveLength(1);
    expect(r.mon.skippedSuspended + r.mon.skippedSleepUnknown).toBe(0);
  });

  test("a clean log: kept, the same trigger", () => {
    const r = rig(() => CLEAN);
    r.rows(100, 6, 1);
    expect(r.triggers).toHaveLength(1);
    expect(r.mon.fed).toBe(100);
  });

  test("no log on this host (undefined): kept, and the arming line says so", () => {
    const r = rig(() => undefined);
    r.rows(100, 6, 1);
    expect(r.triggers).toHaveLength(1);
    expect(r.mon.armingLine()).toContain("suspend log: none on this host");
  });

  test("a reading in a suspend is dropped and counted, never fed: 100 suspended slow rows do not trigger", () => {
    const r = rig(() => SUSPENDED);
    r.rows(100, 6, 1);
    expect(r.triggers).toHaveLength(0);
    expect(r.mon.skippedSuspended).toBe(100);
    expect(r.mon.fed).toBe(0);
  });

  test("a reading the log cannot vouch for is dropped and counted", () => {
    const r = rig(() => UNKNOWN);
    r.rows(100, 6, 1);
    expect(r.triggers).toHaveLength(0);
    expect(r.mon.skippedSleepUnknown).toBe(100);
  });

  test("a log that throws (malformed) reads as unknown, never as clean", () => {
    const r = rig(() => {
      throw new Error("bad line");
    });
    r.rows(100, 6, 1);
    expect(r.triggers).toHaveLength(0);
    expect(r.mon.skippedSleepUnknown).toBe(100);
  });

  test("the reading's window is its own duration plus the margin, ending now", () => {
    const r = rig(() => CLEAN);
    r.rows(1, 6, 1);
    const a = r.asked[0];
    expect(a).toBeDefined();
    expect((a?.end ?? 0) - (a?.start ?? 0)).toBe(600 + TIER_SLOWDOWN_WALL_MARGIN_MS);
  });

  test("the minimum counts valid readings only: 60 suspended rows plus 49 clean slow rows do not trigger", () => {
    let n = 0;
    const r = rig((start, end) => (isSpan(start, end) ? CLEAN : n++ < 60 ? SUSPENDED : CLEAN));
    r.rows(60, 6, 1, 0.5 * MIN); // all suspended, inside the hour
    r.rows(49, 6, 61, 1.24 * MIN); // 49 clean rows: at most 49 in the window
    expect(r.triggers).toHaveLength(0);
    expect(r.mon.skippedSuspended).toBe(60);
  });

  test("dropped readings are carried on the trigger's figures (event and report)", () => {
    let n = 0;
    const r = rig((start, end) => (isSpan(start, end) ? CLEAN : n++ < 3 ? SUSPENDED : CLEAN));
    r.rows(103, 6, 1);
    expect(r.triggers).toHaveLength(1);
    expect(r.triggers[0]?.droppedSuspended).toBe(3);
    expect(r.triggers[0]?.droppedSleepUnknown).toBeUndefined();
  });
});

describe("PR-589: never stop on a window the log cannot vouch for", () => {
  for (const stopMode of [true, false]) {
    test(`clean readings but an unvouched span: guarded with reason sleep, no trigger (${stopMode ? "stop" : "shadow"})`, () => {
      const r = rig((start, end) => (isSpan(start, end) ? UNKNOWN : CLEAN), stopMode);
      r.rows(100, 6, 1);
      expect(r.triggers).toHaveLength(0);
      expect(r.mon.sleepGuardedChecks).toBeGreaterThan(0);
      expect(r.guarded).toHaveLength(1);
      expect(r.guarded[0]?.reason).toBe("sleep");
    });
  }

  test("a suspend in the span between clean readings also guards", () => {
    const r = rig((start, end) => (isSpan(start, end) ? SUSPENDED : CLEAN));
    r.rows(100, 6, 1);
    expect(r.triggers).toHaveLength(0);
    expect(r.guarded[0]?.reason).toBe("sleep");
  });
});

describe("PR-589: cachedSleepJudge reads the log at most once per ttl", () => {
  const ALIVE = (iso: string) => `{"alive":"${iso}"}\n`;

  test("a missing log is undefined (no log on this host)", () => {
    const dir = mkdtempSync(join(tmpdir(), "lethal-pr589-"));
    try {
      const judge = cachedSleepJudge({ env: { LETHAL_SLEEP_LOG: join(dir, "none.jsonl") } });
      expect(judge(0, 1)).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("within the ttl the first read stands; after it the file is read again", () => {
    const dir = mkdtempSync(join(tmpdir(), "lethal-pr589-"));
    const path = join(dir, "sleep.jsonl");
    try {
      const t0 = Date.parse("2026-12-01T10:00:00Z");
      writeFileSync(path, ALIVE("2026-12-01T09:55:00Z") + ALIVE("2026-12-01T10:00:00Z"));
      let now = t0;
      const judge = cachedSleepJudge({
        env: { LETHAL_SLEEP_LOG: path },
        ttlMs: 10_000,
        nowMs: () => now,
      });
      const win = (): SleepVerdict | undefined => judge(t0 - 60_000, t0);
      expect(win()?.verdict).toBe("clean");
      // A suspend appears in the file; within the ttl the cached copy still says clean.
      writeFileSync(
        path,
        `${ALIVE("2026-12-01T09:55:00Z")}{"suspended":"2026-12-01T09:59:30Z","resumed":"2026-12-01T10:00:00Z","seconds":30,"kind":"suspend"}\n${ALIVE("2026-12-01T10:00:00Z")}`,
      );
      now = t0 + 5_000;
      expect(win()?.verdict).toBe("clean");
      now = t0 + 10_000;
      expect(win()?.verdict).toBe("suspended");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
