// PR-589 (R1293): the tier-slowdown monitor ignores readings whose wall-clock window the server1 suspend log marks
// suspended or cannot vouch for, and never stops on a window the log cannot vouch for. Spec: /coord/handoff/PR-589/
// design.md. Every direction is pinned by a test that goes red when that direction is reverted.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunEvent } from "../src/events";
import { feedTierSlowdown } from "../src/orchestrator";
import { createProgressRenderer } from "../src/progress-renderer";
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

  // Review N9: a check RUNS (fed reaches 100) with 60 suspended slow rows inside its hour and fewer than 50 valid rows
  // there. Kept, the suspended rows would fill the window past 50 and trigger; dropped, they never count.
  test("the minimum counts valid readings only: a check over 49 valid rows plus 60 dropped ones does not trigger", () => {
    let n = 0; // per-reading judgements (spans are always clean here)
    const r = rig((start, end) => {
      if (isSpan(start, end)) return CLEAN;
      n += 1;
      return n > 76 && n <= 136 ? SUSPENDED : CLEAN;
    });
    r.rows(51, 6, 1, 1.24 * MIN); // fed 51; the check at 50 sees 49 rows in its hour
    r.rows(25, 6, 52, 1.24 * MIN); // fed 76
    r.rows(60, 6, 77, 0.01 * MIN); // all suspended: dropped, inside the coming check's hour
    r.rows(24, 6, 137, 1.24 * MIN); // fed 100: the check runs here
    expect(r.mon.fed).toBe(100);
    expect(r.mon.checks).toBe(2);
    expect(r.mon.skippedSuspended).toBe(60);
    expect(r.triggers).toHaveLength(0);
  });

  test("a row's own end (when its call returned) is the window's end, not the feed time", () => {
    const r = rig(() => CLEAN);
    const end = r.state.wall - 700_000;
    r.mon.feed({ codeunitId: 1, method: "T", batchIndex: 0, ownMs: 600, endWallMs: end }, 1);
    expect(r.asked[0]?.end).toBe(end);
    expect(r.asked[0]?.start).toBe(end - 600 - TIER_SLOWDOWN_WALL_MARGIN_MS);
  });

  test("the orchestrator's feed passes the row's call end through (feedTierSlowdown)", () => {
    const r = rig(() => CLEAN);
    const end = r.state.wall - 900_000;
    feedTierSlowdown(
      r.mon,
      {
        mutantCode: "M0001",
        outcome: "pass",
        ownDurationMs: 600,
        ref: { codeunitId: 1, codeunitName: "C", method: "T" },
        endWallMs: end,
      },
      0,
      1,
    );
    expect(r.asked[0]?.end).toBe(end);
  });

  test("without a row end the window ends at the feed's wall time", () => {
    const r = rig(() => CLEAN);
    r.rows(1, 6, 1);
    expect(r.asked[0]?.end).toBe(1_000_000_000_000);
  });

  test("a monitor the log silenced (most readings dropped) gives a warning; a clean one does not", () => {
    const silenced = rig(() => UNKNOWN);
    silenced.rows(100, 1, 1);
    expect(silenced.mon.sleepDropWarning()).toContain("left out 100 of 100 passing readings");
    const clean = rig(() => CLEAN);
    clean.rows(100, 1, 1);
    expect(clean.mon.sleepDropWarning()).toBeUndefined();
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

  test("the console line names the suspend log, not the CPU pressure, for a sleep guard", () => {
    const out: string[] = [];
    const render = createProgressRenderer((l) => out.push(l), { heartbeatMs: 30_000 });
    const base = { seq: 1, atMs: 1, median: 6, rows: 50, spanMs: 3_600_000, psi: 5, load1: 1 };
    render({ type: "tier-slowdown-guarded", ...base, reason: "sleep" } as RunEvent);
    render({ type: "tier-slowdown-guarded", ...base, seq: 2 } as RunEvent);
    expect(out[0]).toContain("suspend log cannot vouch");
    expect(out[0]).not.toContain("CPU pressure");
    expect(out[1]).toContain("CPU pressure 5.0%");
  });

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

  test("a malformed log's error is cached for the ttl too (not re-read on every row)", () => {
    const dir = mkdtempSync(join(tmpdir(), "lethal-pr589-"));
    const path = join(dir, "sleep.jsonl");
    try {
      writeFileSync(path, "not json\n");
      let now = 0;
      const judge = cachedSleepJudge({
        env: { LETHAL_SLEEP_LOG: path },
        ttlMs: 10_000,
        nowMs: () => now,
      });
      expect(() => judge(0, 1)).toThrow();
      writeFileSync(path, ALIVE("2026-12-01T10:00:00Z")); // fixed, but within the ttl the error stands
      now = 5_000;
      expect(() => judge(0, 1)).toThrow();
      now = 10_000;
      expect(() => judge(0, 1)).not.toThrow();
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
