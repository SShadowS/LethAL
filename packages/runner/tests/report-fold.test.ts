import { describe, expect, test } from "bun:test";
import type { MutantManifestEntry } from "@lethal/schemata";
import type { TestOutcome } from "../src/backend";
import type { BaselineClassification, RunEvent, RunEventInput } from "../src/events";
import { buildReport, renderConsole } from "../src/report";
import type { SessionReport } from "../src/report";
import { foldEvents } from "../src/report-fold";
import type { FoldStatics } from "../src/report-fold";
import { RESTRICTIVE_DEFAULT_DIAGNOSIS } from "../src/restrictive-default";
import { TESTPAGE_REFUSED_DIAGNOSIS, testPageNotRunMessage } from "../src/testpage-unsupported";

/**
 * `foldEvents` (report-fold.ts) — the presence-asserting fold, event-stream refactor (spec
 * 2026-08-05 §A, "AMENDED AFTER TASK-2 REVIEW"). The brief's original skeleton is superseded here:
 * `FoldStatics` is the closed set `{ caps, only, testsOnly, stopHungSessions }`, and
 * `baseline-finished` (the brief's original event) does not exist — it was deleted in favour of
 * `baseline-batch-finished`, which carries per-test verdicts + classification rather than a bare
 * aggregate (events.ts's own doc comment: "events carry facts, consumers compute aggregates").
 */

const STATICS: FoldStatics = {
  caps: {
    kind: "bcdev",
    authoritative: true,
    coverage: "procedure",
    deploy: "publish",
    isolation: "session",
  },
  buildSymbols: [],
};

function seq(events: readonly RunEventInput[]): RunEvent[] {
  return events.map((e, i) => ({ ...e, seq: i + 1 }) as RunEvent);
}

function mutant(id: string, over: Partial<MutantManifestEntry> = {}): MutantManifestEntry {
  return {
    mutantId: id,
    file: "Al/Codeunit/Codeunit 50100 Sales Helper.al",
    startIndex: 100,
    endIndex: 140,
    startLine: 10,
    operatorName: "lethal.void-method-call",
    operatorVersion: "1.0.0",
    astHash: `hash-${id}`,
    objectType: "codeunit",
    codeunitId: 50100,
    codeunitName: "Sales Helper",
    procedureName: "ComputeTotal",
    procedureScope: "public",
    originalText: "TotalAmount := Quantity * UnitPrice;",
    mutatedText: "",
    ...over,
  };
}

/** A minimal, complete, non-throwing prefix every positive test can extend. */
function baseEvents(): RunEventInput[] {
  return [
    {
      type: "mutation-set-generated",
      siteCount: 1,
      deployedCount: 1,
      hangCapableCount: 0,
      totalFiles: 1,
      instrumentableFiles: 1,
      notInstrumentedFiles: [],
      declarativeSiteFiles: [],
      preprocExcludedFiles: [],
      excludedByOnly: 0,
      excludedByExclude: 0,
      excludedByOperator: 0,
    },
    {
      type: "baseline-batch-finished",
      batchIndex: 0,
      verdicts: [{ name: "Sales Helper Tests.T1", outcome: "pass", classification: [] }],
    },
    // R106: a batch that finishes baseline with a GREEN test under a coverage-claiming mode always
    // reaches the coverage filter and always emits this. A fixture without it describes a stream
    // `runSession` cannot produce — and this file's own lesson is that a fixture describing an
    // unreachable state proves nothing about the code that reads it.
    {
      type: "coverage-split",
      batchIndex: 0,
      untargetedTriggerCount: 0,
      coveredCount: 1,
      noCoverageCount: 0,
      unplaceableCount: 0,
      unplaceableMutants: [],
    },
  ];
}

/**
 * A minimal, complete baseline-only stream: `mutation-set-generated`, `tests-discovered` (one
 * entry per verdict, so `validity.baselineTests.total` is the verdict count, not a fixture
 * constant), the given `baseline-batch-finished` verdicts, a `coverage-split` when the batch owes
 * one (R106: any `pass` verdict reaches the coverage filter), and `session-finished`. Returns the
 * built `SessionReport` directly, since R-236c's fields (`testPageRefused`, `validity.caveats`,
 * `validity.scoreDescribes`) live there, not on `FoldedReport`.
 */
function buildWithBaseline(
  verdicts: ReadonlyArray<{
    readonly name: string;
    readonly outcome: TestOutcome;
    readonly classification: readonly BaselineClassification[];
    readonly failureMessage?: string;
  }>,
  /** R658: the batch's `stoppedBudgetMs`, when a verdict is `baseline-test-stopped`. */
  stoppedBudgetMs?: number,
): SessionReport {
  const events: RunEventInput[] = [
    {
      type: "mutation-set-generated",
      // No mutant row follows, so none is planned (R1423: a missing row is said in the score sentence).
      siteCount: 0,
      deployedCount: 0,
      hangCapableCount: 0,
      totalFiles: 1,
      instrumentableFiles: 1,
      notInstrumentedFiles: [],
      declarativeSiteFiles: [],
      preprocExcludedFiles: [],
      excludedByOnly: 0,
      excludedByExclude: 0,
      excludedByOperator: 0,
    },
    {
      type: "tests-discovered",
      tests: verdicts.map((v, i) => {
        const dot = v.name.indexOf(".");
        return {
          codeunitId: i,
          codeunitName: dot >= 0 ? v.name.slice(0, dot) : v.name,
          method: dot >= 0 ? v.name.slice(dot + 1) : v.name,
        };
      }),
    },
    {
      type: "baseline-batch-finished",
      batchIndex: 0,
      ...(stoppedBudgetMs !== undefined ? { stoppedBudgetMs } : {}),
      verdicts,
    },
  ];
  if (verdicts.some((v) => v.outcome === "pass")) {
    events.push({
      type: "coverage-split",
      batchIndex: 0,
      untargetedTriggerCount: 0,
      coveredCount: 1,
      noCoverageCount: 0,
      unplaceableCount: 0,
      unplaceableMutants: [],
    });
  }
  events.push({ type: "session-finished", elapsedMs: 10 });
  return buildReport(STATICS, seq(events));
}

describe("foldEvents — mandatory events, throwing rather than defaulting", () => {
  test("THROWS when mutation-set-generated never arrived", () => {
    const events = seq([
      { type: "baseline-batch-finished", batchIndex: 0, verdicts: [] },
      { type: "session-finished", elapsedMs: 10 },
    ]);
    expect(() => foldEvents(STATICS, events)).toThrow(/mutation-set-generated/);
  });

  test("THROWS when neither baseline-batch-finished nor quarantined arrived, and a batch published", () => {
    const events = seq([
      {
        type: "mutation-set-generated",
        siteCount: 9,
        deployedCount: 8,
        hangCapableCount: 0,
        totalFiles: 3,
        instrumentableFiles: 2,
        notInstrumentedFiles: [],
        declarativeSiteFiles: [],
        preprocExcludedFiles: [],
        excludedByOnly: 0,
        excludedByExclude: 0,
        excludedByOperator: 0,
      },
      { type: "batch-published", batchIndex: 0, guardCount: 8, elapsedMs: 100 },
      { type: "session-finished", elapsedMs: 10 },
    ]);
    expect(() => foldEvents(STATICS, events)).toThrow(/baseline-batch-finished.*quarantined/s);
  });

  test("THROWS when session-finished never arrived — a truncated stream is not a report", () => {
    const events = seq(baseEvents());
    expect(() => foldEvents(STATICS, events)).toThrow(/session-finished/);
  });

  test("R1606: the report names the baseline's cross-check samples when the session's end does, and only then", () => {
    const start: RunEventInput[] = [
      {
        type: "mutation-set-generated",
        siteCount: 0,
        deployedCount: 0,
        hangCapableCount: 0,
        totalFiles: 1,
        instrumentableFiles: 1,
        notInstrumentedFiles: [],
        declarativeSiteFiles: [],
        preprocExcludedFiles: [],
        excludedByOnly: 0,
        excludedByExclude: 0,
        excludedByOperator: 0,
      },
      { type: "baseline-batch-finished", batchIndex: 0, verdicts: [] },
    ];
    const baselineCrossChecks = [{ compiledTwice: ["Codeunit1"], secondRunOnly: ["Codeunit2"] }];
    const of = (end: RunEventInput) => buildReport(STATICS, seq([...start, end]));
    expect(
      of({ type: "session-finished", elapsedMs: 10, baselineCrossChecks }).baselineCrossChecks,
    ).toEqual(baselineCrossChecks);
    expect(of({ type: "session-finished", elapsedMs: 10 })).not.toHaveProperty(
      "baselineCrossChecks",
    );
    // R1606: what the samples with a second run only do not show. Red: leave the sentence out, or print it always.
    const lineOf = (check: object) =>
      renderConsole(
        of({
          type: "session-finished",
          elapsedMs: 10,
          baselineCrossChecks: [{ compiledTwice: ["Codeunit1"], secondRunOnly: [], ...check }],
        }),
      )
        .split("\n")
        .find((l) => l.startsWith("Baseline cross-check: "));
    const unseen = (n: number) =>
      `Those ${n} ran both times in al-runner's serve mode. If a test of theirs answers otherwise in its one-shot mode, this check did not see it, and a mutant that only such a test kills can read survived (R1606).`;
    const secondRunOnly = ["Codeunit2", "Codeunit3"];
    expect(lineOf({ secondRunOnly })).toEndWith(
      `2 other(s) with a second run only (LETHAL_V3_FRESH_SERVE_SAMPLES). ${unseen(2)}`,
    );
    expect(lineOf({})).toEndWith("(LETHAL_V3_FRESH_SERVE_SAMPLES).");
    // The baseline that is used then comes from processes of their own.
    expect(lineOf({ secondRunOnly, dropped: true })).not.toContain("serve mode");
    // The switch is on and this run made no such baseline. Red: say nothing then.
    const none = of({ type: "session-finished", elapsedMs: 10 });
    const said = (r: SessionReport) =>
      renderConsole(r).includes("this run has no check of whole test codeunits to list");
    expect(said({ ...none, v3Settings: { v3FreshServeSamples: true } })).toBe(true);
    expect(said({ ...none, v3Settings: {} })).toBe(false);
  });

  test("accepts the quarantined path instead of baseline-batch-finished", () => {
    const events = seq([
      {
        type: "mutation-set-generated",
        siteCount: 9,
        deployedCount: 8,
        hangCapableCount: 0,
        totalFiles: 3,
        instrumentableFiles: 2,
        notInstrumentedFiles: [],
        declarativeSiteFiles: [],
        preprocExcludedFiles: [],
        excludedByOnly: 0,
        excludedByExclude: 0,
        excludedByOperator: 0,
      },
      { type: "batch-published", batchIndex: 0, guardCount: 8, elapsedMs: 100 },
      { type: "quarantined", reason: "test in-flight-unknown" },
      { type: "session-finished", elapsedMs: 10 },
    ]);
    expect(() => foldEvents(STATICS, events)).not.toThrow();
  });

  test("accepts zero instrumentable files without baseline-batch-finished or quarantined", () => {
    // A project with no mutable sites: `planArtifacts` returns zero batches, so the baseline
    // literally never runs — orchestrator.test.ts pins `report.batches === 0` for this shape.
    const events = seq([
      {
        type: "mutation-set-generated",
        siteCount: 0,
        deployedCount: 0,
        hangCapableCount: 0,
        totalFiles: 3,
        instrumentableFiles: 0,
        notInstrumentedFiles: [],
        declarativeSiteFiles: [],
        preprocExcludedFiles: [],
        excludedByOnly: 0,
        excludedByExclude: 0,
        excludedByOperator: 0,
      },
      { type: "session-finished", elapsedMs: 10 },
    ]);
    const folded = foldEvents(STATICS, events);
    expect(folded.batches).toBe(0);
    expect(folded.baselineGreen).toBe(true);
  });

  test("accepts a batch that never published (every deploy failed) without baseline-batch-finished", () => {
    // An environmental deploy failure (or a bisection that keeps reproducing): the batch is
    // recorded `error` and aborted via `continue` before baseline ever gets a chance to run.
    const events = seq([
      {
        type: "mutation-set-generated",
        siteCount: 4,
        deployedCount: 4,
        hangCapableCount: 0,
        totalFiles: 1,
        instrumentableFiles: 1,
        notInstrumentedFiles: [],
        declarativeSiteFiles: [],
        preprocExcludedFiles: [],
        excludedByOnly: 0,
        excludedByExclude: 0,
        excludedByOperator: 0,
      },
      { type: "phase-entered", phase: "deploy" },
      {
        type: "mutant-scored",
        mutant: mutant("M0001"),
        verdict: "error",
        batchIndex: 0,
        durationMs: 0,
        coveringTests: [],
        failureNote: "not attributable to any mutant: alc: internal compiler error",
      },
      { type: "session-finished", elapsedMs: 500 },
    ]);
    const folded = foldEvents(STATICS, events);
    expect(folded.batches).toBe(1);
    expect(folded.outcomes).toHaveLength(1);
  });

  test("an unknown event type is ignored, not fatal", () => {
    const events = seq([
      ...baseEvents(),
      { type: "future-event-from-a-newer-writer" } as never,
      { type: "session-finished", elapsedMs: 10 },
    ]);
    expect(() => foldEvents(STATICS, events)).not.toThrow();
  });
});

describe("foldEvents — R54, a carried verdict never reaches the mutant clock", () => {
  test("mutant-carried contributes NO durationMs; the display duration comes from priorDurationMs", () => {
    const events = seq([
      {
        type: "mutation-set-generated",
        siteCount: 2,
        deployedCount: 2,
        hangCapableCount: 0,
        totalFiles: 1,
        instrumentableFiles: 1,
        notInstrumentedFiles: [],
        declarativeSiteFiles: [],
        preprocExcludedFiles: [],
        excludedByOnly: 0,
        excludedByExclude: 0,
        excludedByOperator: 0,
      },
      { type: "baseline-batch-finished", batchIndex: 0, verdicts: [] },
      {
        type: "mutant-scored",
        mutant: mutant("M0001"),
        verdict: "killed",
        batchIndex: 0,
        durationMs: 1000,
        coveringTests: [],
        killingTest: "Sales Helper Tests.T1",
      },
      {
        type: "mutant-carried",
        mutant: mutant("M0002"),
        verdict: "survived",
        fromRunId: 1,
        batchIndex: 0,
        priorDurationMs: 9999,
        coveringTests: [],
      },
      { type: "session-finished", elapsedMs: 5000 },
    ]);
    const folded = foldEvents(STATICS, events);
    const carried = folded.outcomes.find((o) => o.mutant.mutantId === "M0002");
    expect(carried?.carried).toBe(true);
    expect(carried?.durationMs).toBeUndefined();
    expect(carried?.priorDurationMs).toBe(9999);
    // The mutant clock only ever sums `durationMs` — carried has none, so the sum is exactly the
    // scored mutant's cost, with no filter required to get there.
    const total = folded.outcomes.reduce((n, o) => n + (o.durationMs ?? 0), 0);
    expect(total).toBe(1000);
  });
});

/**
 * R86: `buildReport` reads THIS fold, not `orchestrator.ts`'s `outcomes[]`. A `killingTestFailure`
 * that rides the event but is dropped here reaches nothing a reader ever sees, on either the scored
 * or the carried path — machinery that runs and measures nothing.
 *
 * Both verdicts below are kills with DIFFERENT text, so the assertion cannot be satisfied by a fold
 * that copies one outcome's field onto the other, and neither can be satisfied by an absent field.
 */
/**
 * R106. `untargetedTriggerCount` is summed from `coverage-split` events and was trusted
 * unconditionally, so a stream where none arrived produced a plausible ZERO rather than an error —
 * the "absent tally read as a measured zero" shape the fold's other mandatory-event checks exist to
 * close, left open for this one field.
 *
 * The second test is the one that matters most. The row proposing this fix assumed the condition
 * was "a batch published", and that is WRONG in a way that would throw on real sessions:
 * `runSession` emits `coverage-split` at step 5, after the step-4 early `continue` that fires when a
 * batch has no green baseline test. An all-red baseline is a legitimate completed run — it records
 * every mutant "no green baseline tests" — and owes no split.
 */
describe("foldEvents — R106, an absent coverage-split is not a measured zero", () => {
  const generated = {
    type: "mutation-set-generated" as const,
    siteCount: 1,
    deployedCount: 1,
    hangCapableCount: 0,
    totalFiles: 1,
    instrumentableFiles: 1,
    notInstrumentedFiles: [],
    declarativeSiteFiles: [],
    preprocExcludedFiles: [],
    excludedByOnly: 0,
    excludedByExclude: 0,
    excludedByOperator: 0,
  };

  test("THROWS when a green baseline batch produced no coverage-split", () => {
    const events = seq([
      generated,
      {
        type: "baseline-batch-finished",
        batchIndex: 0,
        verdicts: [{ name: "T.T1", outcome: "pass", classification: [] }],
      },
      { type: "session-finished", elapsedMs: 1 },
    ]);
    expect(() => foldEvents(STATICS, events)).toThrow(/no coverage-split event arrived/);
    // Names the consequence, not just the absence — the point is the zero, not the event.
    expect(() => foldEvents(STATICS, events)).toThrow(/measured 0/);
  });

  // R955: a budget stop in a batch's baseline exempts THAT batch from owing a split, and no other.
  const stopped = {
    type: "time-budget-reached" as const,
    budgetSeconds: 2,
    unscheduledCount: 3,
    batchesNotStarted: 0,
    baselineStopped: { testsRun: 1, testsTotal: 4 },
  };
  const greenBatch = (batchIndex: number) => ({
    type: "baseline-batch-finished" as const,
    batchIndex,
    verdicts: [{ name: "T.T1", outcome: "pass" as const, classification: [] }],
  });
  test("R955: the batch whose baseline the budget stopped owes no coverage-split", () => {
    const events = seq([
      generated,
      greenBatch(0),
      stopped,
      { type: "session-finished", elapsedMs: 1 },
    ]);
    expect(() => foldEvents(STATICS, events)).not.toThrow();
  });
  test("R955: an EARLIER green batch that lost its split is still flagged", () => {
    const events = seq([
      generated,
      greenBatch(0),
      greenBatch(1),
      stopped,
      { type: "session-finished", elapsedMs: 1 },
    ]);
    expect(() => foldEvents(STATICS, events)).toThrow(/no coverage-split event arrived/);
  });

  test("does NOT throw when the batch's baseline was entirely RED — it owes no split", () => {
    // The false positive that would have broken real sessions. A batch with no green test never
    // reaches the coverage filter, so demanding a split from it is demanding something the
    // orchestrator structurally cannot emit.
    const events = seq([
      generated,
      {
        type: "baseline-batch-finished",
        batchIndex: 0,
        verdicts: [{ name: "T.T1", outcome: "fail", classification: [] }],
      },
      { type: "session-finished", elapsedMs: 1 },
    ]);
    expect(() => foldEvents(STATICS, events)).not.toThrow();
  });

  test("does NOT throw under coverage mode `none` — that branch never filters", () => {
    const events = seq([
      generated,
      {
        type: "baseline-batch-finished",
        batchIndex: 0,
        verdicts: [{ name: "T.T1", outcome: "pass", classification: [] }],
      },
      { type: "session-finished", elapsedMs: 1 },
    ]);
    const noCoverage = {
      ...STATICS,
      caps: { ...STATICS.caps, coverage: "none" as const },
    };
    expect(() => foldEvents(noCoverage, events)).not.toThrow();
  });
});

describe("foldEvents — R86, a kill's own account of why it died", () => {
  test("carries killingTestFailure on both the scored and the carried path", () => {
    const SCORED_TEXT =
      "The length of the string is 18, but it must be less than or equal to 10 characters";
    const CARRIED_TEXT = "Assert.AreEqual failed. Expected: <3>. Actual: <4>";
    const events = seq([
      {
        type: "mutation-set-generated",
        siteCount: 2,
        deployedCount: 2,
        hangCapableCount: 0,
        totalFiles: 1,
        instrumentableFiles: 1,
        notInstrumentedFiles: [],
        declarativeSiteFiles: [],
        preprocExcludedFiles: [],
        excludedByOnly: 0,
        excludedByExclude: 0,
        excludedByOperator: 0,
      },
      { type: "baseline-batch-finished", batchIndex: 0, verdicts: [] },
      {
        type: "mutant-scored",
        mutant: mutant("M0001"),
        verdict: "killed",
        batchIndex: 0,
        durationMs: 1000,
        coveringTests: [],
        killingTest: "Sales Helper Tests.T1",
        killingTestFailure: SCORED_TEXT,
      },
      {
        type: "mutant-carried",
        mutant: mutant("M0002"),
        verdict: "killed",
        fromRunId: 1,
        batchIndex: 0,
        priorDurationMs: 500,
        coveringTests: [],
        killingTest: "Sales Helper Tests.T2",
        killingTestFailure: CARRIED_TEXT,
      },
      { type: "session-finished", elapsedMs: 5000 },
    ]);
    const folded = foldEvents(STATICS, events);
    expect(folded.outcomes.find((o) => o.mutant.mutantId === "M0001")?.killingTestFailure).toBe(
      SCORED_TEXT,
    );
    expect(folded.outcomes.find((o) => o.mutant.mutantId === "M0002")?.killingTestFailure).toBe(
      CARRIED_TEXT,
    );
  });
});

describe("foldEvents — batch-invalidated rewrites history", () => {
  test("rewrites the named batch's verdicts to error, with the reason in failureNote", () => {
    const events = seq([
      {
        type: "mutation-set-generated",
        siteCount: 1,
        deployedCount: 1,
        hangCapableCount: 0,
        totalFiles: 1,
        instrumentableFiles: 1,
        notInstrumentedFiles: [],
        declarativeSiteFiles: [],
        preprocExcludedFiles: [],
        excludedByOnly: 0,
        excludedByExclude: 0,
        excludedByOperator: 0,
      },
      { type: "baseline-batch-finished", batchIndex: 0, verdicts: [] },
      {
        type: "mutant-scored",
        mutant: mutant("M0001"),
        verdict: "survived",
        batchIndex: 2,
        durationMs: 5,
        coveringTests: [],
      },
      { type: "batch-invalidated", batchIndex: 2, reason: "lease lost" },
      { type: "session-finished", elapsedMs: 10 },
    ]);
    const folded = foldEvents(STATICS, events);
    const o = folded.outcomes.find((x) => x.mutant.mutantId === "M0001");
    expect(o?.verdict).toBe("error");
    expect(o?.failureNote).toMatch(/lease lost/);
  });

  // The only remaining coverage of "an EARLIER batch's verdicts stand" — the pure
  // `invalidateBatchVerdicts` helper this used to be unit-tested against directly (orchestrator.ts)
  // is deleted (Fix round 1, Important 5): `buildReport` no longer reads the array it corrected, so
  // it had become a second, unread implementation of this SAME rule.
  test("leaves an earlier batch's verdicts untouched — only the named batch is rewritten", () => {
    const events = seq([
      {
        type: "mutation-set-generated",
        siteCount: 3,
        deployedCount: 3,
        hangCapableCount: 0,
        totalFiles: 1,
        instrumentableFiles: 1,
        notInstrumentedFiles: [],
        declarativeSiteFiles: [],
        preprocExcludedFiles: [],
        excludedByOnly: 0,
        excludedByExclude: 0,
        excludedByOperator: 0,
      },
      { type: "baseline-batch-finished", batchIndex: 0, verdicts: [] },
      {
        type: "mutant-scored",
        mutant: mutant("M0001"),
        verdict: "survived",
        batchIndex: 0,
        durationMs: 5,
        coveringTests: [],
      },
      {
        type: "mutant-scored",
        mutant: mutant("M0002"),
        verdict: "killed",
        batchIndex: 0,
        durationMs: 5,
        coveringTests: [],
      },
      {
        type: "mutant-scored",
        mutant: mutant("M0003"),
        verdict: "survived",
        batchIndex: 1,
        durationMs: 5,
        coveringTests: [],
      },
      { type: "batch-invalidated", batchIndex: 1, reason: "lease-lost" },
      { type: "session-finished", elapsedMs: 10 },
    ]);
    const folded = foldEvents(STATICS, events);
    const m1 = folded.outcomes.find((x) => x.mutant.mutantId === "M0001");
    const m2 = folded.outcomes.find((x) => x.mutant.mutantId === "M0002");
    const m3 = folded.outcomes.find((x) => x.mutant.mutantId === "M0003");
    expect(m1?.verdict).toBe("survived"); // earlier batch was individually fence-validated
    expect(m2?.verdict).toBe("killed");
    expect(m3?.verdict).toBe("error");
  });

  test("leaves an already-classified error (a `cause`) untouched", () => {
    const events = seq([
      {
        type: "mutation-set-generated",
        siteCount: 1,
        deployedCount: 1,
        hangCapableCount: 0,
        totalFiles: 1,
        instrumentableFiles: 1,
        notInstrumentedFiles: [],
        declarativeSiteFiles: [],
        preprocExcludedFiles: [],
        excludedByOnly: 0,
        excludedByExclude: 0,
        excludedByOperator: 0,
      },
      { type: "baseline-batch-finished", batchIndex: 0, verdicts: [] },
      {
        type: "mutant-scored",
        mutant: mutant("M0001"),
        verdict: "error",
        batchIndex: 0,
        durationMs: 0,
        coveringTests: [],
        cause: "deadline-exceeded",
        failureNote: "deadline exceeded confirming T1",
      },
      { type: "batch-invalidated", batchIndex: 0, reason: "lease lost" },
      { type: "session-finished", elapsedMs: 10 },
    ]);
    const folded = foldEvents(STATICS, events);
    const o = folded.outcomes.find((x) => x.mutant.mutantId === "M0001");
    expect(o?.cause).toBe("deadline-exceeded");
    expect(o?.failureNote).toBe("deadline exceeded confirming T1");
  });

  test("leaves a known-survivor untouched — it was never re-tested against this batch's binary", () => {
    const events = seq([
      {
        type: "mutation-set-generated",
        siteCount: 1,
        deployedCount: 1,
        hangCapableCount: 0,
        totalFiles: 1,
        instrumentableFiles: 1,
        notInstrumentedFiles: [],
        declarativeSiteFiles: [],
        preprocExcludedFiles: [],
        excludedByOnly: 0,
        excludedByExclude: 0,
        excludedByOperator: 0,
      },
      { type: "baseline-batch-finished", batchIndex: 0, verdicts: [] },
      {
        type: "mutant-scored",
        mutant: mutant("M0001"),
        verdict: "known-survivor",
        batchIndex: 0,
        durationMs: 0,
        coveringTests: [],
      },
      { type: "batch-invalidated", batchIndex: 0, reason: "lease lost" },
      { type: "session-finished", elapsedMs: 10 },
    ]);
    const folded = foldEvents(STATICS, events);
    const o = folded.outcomes.find((x) => x.mutant.mutantId === "M0001");
    expect(o?.verdict).toBe("known-survivor");
  });
});

describe("foldEvents — the R35 kill-confirmation path (not just baseline classification)", () => {
  test("mutant-scored.permissionRefusedTest feeds permissionsRefusedTests independently of baseline", () => {
    const events = seq([
      {
        type: "mutation-set-generated",
        siteCount: 1,
        deployedCount: 1,
        hangCapableCount: 0,
        totalFiles: 1,
        instrumentableFiles: 1,
        notInstrumentedFiles: [],
        declarativeSiteFiles: [],
        preprocExcludedFiles: [],
        excludedByOnly: 0,
        excludedByExclude: 0,
        excludedByOperator: 0,
      },
      { type: "baseline-batch-finished", batchIndex: 0, verdicts: [] },
      {
        type: "mutant-scored",
        mutant: mutant("M0001"),
        verdict: "error",
        batchIndex: 0,
        durationMs: 0,
        coveringTests: [],
        cause: "unstable",
        failureNote: "unstable test T1: fails at baseline confirmation — permission refusal",
        permissionRefusedTest: "Sales Permission Tests.WritesToAppTable",
      },
      { type: "session-finished", elapsedMs: 10 },
    ]);
    const folded = foldEvents(STATICS, events);
    expect(folded.permissionsRefusedTests).toEqual(["Sales Permission Tests.WritesToAppTable"]);
  });
});

describe("foldEvents — statics reunited with learned facts", () => {
  test("only.patterns (static) + excludedByOnly (learned) combine into one field", () => {
    const statics: FoldStatics = { ...STATICS, only: { patterns: ["Al/Codeunit/**"] } };
    const events = seq([
      {
        type: "mutation-set-generated",
        siteCount: 1,
        deployedCount: 1,
        hangCapableCount: 0,
        totalFiles: 5,
        instrumentableFiles: 1,
        notInstrumentedFiles: [],
        declarativeSiteFiles: [],
        preprocExcludedFiles: [],
        excludedByOnly: 4,
        excludedByExclude: 0,
        excludedByOperator: 0,
      },
      { type: "baseline-batch-finished", batchIndex: 0, verdicts: [] },
      { type: "session-finished", elapsedMs: 10 },
    ]);
    const folded = foldEvents(statics, events);
    expect(folded.only).toEqual({ patterns: ["Al/Codeunit/**"], excludedFileCount: 4 });
  });

  test("R127: operators.names (static) + excludedByOperator (learned) combine into one field", () => {
    const statics: FoldStatics = {
      ...STATICS,
      operators: { names: ["lethal.swap-call-arguments"] },
    };
    const events = seq([
      {
        type: "mutation-set-generated",
        siteCount: 3,
        deployedCount: 3,
        hangCapableCount: 0,
        totalFiles: 5,
        instrumentableFiles: 5,
        notInstrumentedFiles: [],
        declarativeSiteFiles: [],
        preprocExcludedFiles: [],
        excludedByOnly: 0,
        excludedByExclude: 0,
        excludedByOperator: 891,
      },
      { type: "baseline-batch-finished", batchIndex: 0, verdicts: [] },
      { type: "session-finished", elapsedMs: 10 },
    ]);
    const folded = foldEvents(statics, events);
    expect(folded.operators).toEqual({
      names: ["lethal.swap-call-arguments"],
      excludedSiteCount: 891,
    });
  });

  test("R127: no operator static means the field is ABSENT even when the count rode the event", () => {
    // Guards the reunion in the direction that matters: a learned count with no configured names
    // must not manufacture a narrowing block on a run that was never operator-scoped.
    const events = seq([
      {
        type: "mutation-set-generated",
        siteCount: 3,
        deployedCount: 3,
        hangCapableCount: 0,
        totalFiles: 5,
        instrumentableFiles: 5,
        notInstrumentedFiles: [],
        declarativeSiteFiles: [],
        preprocExcludedFiles: [],
        excludedByOnly: 0,
        excludedByExclude: 0,
        excludedByOperator: 891,
      },
      { type: "baseline-batch-finished", batchIndex: 0, verdicts: [] },
      { type: "session-finished", elapsedMs: 10 },
    ]);
    expect(foldEvents(STATICS, events).operators).toBeUndefined();
  });

  test("batches is the count of deploy phase entries, one per batch loop iteration", () => {
    const events = seq([
      {
        type: "mutation-set-generated",
        siteCount: 2,
        deployedCount: 2,
        hangCapableCount: 0,
        totalFiles: 2,
        instrumentableFiles: 2,
        notInstrumentedFiles: [],
        declarativeSiteFiles: [],
        preprocExcludedFiles: [],
        excludedByOnly: 0,
        excludedByExclude: 0,
        excludedByOperator: 0,
      },
      { type: "phase-entered", phase: "deploy" },
      { type: "phase-entered", phase: "deploy" },
      { type: "baseline-batch-finished", batchIndex: 0, verdicts: [] },
      { type: "session-finished", elapsedMs: 10 },
    ]);
    expect(foldEvents(STATICS, events).batches).toBe(2);
  });
});

describe("foldEvents: C02-02, artifacts[] names every published batch's identity", () => {
  const ID0 = "0123456789abcdef0123456789abcdef";
  const ID1 = "fedcba9876543210fedcba9876543210";

  // Same shape as "accepts the quarantined path instead of baseline-batch-finished" above, so
  // every mandatory event is present without dragging in coverage-split's own bookkeeping.
  function mutationSetGenerated(): RunEventInput {
    return {
      type: "mutation-set-generated",
      siteCount: 9,
      deployedCount: 8,
      hangCapableCount: 0,
      totalFiles: 3,
      instrumentableFiles: 2,
      notInstrumentedFiles: [],
      declarativeSiteFiles: [],
      preprocExcludedFiles: [],
      excludedByOnly: 0,
      excludedByExclude: 0,
      excludedByOperator: 0,
    };
  }

  test("artifacts[] lists each published batch's identity, sorted by batchIndex", () => {
    const events = seq([
      mutationSetGenerated(),
      {
        type: "batch-published",
        batchIndex: 1,
        guardCount: 8,
        elapsedMs: 100,
        artifactId: ID1,
        sha256: "b".repeat(64),
        appVersion: "1.0.1.2",
      },
      {
        type: "batch-published",
        batchIndex: 0,
        guardCount: 8,
        elapsedMs: 100,
        artifactId: ID0,
        sha256: "a".repeat(64),
        appVersion: "1.0.1.1",
      },
      { type: "quarantined", reason: "test in-flight-unknown" },
      { type: "session-finished", elapsedMs: 10 },
    ]);
    expect(foldEvents(STATICS, events).artifacts).toEqual([
      { batchIndex: 0, artifactId: ID0, sha256: "a".repeat(64), appVersion: "1.0.1.1" },
      { batchIndex: 1, artifactId: ID1, sha256: "b".repeat(64), appVersion: "1.0.1.2" },
    ]);
  });

  test("artifacts[] is [] when batch-published carries no identity (deploy: none)", () => {
    const events = seq([
      mutationSetGenerated(),
      { type: "batch-published", batchIndex: 0, guardCount: 8, elapsedMs: 100 },
      { type: "quarantined", reason: "test in-flight-unknown" },
      { type: "session-finished", elapsedMs: 10 },
    ]);
    expect(foldEvents(STATICS, events).artifacts).toEqual([]);
  });

  test("THROWS on half an identity", () => {
    const artifactIdOnly = seq([
      mutationSetGenerated(),
      { type: "batch-published", batchIndex: 0, guardCount: 8, elapsedMs: 100, artifactId: ID0 },
      { type: "quarantined", reason: "test in-flight-unknown" },
      { type: "session-finished", elapsedMs: 10 },
    ]);
    expect(() => foldEvents(STATICS, artifactIdOnly)).toThrow(
      /artifactId.*sha256|sha256.*artifactId/s,
    );

    const sha256Only = seq([
      mutationSetGenerated(),
      {
        type: "batch-published",
        batchIndex: 0,
        guardCount: 8,
        elapsedMs: 100,
        sha256: "a".repeat(64),
      },
      { type: "quarantined", reason: "test in-flight-unknown" },
      { type: "session-finished", elapsedMs: 10 },
    ]);
    expect(() => foldEvents(STATICS, sha256Only)).toThrow(/artifactId.*sha256|sha256.*artifactId/s);
  });

  test("THROWS when one batchIndex is published twice", () => {
    const bothWithIdentity = seq([
      mutationSetGenerated(),
      {
        type: "batch-published",
        batchIndex: 0,
        guardCount: 8,
        elapsedMs: 100,
        artifactId: ID0,
        sha256: "a".repeat(64),
        appVersion: "1.0.1.1",
      },
      {
        type: "batch-published",
        batchIndex: 0,
        guardCount: 8,
        elapsedMs: 100,
        artifactId: ID1,
        sha256: "b".repeat(64),
        appVersion: "1.0.1.2",
      },
      { type: "quarantined", reason: "test in-flight-unknown" },
      { type: "session-finished", elapsedMs: 10 },
    ]);
    expect(() => foldEvents(STATICS, bothWithIdentity)).toThrow(/batch 0.*published twice/);

    const neitherWithIdentity = seq([
      mutationSetGenerated(),
      { type: "batch-published", batchIndex: 0, guardCount: 8, elapsedMs: 100 },
      { type: "batch-published", batchIndex: 0, guardCount: 8, elapsedMs: 100 },
      { type: "quarantined", reason: "test in-flight-unknown" },
      { type: "session-finished", elapsedMs: 10 },
    ]);
    expect(() => foldEvents(STATICS, neitherWithIdentity)).toThrow(/batch 0.*published twice/);

    const oneThenTheOther = seq([
      mutationSetGenerated(),
      { type: "batch-published", batchIndex: 0, guardCount: 8, elapsedMs: 100 },
      {
        type: "batch-published",
        batchIndex: 0,
        guardCount: 8,
        elapsedMs: 100,
        artifactId: ID0,
        sha256: "a".repeat(64),
        appVersion: "1.0.1.1",
      },
      { type: "quarantined", reason: "test in-flight-unknown" },
      { type: "session-finished", elapsedMs: 10 },
    ]);
    expect(() => foldEvents(STATICS, oneThenTheOther)).toThrow(/batch 0.*published twice/);
  });

  test("THROWS when an identity event has no appVersion", () => {
    const events = seq([
      mutationSetGenerated(),
      {
        type: "batch-published",
        batchIndex: 0,
        guardCount: 8,
        elapsedMs: 100,
        artifactId: ID0,
        sha256: "a".repeat(64),
      },
      { type: "quarantined", reason: "test in-flight-unknown" },
      { type: "session-finished", elapsedMs: 10 },
    ]);
    expect(() => foldEvents(STATICS, events)).toThrow(/no appVersion/);
  });
});

describe("foldEvents: GH-24, per-mutant reach round-trips", () => {
  function scored(over: Partial<Extract<RunEventInput, { type: "mutant-scored" }>>) {
    return seq([
      ...baseEvents(),
      {
        type: "mutant-scored",
        mutant: mutant("M0001"),
        verdict: "survived",
        batchIndex: 0,
        durationMs: 10,
        coveringTests: ["Sales Helper Tests.T1"],
        ...over,
      },
      { type: "session-finished", elapsedMs: 100 },
    ]);
  }

  test("a decided mutant keeps all three keys, false and empty included", () => {
    const events = scored({
      mutant: mutant("M0001", { reachGrain: "statement" }),
      guardReached: false,
      reachedBy: [],
    });
    const [o] = foldEvents(STATICS, events).outcomes;
    expect(o?.mutant.reachGrain).toBe("statement");
    expect(o?.guardReached).toBe(false);
    expect(o?.reachedBy).toEqual([]);
    const [row] = buildReport(STATICS, events).mutants;
    expect(row?.reachGrain).toBe("statement");
    expect(row?.guardReached).toBe(false);
    expect(row?.reachedBy).toEqual([]);
  });

  test("an enclosing-grain mutant round-trips with its grain alone", () => {
    const events = scored({ mutant: mutant("M0001", { reachGrain: "enclosing" }) });
    const [o] = foldEvents(STATICS, events).outcomes;
    expect(o !== undefined && "guardReached" in o).toBe(false);
    expect(o !== undefined && "reachedBy" in o).toBe(false);
    const [row] = buildReport(STATICS, events).mutants;
    expect(row?.reachGrain).toBe("enclosing");
    expect(row !== undefined && "guardReached" in row).toBe(false);
    expect(row !== undefined && "reachedBy" in row).toBe(false);
  });
});

describe("R-236c: tests refused before sending, as their own category", () => {
  test("a test refused before sending is named on its own list, never as a failure", () => {
    const report = buildWithBaseline([
      { name: "Data Tests.Green", outcome: "pass", classification: [] },
      {
        name: "Data Tests.OpensPage",
        outcome: "skip",
        classification: ["tests-testpage-refused"],
        failureMessage: testPageNotRunMessage(
          'Data Tests.OpensPage calls Card.OpenView on TestPage "X"',
        ),
      },
    ]);
    expect(report.testPageRefused?.tests).toEqual(["Data Tests.OpensPage"]);
    expect(report.testPageRefused?.diagnosis).toBe(TESTPAGE_REFUSED_DIAGNOSIS);
    expect(report.validity.caveats).toContain("tests-testpage-refused");
    expect(report.validity.caveats).not.toContain("tests-testpage-unsupported");
    expect(report.unsupportedTests).toEqual([]);
    expect(report.validity.baselineTests).toEqual({ total: 2, failing: 0 });
    expect(report.baselineGreen).toBe(false);
    expect(report.validity.scoreDescribes).toContain("0 of 2 baseline tests failing");
    expect(report.validity.scoreDescribes).toContain(
      "1 refused before sending (TestPage), not run",
    );
  });

  test("nothing refused leaves the score sentence exactly as before", () => {
    const report = buildWithBaseline([
      { name: "Data Tests.Green", outcome: "pass", classification: [] },
      { name: "Data Tests.Red", outcome: "fail", classification: [] },
    ]);
    expect(report.validity.scoreDescribes).toBe(
      "0 scored mutant(s) in 1 .al file(s), with 1 of 2 baseline tests failing",
    );
  });

  test("BC's own TestPage refusal stays BC's, never relabelled 'not run' (resume)", () => {
    const report = buildWithBaseline([
      {
        name: "Data Tests.OpensPage",
        outcome: "error",
        classification: ["tests-testpage-unsupported"],
        failureMessage:
          "System.NotSupportedException: Specified method is not supported. at " +
          "Microsoft.Dynamics.Nav.Runtime.NavSession.CreateNavTestService()",
      },
    ]);
    expect(report.testPageRefused).toBeUndefined();
    expect(report.testPageUnsupported?.tests).toEqual(["Data Tests.OpensPage"]);
  });
});

/**
 * R231. Mutant ids restart at M0001 in every batch, so two batches' coverage-split events can both
 * name an `M0001`. The fold used to add bare codes to a Set, which collapsed them into ONE entry
 * while `unplaceableCount` still counted two. Each entry is now `<batchIndex>/<mutantCode>`.
 */
describe("foldEvents, R231: unplaceable mutants are qualified by batch", () => {
  test("two batches that both name M0001 give two entries, matching the count", () => {
    const pass = [{ name: "T.T1", outcome: "pass" as const, classification: [] }];
    const split = (batchIndex: number): RunEventInput => ({
      type: "coverage-split",
      batchIndex,
      untargetedTriggerCount: 0,
      coveredCount: 0,
      noCoverageCount: 1,
      unplaceableCount: 1,
      unplaceableMutants: ["M0001"],
    });
    // R1617: only a row that reads no-coverage at the end is in the list.
    const row = (batchIndex: number): RunEventInput => ({
      type: "mutant-scored",
      mutant: mutant("M0001"),
      verdict: "no-coverage",
      batchIndex,
      durationMs: 0,
      coveringTests: [],
    });
    const [generated] = baseEvents();
    if (generated === undefined) throw new Error("baseEvents is empty");
    const folded = foldEvents(
      STATICS,
      seq([
        generated,
        { type: "baseline-batch-finished", batchIndex: 0, verdicts: pass },
        split(0),
        row(0),
        { type: "baseline-batch-finished", batchIndex: 1, verdicts: pass },
        split(1),
        row(1),
        { type: "session-finished", elapsedMs: 1 },
      ]),
    );
    expect(folded.unplaceableMutants).toEqual(["0/M0001", "1/M0001"]);
    expect(folded.unplaceableMutants.length).toBe(folded.unplaceableCount);
    expect(folded.unplaceableCount).toBe(2);
  });
});

describe("foldEvents — a stream written before R214", () => {
  test("a mutation-set-generated line WITHOUT preprocExcludedFiles folds to no preproc rows and no caveat", () => {
    const events = seq([
      {
        type: "mutation-set-generated",
        siteCount: 0,
        deployedCount: 0,
        hangCapableCount: 0,
        totalFiles: 1,
        instrumentableFiles: 1,
        notInstrumentedFiles: [],
        declarativeSiteFiles: [],
        excludedByOnly: 0,
        excludedByExclude: 0,
        excludedByOperator: 0,
      },
      { type: "baseline-batch-finished", batchIndex: 0, verdicts: [] },
      { type: "session-finished", elapsedMs: 10 },
    ]);
    const report = buildReport(STATICS, events);
    expect(report.excludedSites?.files ?? []).toEqual([]);
    expect(report.validity.caveats).not.toContain("preproc-files-refused");
  });
});

describe("foldEvents — a stream written before R307", () => {
  const generated = (extra: Partial<Extract<RunEventInput, { type: "mutation-set-generated" }>>) =>
    seq([
      {
        type: "mutation-set-generated",
        siteCount: 0,
        deployedCount: 0,
        hangCapableCount: 0,
        totalFiles: 2,
        instrumentableFiles: 1,
        notInstrumentedFiles: [],
        declarativeSiteFiles: [],
        excludedByOnly: 0,
        excludedByExclude: 0,
        excludedByOperator: 0,
        ...extra,
      },
      { type: "baseline-batch-finished", batchIndex: 0, verdicts: [] },
      { type: "session-finished", elapsedMs: 10 },
    ]);

  test("a mutation-set-generated line WITHOUT refusedFiles folds to the same bytes as an empty list", () => {
    const before = buildReport(STATICS, generated({}));
    expect(JSON.stringify(before)).toBe(
      JSON.stringify(buildReport(STATICS, generated({ refusedFiles: [] }))),
    );
    expect(before.excludedSites?.files ?? []).toEqual([]);
    expect(before.validity.caveats).not.toContain("files-refused");
    expect(before.validity.scoreDescribes).not.toContain("refused");
  });

  test("a refusedFiles entry folds to the row, the caveat and the narrowed scope", () => {
    const report = buildReport(
      STATICS,
      generated({
        refusedFiles: [
          { file: "src/Mixed.al", shape: "object-mix", kinds: "codeunit_declaration", sites: 3 },
        ],
      }),
    );
    expect(report.excludedSites?.files.map((f) => [f.file, f.reason, f.sites])).toEqual([
      ["src/Mixed.al", "instrumentation-refused", 3],
    ]);
    expect(report.validity.caveats).toContain("files-refused");
    expect(report.validity.reliability).toMatch(/^narrowed/);
    expect(report.validity.scoreDescribes).toContain("; 1 file(s) refused, 3 site(s) not mutated");
  });

  test("R447: a hangRefusedFiles entry folds to its row; an absent list folds like an empty one", () => {
    expect(JSON.stringify(buildReport(STATICS, generated({})))).toBe(
      JSON.stringify(buildReport(STATICS, generated({ hangRefusedFiles: [] }))),
    );
    const report = buildReport(
      STATICS,
      generated({
        hangRefusedFiles: [{ file: "src/Hang.al", kinds: "codeunit_declaration", sites: 2 }],
      }),
    );
    expect(report.excludedSites?.files).toEqual([
      { file: "src/Hang.al", kinds: "codeunit_declaration", sites: 2, reason: "hang-refused" },
    ]);
  });
});

describe("R658: a baseline test LethAL stopped", () => {
  const STOPPED = {
    name: "Hang Tests.Sleeps",
    outcome: "timeout" as const,
    classification: ["baseline-test-stopped" as const],
    failureMessage: "RunMutant exceeded its 10000 ms budget and was stopped server-side",
  };

  test("R1. folds to baselineStopped, the caveat, and the banner; it is not unsupported", () => {
    const report = buildWithBaseline(
      [STOPPED, { name: "Hang Tests.Passes", outcome: "pass", classification: [] }],
      10000,
    );
    expect(report.baselineStopped).toEqual({ tests: ["Hang Tests.Sleeps"], budgetMs: 10000 });
    expect(report.validity.caveats).toContain("baseline-test-stopped");
    expect(report.validity.caveats).toContain("baseline-red");
    expect(report.validity.baselineTests.failing).toBe(0);
    const text = renderConsole(report);
    expect(text).toContain(
      "BASELINE TEST STOPPED: 1 baseline test(s) ran past --baseline-timeout-ms (10000 ms)",
    );
    expect(text).toContain("  Hang Tests.Sleeps");
    // True on both servers: the 408 on BC 28, the exact 400 on BC 29.
    expect(text).not.toContain("BC confirmed with its 408");
    expect(text).toContain("exact 400");
  });

  test("R2. baseline-red with no stopped test: no field, no caveat, no banner", () => {
    const report = buildWithBaseline([
      { name: "Hang Tests.Fails", outcome: "fail", classification: [] },
      { name: "Hang Tests.Slow", outcome: "timeout", classification: [] },
    ]);
    expect(report.validity.caveats).toContain("baseline-red");
    expect(report.baselineStopped).toBeUndefined();
    expect(report.validity.caveats).not.toContain("baseline-test-stopped");
    expect(renderConsole(report)).not.toContain("BASELINE TEST STOPPED");
  });

  test("a stopped test with no stoppedBudgetMs on its event is a corrupt stream, refused", () => {
    expect(() => buildWithBaseline([STOPPED])).toThrow(/stoppedBudgetMs \(R658\)/);
  });
});

describe("foldEvents: R766 (b), the mutant code is the last tie-break of the report order", () => {
  const scored = (id: string): RunEventInput => ({
    type: "mutant-scored",
    mutant: mutant(id, { startIndex: 100 }),
    verdict: "survived",
    batchIndex: 0,
    durationMs: 1,
    coveringTests: [],
  });
  const order = (ids: string[]): string[] =>
    foldEvents(
      STATICS,
      seq([...baseEvents(), ...ids.map(scored), { type: "session-finished", elapsedMs: 1 }]),
    ).outcomes.map((o) => o.mutant.mutantId);

  test("same file and start offset: the order does not follow the arrival order, and is by code point", () => {
    // "Z" (0x5A) sorts before "a" (0x61) by code point; localeCompare would put "a" first.
    const want = ["M0001", "M0002", "Z0001", "a0001"];
    expect(order(["a0001", "M0002", "Z0001", "M0001"])).toEqual(want);
    expect(order(["M0001", "Z0001", "a0001", "M0002"])).toEqual(want);
  });
});

describe("PR-36 (R1048, #8160): the restrictive-default label, never a verdict change", () => {
  const scored = (
    id: string,
    verdict: "killed" | "survived",
    coveringTests: string[],
    killingTest?: string,
  ): RunEventInput => ({
    type: "mutant-scored",
    mutant: mutant(id, { startIndex: Number(id.slice(1)) }),
    verdict,
    batchIndex: 0,
    durationMs: 1,
    coveringTests,
    ...(killingTest !== undefined ? { killingTest } : {}),
  });
  const mutants: RunEventInput[] = [
    // killed by an at-risk test (bare method, as al-runner-v3 records it)
    scored("M0001", "killed", ["Risky Tests.T1", "Safe Tests.T2"], "T1"),
    // killed by a safe test
    scored("M0002", "killed", ["Risky Tests.T1", "Safe Tests.T2"], "T2"),
    // survived, covered by an at-risk test AND a safe one: it still survives on the safe one, so not labelled
    scored("M0003", "survived", ["Risky Tests.T1", "Safe Tests.T2"]),
    // survived, covered by at-risk tests only: on BC it would lose every covering test, so labelled
    scored("M0006", "survived", ["Risky Tests.T1"]),
    // survived, covered by safe tests only
    scored("M0004", "survived", ["Safe Tests.T2"]),
    // killed by "Same", a name both an at-risk and a safe covering test carry: ambiguous
    scored("M0005", "killed", ["Risky Tests.Same", "Safe Tests.Same"], "Same"),
  ];
  const atRisk: RunEventInput = {
    type: "tests-restrictive-default-at-risk",
    tests: [
      { test: "Risky Tests.T1", tier: "firm", firstAccess: "insert" },
      { test: "Risky Tests.Same", tier: "uncertain-read", firstAccess: "findfirst" },
    ],
  };
  const build = (withScan: boolean) =>
    buildReport(
      STATICS,
      seq([
        ...baseEvents(),
        ...(withScan ? [atRisk] : []),
        ...mutants,
        { type: "session-finished", elapsedMs: 1 },
      ]),
    );

  test("labels the kills and survivors resting on at-risk tests, and only those", () => {
    const r = build(true);
    expect(r.restrictiveDefault?.issue).toBe("#8160");
    expect(r.restrictiveDefault?.tests.map((t) => [t.test, t.tier])).toEqual([
      ["Risky Tests.Same", "uncertain-read"],
      ["Risky Tests.T1", "firm"],
    ]);
    expect(r.restrictiveDefault?.kills).toEqual(["0/M0001"]);
    expect(r.restrictiveDefault?.killsAmbiguous).toEqual(["0/M0005"]);
    expect(r.restrictiveDefault?.survivors).toEqual(["0/M0006"]);
    expect(r.restrictiveDefault?.diagnosis).toBe(RESTRICTIVE_DEFAULT_DIAGNOSIS);
    expect(r.validity.caveats).toContain("tests-restrictive-default-at-risk");
  });

  test("labels only: verdicts, counts and the score equal the same run without the scan", () => {
    const withScan = build(true);
    const without = build(false);
    expect(withScan.mutants.map((m) => [m.mutantCode, m.verdict])).toEqual(
      without.mutants.map((m) => [m.mutantCode, m.verdict]),
    );
    expect(withScan.counts).toEqual(without.counts);
    expect(withScan.mutationScore).toBe(without.mutationScore);
  });

  test("the other direction: no scan event, no field, no caveat, no banner line", () => {
    const r = build(false);
    expect(r.restrictiveDefault).toBeUndefined();
    expect(r.validity.caveats).not.toContain("tests-restrictive-default-at-risk");
    expect(renderConsole(r)).not.toContain("RESTRICTIVE DEFAULT");
  });

  test("one banner line, with the counts", () => {
    const lines = renderConsole(build(true))
      .split("\n")
      .filter((l) => l.includes("RESTRICTIVE DEFAULT"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain("2 test(s) pass here that BC would refuse (1 firm)");
    expect(lines[0]).toContain("1 kill(s) and 1 survivor(s) rest on them");
  });
});

describe("foldEvents — degraded-window (R1227)", () => {
  const scored = (id: string, verdict: "killed" | "survived") =>
    ({
      type: "mutant-scored",
      mutant: mutant(id),
      verdict,
      batchIndex: 0,
      durationMs: 5,
      coveringTests: [],
    }) as const;
  const head: RunEventInput[] = [
    {
      type: "mutation-set-generated",
      siteCount: 3,
      deployedCount: 3,
      hangCapableCount: 0,
      totalFiles: 1,
      instrumentableFiles: 1,
      notInstrumentedFiles: [],
      declarativeSiteFiles: [],
      preprocExcludedFiles: [],
      excludedByOnly: 0,
      excludedByExclude: 0,
      excludedByOperator: 0,
    },
    { type: "baseline-batch-finished", batchIndex: 0, verdicts: [] },
  ];

  test("turns every outcome scored after afterSeq into error and leaves a pre-window kill a kill", () => {
    // seq: 1 set, 2 baseline, 3 M1 (before the window), 4 M2, 5 M3, 6 the window event
    const events = seq([
      ...head,
      scored("M0001", "killed"),
      scored("M0002", "killed"),
      scored("M0003", "survived"),
      { type: "degraded-window", afterSeq: 3, reason: "lease-renew-unanswered: window note" },
      { type: "session-finished", elapsedMs: 10 },
    ]);
    const folded = foldEvents(STATICS, events);
    const by = (id: string) => folded.outcomes.find((o) => o.mutant.mutantId === id);
    expect(by("M0001")?.verdict).toBe("killed");
    for (const id of ["M0002", "M0003"]) {
      expect(by(id)?.verdict).toBe("error");
      expect(by(id)?.failureNote).toBe("lease-renew-unanswered: window note");
    }
  });

  test("R1358: a lost batch's note beats the window's, whichever event comes first; no verdict or score moves", () => {
    const inBatch = (id: string, verdict: "killed" | "survived", batchIndex: number) =>
      ({ ...scored(id, verdict), batchIndex }) as const;
    const window = {
      type: "degraded-window",
      afterSeq: 3,
      reason: "lease-renew-unanswered: w",
    } as const;
    const lost = { type: "batch-invalidated", batchIndex: 0, reason: "lease lost: b0" } as const;
    const run = (tail: readonly RunEventInput[]) =>
      foldEvents(
        STATICS,
        seq([
          ...head,
          inBatch("M0001", "killed", 0), // seq 3: before the window
          inBatch("M0002", "survived", 0), // in the window and in the lost batch
          inBatch("M0003", "killed", 1), // in the window only
          ...tail,
          { type: "session-finished", elapsedMs: 10 },
        ]),
      );
    const note = (f: ReturnType<typeof run>, id: string) =>
      f.outcomes.find((o) => o.mutant.mutantId === id)?.failureNote;
    const lostOnly = run([lost]);
    const [windowFirst, lostFirst] = [run([window, lost]), run([lost, window])];
    for (const f of [windowFirst, lostFirst]) {
      expect(note(f, "M0001")).toBe("lease lost: b0");
      expect(note(f, "M0002")).toBe("lease lost: b0");
      expect(note(f, "M0003")).toBe("lease-renew-unanswered: w");
      expect(f.outcomes.map((o) => o.verdict)).toEqual(["error", "error", "error"]);
    }
    // The score is built from these verdicts (report.ts): equal per mutant, so no score moves either.
    const verdicts = (f: ReturnType<typeof run>) =>
      f.outcomes.map((o) => [o.mutant.mutantId, o.verdict]);
    expect(verdicts(lostFirst)).toEqual(verdicts(windowFirst));
    // The window adds only its own rows: the lost batch reads as it does with no window at all.
    expect(note(lostOnly, "M0002")).toBe("lease lost: b0");
  });

  test("no window event: nothing is rewritten", () => {
    const events = seq([
      ...head,
      scored("M0001", "killed"),
      scored("M0002", "survived"),
      { type: "session-finished", elapsedMs: 10 },
    ]);
    const folded = foldEvents(STATICS, events);
    expect(folded.outcomes.map((o) => o.verdict).sort()).toEqual(["killed", "survived"]);
  });
});
