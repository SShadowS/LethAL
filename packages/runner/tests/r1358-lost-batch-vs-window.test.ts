// R1358 (PR-705): a lost batch and a degraded window over the same row. The lost batch's note wins, in the store
// whichever update runs first, and in the report's passes, so the store's note equals the report's for every row.
// Both are `error`, so no verdict moves.
import { describe, expect, test } from "bun:test";
import { IDENTITY_SCHEME } from "@lethal/schemata";
import { PRUNE_UNCHECKED_NOTE_PREFIX } from "../src/bc-reach-prune";
import type { SessionOutcome } from "../src/report";
import { applyBatchInvalidations, applyDegradedWindows } from "../src/report-fold";
import { ResultsStore } from "../src/store";
import { TIER_SLOWDOWN_REASON_PREFIX } from "../src/tier-slowdown";

const LOST = "lease lost: batch";
const WINDOW = "lease-renew-unanswered: window";
const TIER = `${TIER_SLOWDOWN_REASON_PREFIX} the tier slowed`;
const UNCHECKED = `${PRUNE_UNCHECKED_NOTE_PREFIX} M0002`;

/** Row ids 1..5 in this order. The window(s) begin after a row id; a report outcome's seq is its row id. */
const ROWS = [
  { code: "M0001", batchIndex: 0, verdict: "survived" }, // before every window below
  { code: "M0002", batchIndex: 0, verdict: "survived" },
  { code: "M0003", batchIndex: 1, verdict: "killed" },
  { code: "M0004", batchIndex: 0, verdict: "error", note: "stranded", cause: "stranded" }, // a caused error
  { code: "M0005", batchIndex: 1, verdict: "known-survivor" },
] as const;

interface Case {
  /** Each window as the store receives it, in call order: [afterMutantId, note]. */
  readonly windows: readonly (readonly [number, string])[];
  readonly lostBatch: number;
  readonly windowFirst: boolean;
  /** M0002 starts as a `[prune-unchecked]` error (PR-671 spec r8: both updates override it). */
  readonly unchecked?: boolean;
}

type Row = { verdict: string; note: string | null };

function storeNotes(c: Case): Row[] {
  const store = new ResultsStore(":memory:");
  const runId = store.createRun({
    testScope: [],
    coverageMode: "procedure",
    testAppHash: "T",
    testAppProven: true,
    testAppDeps: "D",
    identityScheme: IDENTITY_SCHEME,
    buildSymbols: [],
    projectPath: "/p",
    backend: "bcdev",
    appVersion: "1",
  });
  for (const r of ROWS) {
    const unchecked = c.unchecked === true && r.code === "M0002";
    store.recordMutant(runId, {
      mutantCode: r.code,
      astHash: `h-${r.code}`,
      codeunitName: "Sample",
      procedureName: "Post",
      operatorName: "conditional-boundary",
      operatorMajor: 1,
      file: "src\\Sample.Codeunit.al",
      line: 12,
      verdict: (unchecked ? "error" : r.verdict) as "survived",
      durationMs: 40,
      batchIndex: r.batchIndex,
      ...(unchecked ? { failureNote: UNCHECKED } : "note" in r ? { failureNote: r.note } : {}),
    });
  }
  const lose = () => {
    store.markBatchLost(runId, c.lostBatch, LOST);
    store.invalidateBatch(runId, c.lostBatch, LOST);
  };
  if (!c.windowFirst) lose();
  for (const [after, note] of c.windows) store.markDegradedWindow(runId, after, 0, note);
  if (c.windowFirst) lose();
  const out = store.db
    .query("SELECT verdict, failure_note AS note FROM mutants WHERE run_id = ? ORDER BY id")
    .all(runId) as Row[];
  store.close();
  return out;
}

function reportNotes(c: Omit<Case, "windowFirst">): Row[] {
  const outcomes = ROWS.map((r) => {
    const unchecked = c.unchecked === true && r.code === "M0002";
    return {
      mutant: { mutantId: r.code },
      verdict: unchecked ? "error" : r.verdict,
      batchIndex: r.batchIndex,
      ...(unchecked
        ? { failureNote: UNCHECKED, cause: "prune-unchecked" }
        : "note" in r
          ? { failureNote: r.note, cause: r.cause }
          : {}),
    } as unknown as SessionOutcome;
  });
  const seq = new WeakMap(outcomes.map((o, i) => [o, i + 1] as const));
  const invalidations = [{ batchIndex: c.lostBatch, reason: LOST }];
  // As `foldEvents` runs them, after every event is read: the event order never reaches these passes.
  applyBatchInvalidations(outcomes, invalidations, seq);
  applyDegradedWindows(
    outcomes,
    seq,
    c.windows.map(([afterSeq, reason]) => ({ afterSeq, reason })),
    invalidations,
  );
  return outcomes.map((o) => ({ verdict: o.verdict, note: o.failureNote ?? null }));
}

const both = (c: Omit<Case, "windowFirst">) => [
  storeNotes({ ...c, windowFirst: true }),
  storeNotes({ ...c, windowFirst: false }),
];

describe("R1358: the lost batch's note wins over the window's, the same in the store and the report", () => {
  test("one window, lost batch 0: the store equals the report in either order, for every row kind", () => {
    const c = { windows: [[1, WINDOW]] as const, lostBatch: 0 };
    const expected = [
      { verdict: "error", note: LOST }, // before the window: the lost batch alone
      { verdict: "error", note: LOST }, // in both: the lost batch wins
      { verdict: "error", note: WINDOW }, // the window alone
      { verdict: "error", note: "stranded" }, // a caused error keeps its own note
      { verdict: "known-survivor", note: null },
    ];
    expect(reportNotes(c)).toEqual(expected);
    for (const s of both(c)) expect(s).toEqual(expected);
  });

  test("a [prune-unchecked] row in both: the lost batch's note, in either order (spec r8 holds)", () => {
    const c = { windows: [[1, WINDOW]] as const, lostBatch: 0, unchecked: true };
    expect(reportNotes(c)[1]).toEqual({ verdict: "error", note: LOST });
    for (const s of both(c)) expect(s).toEqual(reportNotes(c));
  });

  test("an earlier window takes over the note: the old window's rows follow it, and a later lost batch finds them", () => {
    // A renew window after row 2 (row 3 gets its note), then a tier stop after row 1: the earlier one wins (B1).
    const windows = [
      [2, WINDOW],
      [1, TIER],
    ] as const;
    expect(storeNotes({ windows, lostBatch: 1, windowFirst: true })).toEqual(
      reportNotes({ windows, lostBatch: 1 }),
    );
    expect(reportNotes({ windows, lostBatch: 1 })[2]).toEqual({ verdict: "error", note: LOST });
    // With no lost batch over them, every window row reads the one current note, as in the report.
    expect(storeNotes({ windows, lostBatch: 9, windowFirst: true })).toEqual(
      reportNotes({ windows, lostBatch: 9 }),
    );
    expect(reportNotes({ windows, lostBatch: 9 })[2]).toEqual({ verdict: "error", note: TIER });
  });

  test("a tie: the renew note replaces the tier note on the rows already written", () => {
    const windows = [
      [1, TIER],
      [1, WINDOW],
    ] as const;
    for (const lostBatch of [1, 9]) {
      expect(storeNotes({ windows, lostBatch, windowFirst: true })).toEqual(
        reportNotes({ windows, lostBatch }),
      );
    }
    expect(reportNotes({ windows, lostBatch: 9 })[1]).toEqual({ verdict: "error", note: WINDOW });
  });

  test("the report's window pass still finds the replaced outcome by its seq (it skips it on purpose)", () => {
    const o = {
      mutant: { mutantId: "M0002" },
      verdict: "survived",
      batchIndex: 0,
    } as unknown as SessionOutcome;
    const xs = [o];
    const seq = new WeakMap([[o, 2]]);
    applyBatchInvalidations(xs, [{ batchIndex: 0, reason: LOST }], seq);
    const replaced = xs[0];
    expect(replaced === undefined ? undefined : seq.get(replaced)).toBe(2);
  });
});
