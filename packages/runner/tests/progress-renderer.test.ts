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
      "STOPPED BY SIGNAL (SIGTERM or SIGINT) IN THE BASELINE: 8 of 1979 test(s) ran.",
    );
    expect(t).toContain("STOPPED BY SIGNAL (SIGTERM or SIGINT): 43 mutant(s) left out");
    expect(t).not.toContain("TIME BUDGET");
    expect(t).not.toContain("used up");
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
    expect(out.at(-1)).toContain(", covered 3/10 at 2.0/h, ETA 3h 30m");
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
    expect(out.at(-1)).toContain(", covered 1 at 1.0/h");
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
    expect(out.at(-1)).toContain(", covered 2 at 2.0/h");
    expect(out.at(-1)).not.toContain("2/1");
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
    expect(out[out.length - 1]).toContain("median 5.0s");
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
