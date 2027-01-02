import { describe, expect, test } from "bun:test";
import type { MutantManifestEntry } from "@lethal/schemata";
import type { RunEvent, RunEventInput } from "../src/events";
import { createProgressRenderer } from "../src/progress-renderer";

function lines(): { out: string[]; write: (l: string) => void } {
  const out: string[] = [];
  return { out, write: (l) => out.push(l) };
}

// The task-5 brief's own `ev` helper typed its first parameter `Omit<RunEvent, "seq">` — but
// `Omit` on a discriminated union collapses to the fields common to every member (just `type`),
// which is not what was meant and does not typecheck against the union's 18 real variants.
// `RunEventInput` already IS "a RunEvent minus `seq`" by construction (`RunEvent = RunEventInput
// & Base`, `Base = { seq }`) and stays a proper discriminated union, so it's used directly here.
const ev = (e: RunEventInput, seq = 1): RunEvent => ({ ...e, seq }) as RunEvent;

/** One realistic `MutantManifestEntry`, styled after events.test.ts's `sampleMutant` — every
 *  mutant-carrying event below reuses this shape rather than inventing a fresh one per test. */
function mutantFixture(mutantId: string): MutantManifestEntry {
  return {
    mutantId,
    file: "Al/Codeunit/Codeunit 50100 Sales Helper.al",
    startIndex: 1200,
    endIndex: 1240,
    startLine: 45,
    operatorName: "lethal.void-method-call",
    operatorVersion: "1.0.0",
    astHash: "hashA1",
    objectType: "codeunit",
    codeunitId: 50100,
    codeunitName: "Sales Helper",
    procedureName: "ComputeTotal",
    procedureScope: "public",
    originalText: "TotalAmount := Quantity * UnitPrice;",
    mutatedText: "",
  };
}

describe("R966: the stop line names its cause", () => {
  const stop = (extra: Partial<Extract<RunEventInput, { type: "time-budget-reached" }>>) => {
    const { out, write } = lines();
    createProgressRenderer(write, { heartbeatMs: 30_000 })(
      ev({
        type: "time-budget-reached",
        budgetSeconds: 3600,
        unscheduledCount: 43,
        batchesNotStarted: 0,
        baselineStopped: { testsRun: 8, testsTotal: 1979 },
        ...extra,
      }),
    );
    return out.join("\n");
  };
  test("a spent budget says TIME BUDGET REACHED and the budget", () => {
    const t = stop({});
    expect(t).toContain("TIME BUDGET REACHED IN THE BASELINE: 8 of 1979 test(s) ran.");
    expect(t).toContain("TIME BUDGET REACHED: --time-budget 3600 s used up; 43 mutant(s)");
  });
  test("a signal says STOPPED BY SIGNAL, never a spent budget", () => {
    const t = stop({ stoppedBySignal: true });
    expect(t).toContain(
      "STOPPED BY SIGNAL (SIGTERM, SIGINT or SIGHUP) IN THE BASELINE: 8 of 1979 test(s) ran.",
    );
    expect(t).toContain("STOPPED BY SIGNAL (SIGTERM, SIGINT or SIGHUP): 43 mutant(s) left out");
    expect(t).not.toContain("TIME BUDGET");
    expect(t).not.toContain("used up");
  });
  test("R1587: a stop after the main pass does not say that the run is finished: a recheck may be open", () => {
    const t = stop({ stoppedBySignal: true, afterMainPass: true });
    expect(t).toContain("AFTER THE MAIN PASS: every mutant was scored.");
    expect(t).not.toContain("finished");
  });
  test("the memory guard says so, never a spent budget", () => {
    const t = stop({
      budgetSeconds: 0,
      stoppedByMemory: {
        usedBytes: 30 * 2 ** 30,
        boundBytes: 28 * 2 ** 30,
        source: "/sys/fs/cgroup/memory.max",
      },
    });
    expect(t).toContain("STOPPED BY THE MEMORY GUARD IN THE BASELINE: 8 of 1979 test(s) ran.");
    expect(t).not.toContain("TIME BUDGET");
    expect(t).not.toContain("--time-budget 0 s");
  });
});

// PR-599 (R1300): the pace comes from wall time on the (seamed) monotonic clock, not from `durationMs`, which on bcdev
// left out the confirmations (a median of 53 s beside a real 167 s a covered mutant).
describe("PR-599: the progress line's pace", () => {
  const scored = (id: string, verdict: string, covering: string[]): RunEventInput =>
    ({
      type: "mutant-scored",
      mutant: mutantFixture(id),
      verdict,
      batchIndex: 0,
      durationMs: covering.length > 0 ? 5_000 : 0, // the covering call alone: never the pace
      coveringTests: covering,
    }) as unknown as RunEventInput;

  test("covered mutants an hour and an ETA from elapsed time; carried covered count as done, not as pace", () => {
    const { out, write } = lines();
    let t = 0;
    const r = createProgressRenderer(write, { heartbeatMs: 0, now: () => t });
    r(ev({ type: "phase-entered", phase: "mutants" }));
    r(
      ev({
        type: "coverage-split",
        batchIndex: 0,
        untargetedTriggerCount: 0,
        coveredCount: 10,
        noCoverageCount: 2,
        unplaceableCount: 0,
        unplaceableMutants: [],
      }),
    );
    r(
      ev({
        type: "mutant-carried",
        mutant: mutantFixture("M1"),
        verdict: "survived",
        fromRunId: 1,
        batchIndex: 0,
      } as unknown as RunEventInput),
    );
    // Two covered mutants decided by calls in 1 h: 2/h; 10 - 2 live - 1 carried = 7 left, so 3 h 30 min.
    t = 1_800_000;
    r(ev(scored("M2", "killed", ["T.A"])));
    t = 3_600_000;
    r(ev(scored("M3", "survived", ["T.A"])));
    // PR-626: every term on the line: 2 in 1 h = 2.0/h, 1,800 s each, 7 left x 1,800 s = 3 h 30 min.
    expect(out.at(-1)).toContain(
      ", covered 3/10: 2 measured in 1h 0m = 2.0/h (1800.0s each), 7 left, ETA 3h 30m",
    );
  });

  // Red: count it as a measured one. The pace would then read twice as fast.
  test("R1520: a mutant no test was run against is done, is named, and is no pace", () => {
    const { out, write } = lines();
    let t = 0;
    const r = createProgressRenderer(write, { heartbeatMs: 0, now: () => t });
    r(ev({ type: "phase-entered", phase: "mutants" }));
    r(
      ev({
        type: "coverage-split",
        batchIndex: 0,
        untargetedTriggerCount: 0,
        coveredCount: 4,
        noCoverageCount: 0,
        unplaceableCount: 0,
        unplaceableMutants: [],
      }),
    );
    r(ev({ ...scored("M1", "survived", ["T.A"]), ranNothing: true } as RunEventInput));
    expect(out.at(-1)).toContain(", 1 without a test run"); // also before anything was measured
    t = 3_600_000;
    r(ev(scored("M2", "killed", ["T.A"])));
    expect(out.at(-1)).toContain(
      ", covered 2/4: 1 measured in 1h 0m = 1.0/h (3600.0s each), 1 without a test run, 2 left, ETA 2h 0m",
    );
  });

  test("a no-coverage mutant is neither pace nor covered; before any covered mutant there is no pace", () => {
    const { out, write } = lines();
    let t = 0;
    const r = createProgressRenderer(write, { heartbeatMs: 0, now: () => t });
    r(ev({ type: "phase-entered", phase: "mutants" }));
    t = 60_000;
    r(ev(scored("M1", "no-coverage", [])));
    expect(out.at(-1)).not.toContain("covered");
  });

  // Review 4/5: no coverage-split (coverage "none", bcdev client mode), or more decided than it planned (R644's
  // history candidates it leaves out): the pace alone, never "/0" or an ETA cut short.
  test("no planned count, or one overrun: the pace without '/N' and without an ETA", () => {
    const { out, write } = lines();
    let t = 0;
    const r = createProgressRenderer(write, { heartbeatMs: 0, now: () => t });
    r(ev({ type: "phase-entered", phase: "mutants" }));
    t = 3_600_000;
    r(ev(scored("M1", "killed", ["T.A"])));
    expect(out.at(-1)).toContain(", covered 1: 1 measured in 1h 0m = 1.0/h (3600.0s each)");
    expect(out.at(-1)).not.toContain("ETA");
    r(
      ev({
        type: "coverage-split",
        batchIndex: 0,
        untargetedTriggerCount: 0,
        coveredCount: 1,
        noCoverageCount: 0,
        unplaceableCount: 0,
        unplaceableMutants: [],
      }),
    );
    r(ev(scored("M2", "killed", ["T.A"])));
    expect(out.at(-1)).toContain(", covered 2: 2 measured in 1h 0m = 2.0/h (1800.0s each)");
    expect(out.at(-1)).not.toContain("2/1");
  });

  // PR-626 review minor 1: under 10 min the elapsed time is in seconds; whole minutes ("1m") would not add up.
  test("a short elapsed time is printed in seconds, so it adds up", () => {
    const { out, write } = lines();
    let t = 0;
    const r = createProgressRenderer(write, { heartbeatMs: 0, now: () => t });
    r(ev({ type: "phase-entered", phase: "mutants" }));
    t = 89_000;
    for (const id of ["M1", "M2", "M3"]) r(ev(scored(id, "killed", ["T.A"])));
    expect(out.at(-1)).toContain(", covered 3: 3 measured in 89.0s = 121.3/h (29.7s each)");
  });

  // R1618: `coverage-split` comes once per batch, so before the last one the covered count is not the whole run's.
  describe("R1618: with several batches", () => {
    const split = (batchIndex: number, coveredCount: number, batchCount?: number) =>
      ev({
        type: "coverage-split",
        batchIndex,
        untargetedTriggerCount: 0,
        coveredCount,
        noCoverageCount: 0,
        unplaceableCount: 0,
        unplaceableMutants: [],
        ...(batchCount !== undefined ? { batchCount } : {}),
      });
    const start = () => {
      const { out, write } = lines();
      const at = { t: 0 };
      const r = createProgressRenderer(write, { heartbeatMs: 0, now: () => at.t });
      r(ev({ type: "phase-entered", phase: "mutants" }));
      const kill = (id: string, t: number) => {
        at.t = t;
        r(ev(scored(id, "killed", ["T.A"])));
        return out.at(-1);
      };
      return { r, kill };
    };

    // Red: leave `batchesSoFar` unset.
    test("while batches are to come: the batches so far are named, and there is no ETA", () => {
      const { r, kill } = start();
      r(split(0, 2, 3));
      expect(kill("M1", 1_800_000)).toBe(
        "mutants: 1, median call 5.0s, covered 1/2 in the batches so far (1 of 3): 1 measured in 30m = 2.0/h (1800.0s each), 1 left in them",
      );
      expect(kill("M2", 3_600_000)).toBe(
        "mutants: 2, median call 5.0s, covered 2/2 in the batches so far (1 of 3): 2 measured in 1h 0m = 2.0/h (1800.0s each)",
      );
    });

    // Red: compare with `<=`, or never clear `batchesSoFar`.
    test("in the last batch the ETA is back, also when a batch between had no split (red baseline)", () => {
      const { r, kill } = start();
      r(split(0, 1, 3));
      kill("M1", 1_800_000);
      r(split(2, 3, 3));
      expect(kill("M1", 3_600_000)).toContain(
        ", covered 2/4: 2 measured in 1h 0m = 2.0/h (1800.0s each), 2 left, ETA 1h 0m",
      );
    });

    // Red: leave `batchesSoFar` unset.
    test("after a resume the carried ones count as done, and there is still no ETA", () => {
      const { r, kill } = start();
      r(ev({ type: "resume-resolved", fromRunId: 3 } as unknown as RunEventInput));
      r(split(0, 4, 2));
      r(
        ev({
          type: "mutant-carried",
          mutant: mutantFixture("M1"),
          verdict: "survived",
          fromRunId: 3,
          batchIndex: 0,
        } as unknown as RunEventInput),
      );
      expect(kill("M2", 3_600_000)).toContain(
        ", covered 2/4 in the batches so far (1 of 2): 1 measured in 1h 0m = 1.0/h (3600.0s each), 2 left in them",
      );
    });

    // Red: treat a missing count as "more to come".
    test("a stream without the count prints as before", () => {
      const { r, kill } = start();
      r(split(0, 2));
      expect(kill("M1", 3_600_000)).toContain(
        ", covered 1/2: 1 measured in 1h 0m = 1.0/h (3600.0s each), 1 left, ETA 1h 0m",
      );
    });
  });
});

// PR-626 (R1306): a resumed segment's count is its own walk; the line says so, and says why it restarts low after a
// restart (PR-456 re-runs the prior run's kills and errors).
describe("PR-626: the progress line after a --resume", () => {
  const carried = (id: string, acrossRestart?: true): RunEventInput =>
    ({
      type: "mutant-carried",
      mutant: mutantFixture(id),
      verdict: "survived",
      fromRunId: 3,
      batchIndex: 0,
      ...(acrossRestart !== undefined ? { acrossRestart } : {}),
    }) as unknown as RunEventInput;
  const resolved = ev({
    type: "resume-resolved",
    fromRunId: 3,
    mode: "last",
    carryableCount: 271,
    strandedKeyCount: 0,
    retryStranded: false,
  } as unknown as RunEventInput);

  test("no resume: no segment wording", () => {
    const { out, write } = lines();
    const r = createProgressRenderer(write, { heartbeatMs: 0 });
    r(ev(carried("M1")));
    expect(out.at(-1)).toBe("mutants: 1");
  });

  test("a resume on the same database: this segment, the run resumed and what carried", () => {
    const { out, write } = lines();
    const r = createProgressRenderer(write, { heartbeatMs: 0 });
    r(resolved);
    r(ev(carried("M1")));
    expect(out.at(-1)).toBe("mutants: 1 this segment (resumed run 3, 1 covered carried)");
  });

  // Review MAJOR: a row's acrossRestart is also set on a same-database resume of a run that carried across one.
  test("a carried row flagged acrossRestart, with no resume-across-restart warning: no restart wording", () => {
    const { out, write } = lines();
    const r = createProgressRenderer(write, { heartbeatMs: 0 });
    r(resolved);
    r(ev(carried("M1", true)));
    expect(out.at(-1)).toBe("mutants: 1 this segment (resumed run 3, 1 covered carried)");
  });

  test("across a restart (the resume-across-restart warning): its kills and errors re-run", () => {
    const { out, write } = lines();
    const r = createProgressRenderer(write, { heartbeatMs: 0 });
    r(resolved);
    r(ev({ type: "warning", code: "resume-across-restart", message: "m" } as RunEventInput));
    r(
      ev({
        type: "mutant-skipped-stranded",
        mutant: mutantFixture("M2"),
        batchIndex: 0,
      } as unknown as RunEventInput),
    );
    expect(out.at(-1)).toBe(
      "mutants: 1 this segment (resumed run 3, 0 covered carried; across a restart: its kills and errors re-run), 1 stranded",
    );
  });

  // PR-627 (R1316): coverage-split's `resumeRecorded` tells a re-measured mutant from one past the earlier frontier.
  test("re-measured n of m and past the frontier, keyed by batch (ids are bare per batch)", () => {
    const { out, write } = lines();
    const r = createProgressRenderer(write, { heartbeatMs: 0 });
    const split = (batchIndex: number, coveredCount: number, resumeRecorded: string[]) =>
      ev({
        type: "coverage-split",
        batchIndex,
        untargetedTriggerCount: 0,
        coveredCount,
        noCoverageCount: 0,
        unplaceableCount: 0,
        unplaceableMutants: [],
        resumeRecorded,
      });
    const scored = (id: string, batchIndex: number, verdict = "killed") =>
      ev({
        type: "mutant-scored",
        mutant: mutantFixture(id),
        verdict,
        batchIndex,
        durationMs: 1_000,
        coveringTests: ["T.A"],
      } as unknown as RunEventInput);
    r(resolved);
    r(split(0, 4, ["M1", "M2", "M3"]));
    r(ev(carried("M1"))); // batch 0, listed: carried, so m = 3 - 1 = 2
    r(scored("M2", 0, "error")); // listed: re-measured, whatever its verdict now
    r(scored("M4", 0)); // not listed: past the frontier
    expect(out.at(-1)).toBe(
      "mutants: 3 this segment (resumed run 3, 1 covered carried, re-measured 1 of 2, 1 past its frontier), median call 1.0s",
    );
    r(split(1, 2, ["M5"]));
    r(scored("M1", 1)); // M1 again, in batch 1 where it is not listed: new
    r(scored("M5", 1)); // listed in batch 1: re-measured
    expect(out.at(-1)).toBe(
      "mutants: 5 this segment (resumed run 3, 1 covered carried, re-measured 2 of 3, 2 past its frontier), median call 1.0s",
    );
  });
});

describe("progress renderer", () => {
  test("names the phase on entry", () => {
    const { out, write } = lines();
    createProgressRenderer(write, { heartbeatMs: 30_000 })(
      ev({ type: "phase-entered", phase: "baseline", detail: "409 tests" }),
    );
    expect(out[0]).toContain("baseline");
    expect(out[0]).toContain("409 tests");
  });

  test("phase-entered also reports testCount/batchIndex when they carry the detail instead", () => {
    const { out, write } = lines();
    createProgressRenderer(write, { heartbeatMs: 30_000 })(
      ev({ type: "phase-entered", phase: "baseline", testCount: 409, batchIndex: 2 }),
    );
    expect(out[0]).toContain("409 tests");
    expect(out[0]).toContain("batch 2");
  });

  test("phase-left reports elapsed time", () => {
    const { out, write } = lines();
    createProgressRenderer(write, { heartbeatMs: 30_000 })(
      ev({ type: "phase-left", phase: "baseline", elapsedMs: 12_345 }),
    );
    expect(out[0]).toContain("baseline");
    expect(out[0]).toContain("12.3s");
  });

  test("reports both site and deployed counts — R92", () => {
    const { out, write } = lines();
    createProgressRenderer(write, { heartbeatMs: 30_000 })(
      ev({
        type: "mutation-set-generated",
        siteCount: 176,
        deployedCount: 148,
        hangCapableCount: 0,
        totalFiles: 554,
        instrumentableFiles: 441,
        notInstrumentedFiles: [],
        declarativeSiteFiles: [],
        preprocExcludedFiles: [],
        excludedByOnly: 0,
        excludedByExclude: 0,
        excludedByOperator: 0,
      }),
    );
    expect(out[0]).toContain("176");
    expect(out[0]).toContain("148");
  });

  test("baseline-batch-finished names failing tests, not just a count", () => {
    const { out, write } = lines();
    createProgressRenderer(write, { heartbeatMs: 30_000 })(
      ev({
        type: "baseline-batch-finished",
        batchIndex: 3,
        verdicts: [
          { name: "Data Tests.PassingOne", outcome: "pass", classification: [] },
          {
            name: "Data Tests.PageActionComputesNonZero",
            outcome: "fail",
            classification: ["tests-testpage-unsupported"],
            failureMessage: "no TestPage support in this fenced session",
          },
        ],
      }),
    );
    expect(out[0]).toContain("1/2");
    expect(out[0]).toContain("Data Tests.PageActionComputesNonZero");
  });

  test("coverage-split surfaces the no-coverage split live, not just at report time", () => {
    const { out, write } = lines();
    createProgressRenderer(write, { heartbeatMs: 30_000 })(
      ev({
        type: "coverage-split",
        batchIndex: 1,
        untargetedTriggerCount: 0,
        coveredCount: 34,
        noCoverageCount: 66,
        unplaceableCount: 0,
        unplaceableMutants: [],
      }),
    );
    expect(out[0]).toContain("34");
    expect(out[0]).toContain("66");
  });

  test("surfaces a warning rather than swallowing it", () => {
    const { out, write } = lines();
    createProgressRenderer(write, { heartbeatMs: 30_000 })(
      ev({ type: "warning", code: "stale-lease", message: "lease is old" }),
    );
    expect(out[0]).toContain("lease is old");
  });

  test("quarantined is surfaced, not silent", () => {
    const { out, write } = lines();
    createProgressRenderer(write, { heartbeatMs: 30_000 })(
      ev({ type: "quarantined", reason: "container needs recycle" }),
    );
    expect(out[0]).toContain("container needs recycle");
  });

  test("session-finished reports total elapsed time", () => {
    const { out, write } = lines();
    createProgressRenderer(write, { heartbeatMs: 30_000 })(
      ev({ type: "session-finished", elapsedMs: 1_078_000 }),
    );
    expect(out[0]).toContain("1078.0s");
  });

  test("does not print one line per mutant — the final table already exists", () => {
    const { out, write } = lines();
    const r = createProgressRenderer(write, { heartbeatMs: 30_000 });
    for (let i = 0; i < 50; i++) {
      r(
        ev(
          {
            type: "mutant-scored",
            mutant: mutantFixture(`M${i}`),
            verdict: "killed",
            batchIndex: 0,
            durationMs: 1,
            coveringTests: [],
          },
          i + 1,
        ),
      );
    }
    expect(out.length).toBeLessThan(5);
  });

  test("R914: the median times only mutants that ran, not no-coverage or known-survivor ones", () => {
    const { out, write } = lines();
    const r = createProgressRenderer(write, { heartbeatMs: 0 });
    const scored = (
      id: string,
      verdict: "killed" | "error" | "no-coverage" | "known-survivor",
      ms: number,
      coveringTests: string[] = [],
    ) =>
      r(
        ev({
          type: "mutant-scored",
          mutant: mutantFixture(id),
          verdict,
          batchIndex: 0,
          durationMs: ms,
          coveringTests,
        }),
      );
    scored("M0", "no-coverage", 0);
    scored("M1", "no-coverage", 0);
    scored("M2", "known-survivor", 0, ["T.A"]);
    scored("M5", "error", 0); // a failed deploy: recorded, never run
    scored("M6", "error", 0); // the same
    scored("M3", "killed", 4000, ["T.A"]);
    scored("M4", "killed", 6000, ["T.A"]);
    expect(out[out.length - 1]).toContain("median call 5.0s");
  });

  test("mutant-carried and mutant-skipped-stranded also count toward the mutant total", () => {
    const { out, write } = lines();
    const r = createProgressRenderer(write, { heartbeatMs: 30_000 });
    r(
      ev({
        type: "mutant-carried",
        mutant: mutantFixture("M0"),
        verdict: "killed",
        fromRunId: 1,
        batchIndex: 0,
        priorDurationMs: 500,
        coveringTests: [],
      }),
    );
    expect(out[0]).toContain("mutants: 1");
  });

  test("ignores an event type it does not render, without throwing", () => {
    const { out, write } = lines();
    expect(() =>
      createProgressRenderer(write, { heartbeatMs: 30_000 })(
        ev({ type: "stream-started", streamSchemaVersion: 1, runId: 1 }),
      ),
    ).not.toThrow();
    expect(out.length).toBe(0);
  });
});
