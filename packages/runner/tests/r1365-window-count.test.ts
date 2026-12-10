// R1365 (PR-733): the tier-slowdown banner's "N row(s) in the window" and its NOTHING SCORED line count the rows the
// window holds (the fold's `inDegradedWindow`, the rule `applyDegradedWindows` rewrites by), not the rows carrying the
// window's note: a row in a lost batch carries the lost note (R1358), and a cause-less error keeps its own (R1376).
// No verdict and no note moves: each row's verdict and note are pinned below.
import { describe, expect, test } from "bun:test";
import type { MutantManifestEntry } from "@lethal/schemata";
import type { RunEvent, RunEventInput } from "../src/events";
import { type SessionReport, buildReport, renderConsole } from "../src/report";
import type { FoldStatics } from "../src/report-fold";
import { TIER_SLOWDOWN_REASON_PREFIX } from "../src/tier-slowdown";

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
const TIER = `${TIER_SLOWDOWN_REASON_PREFIX} the tier slowed`;
const LOST = "lease lost: batch 2";
const BACKEND = "the backend said no"; // an error the walk recorded with no cause

const seq = (events: readonly RunEventInput[]): RunEvent[] =>
  events.map((e, i) => ({ ...e, seq: i + 1 }) as RunEvent);

function mutant(id: string): MutantManifestEntry {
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
    originalText: "X := 1;",
    mutatedText: "",
  };
}

/** Seqs 1..4: up to the mutant phase. */
const HEAD: RunEventInput[] = [
  {
    type: "mutation-set-generated",
    siteCount: 6,
    deployedCount: 6,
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
    tests: [{ codeunitId: 50200, codeunitName: "T", method: "A", line: 1 }],
  },
  {
    type: "baseline-batch-finished",
    batchIndex: 0,
    verdicts: [{ name: "T.A", outcome: "pass", classification: [], durationMs: 10 }],
  },
  {
    type: "coverage-split",
    batchIndex: 0,
    untargetedTriggerCount: 0,
    coveredCount: 6,
    noCoverageCount: 0,
    unplaceableCount: 0,
    unplaceableMutants: [],
  },
];

const scored = (
  id: string,
  verdict: "killed" | "survived" | "error",
  batchIndex: number,
  failureNote?: string,
): RunEventInput =>
  ({
    type: "mutant-scored",
    mutant: mutant(id),
    verdict,
    batchIndex,
    durationMs: 50,
    coveringTests: ["T.A"],
    ...(verdict === "killed" ? { killingTest: "A" } : {}),
    ...(failureNote !== undefined ? { failureNote } : {}),
  }) as RunEventInput;

/** The stop: the window starts after seq `afterSeq`; batch 2 lost its lease. */
const tail = (afterSeq: number): RunEventInput[] => [
  { type: "degraded-window", afterSeq, reason: TIER },
  { type: "batch-invalidated", batchIndex: 2, reason: LOST },
  {
    type: "time-budget-reached",
    budgetSeconds: 0,
    unscheduledCount: 0,
    batchesNotStarted: 0,
    stoppedByTierSlowdown: {
      median: 3,
      rows: 10,
      spanMs: 3_600_000,
      psi: 1,
      afterMutantId: 2,
      afterSeq,
    },
  },
  { type: "session-finished", elapsedMs: 100 },
];

/**
 * Seqs 5..10. The window starts after seq 6, so M0002 (seq 6, an error that already carries a tier note) is BEFORE
 * it; M0003..M0006 (seqs 7..10) are inside: M0004 in the lost batch, M0005 a cause-less error.
 */
const mixed = (): RunEvent[] =>
  seq([
    ...HEAD,
    scored("M0001", "killed", 0),
    scored("M0002", "error", 0, TIER),
    scored("M0003", "killed", 1),
    scored("M0004", "killed", 2),
    scored("M0005", "error", 1, BACKEND),
    scored("M0006", "survived", 1),
    ...tail(6),
  ]);

const rows = (r: SessionReport) =>
  r.mutants.map((m) => [m.mutantCode, m.verdict, m.failureNote ?? null]);

describe("R1365: the tier-slowdown window count, by the window", () => {
  // Red (count by note, as before): 3, missing M0004 and M0005. Red (count every error, or `seq >= afterSeq`): 5,
  // taking M0002 too.
  test("counts every row inside the window whatever its note, and no row before it", () => {
    const r = buildReport(STATICS, mixed());
    // No verdict or note moves: the fold's rewrites are as before R1365.
    expect(rows(r)).toEqual([
      ["M0001", "killed", null],
      ["M0002", "error", TIER],
      ["M0003", "error", TIER],
      ["M0004", "error", LOST],
      ["M0005", "error", BACKEND],
      ["M0006", "error", TIER],
    ]);
    expect(r.timeBudget?.stoppedByTierSlowdown?.rowsInWindow).toBe(4);
    const text = renderConsole(r);
    expect(text).toContain("are in this report as error: 4 row(s) in the window");
    expect(text).toContain("apart from those 4 row(s)");
    expect(text).not.toContain("NOTHING SCORED");
  });

  // Red (count by note): 2 of 4, so NOTHING SCORED is not printed though every row is in the window.
  test("every row in the window, two of them under other notes: NOTHING SCORED", () => {
    const r = buildReport(
      STATICS,
      seq([
        ...HEAD,
        scored("M0003", "killed", 1),
        scored("M0004", "killed", 2),
        scored("M0005", "error", 1, BACKEND),
        scored("M0006", "survived", 1),
        ...tail(4),
      ]),
    );
    expect(rows(r)).toEqual([
      ["M0003", "error", TIER],
      ["M0004", "error", LOST],
      ["M0005", "error", BACKEND],
      ["M0006", "error", TIER],
    ]);
    expect(r.timeBudget?.stoppedByTierSlowdown?.rowsInWindow).toBe(4);
    expect(renderConsole(r)).toContain("NOTHING SCORED");
  });

  // R1384 case 1. Red (window count === row count): 4 of 6, so no NOTHING SCORED though every row is an error (exit 4).
  test("R1384: an earlier window makes every row an error beyond the tier count: NOTHING SCORED", () => {
    const events = mixed();
    const renew: RunEvent = {
      type: "degraded-window",
      afterSeq: 4,
      reason: "lease renew failed",
      seq: events.length + 1,
    } as RunEvent;
    const r = buildReport(STATICS, [...events.slice(0, -1), renew, ...events.slice(-1)]);
    expect(r.mutants.every((m) => m.verdict === "error")).toBe(true);
    expect(r.validity.caveats).toContain("all-errors");
    expect(r.timeBudget?.stoppedByTierSlowdown?.rowsInWindow).toBe(4);
    expect(renderConsole(r)).toContain(
      "NOTHING SCORED: every mutant in this report is an error (4 in the slowdown window, the rest before it or carried",
    );
  });

  // R1384 case 2. Red (window count === row count): a carried error has no seq here, so 2 of 3.
  test("R1384: a carried error row is outside the window count: NOTHING SCORED", () => {
    const carried = {
      type: "mutant-carried",
      mutant: mutant("M0001"),
      verdict: "error",
      fromRunId: 1,
      batchIndex: 0,
      priorDurationMs: 50,
      coveringTests: ["T.A"],
      failureNote: BACKEND,
    } as RunEventInput;
    const r = buildReport(
      STATICS,
      seq([
        ...HEAD,
        carried,
        scored("M0003", "killed", 1),
        scored("M0006", "survived", 1),
        ...tail(5),
      ]),
    );
    expect(rows(r)).toEqual([
      ["M0001", "error", BACKEND],
      ["M0003", "error", TIER],
      ["M0006", "error", TIER],
    ]);
    expect(r.timeBudget?.stoppedByTierSlowdown?.rowsInWindow).toBe(2);
    expect(renderConsole(r)).toContain(
      "NOTHING SCORED: every mutant in this report is an error (2 in",
    );
  });

  // A row that scored keeps the line away whatever the window holds (the mixed run above, and this one).
  test("R1384: one killed row before the window: no NOTHING SCORED", () => {
    const r = buildReport(STATICS, mixed());
    expect(r.validity.caveats).not.toContain("all-errors");
    expect(renderConsole(r)).not.toContain("NOTHING SCORED");
  });

  // Red (read the field without a fallback): "undefined row(s)". A v3 report written before R1365 has no field.
  test("a report written before the field keeps the note count it was shown with", () => {
    const r = buildReport(STATICS, mixed());
    const slow = r.timeBudget?.stoppedByTierSlowdown;
    if (r.timeBudget === undefined || slow === undefined)
      throw new Error("no slowdown stop in the fixture");
    const { rowsInWindow: _new, ...older } = slow;
    const text = renderConsole({
      ...r,
      timeBudget: { ...r.timeBudget, stoppedByTierSlowdown: older },
    });
    expect(text).toContain("are in this report as error: 3 row(s) in the window");
  });
});
