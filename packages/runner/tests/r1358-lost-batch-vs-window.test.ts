// R1358 (PR-705): a lost batch and a degraded window over the same row. The lost batch's note wins, in the store
// whichever update runs first, and in the report's passes, so the store's note equals the report's for every row.
// Both are `error`, so no verdict moves.
import { describe, expect, test } from "bun:test";
import { IDENTITY_SCHEME } from "@lethal/schemata";
import type { SessionOutcome } from "../src/report";
import { applyBatchInvalidations, applyDegradedWindows } from "../src/report-fold";
import { ResultsStore } from "../src/store";

const LOST = "lease lost: batch 0";
const WINDOW = "lease-renew-unanswered: window";

/** id 1 M0001 batch 0 survived (before the window); id 2 M0002 batch 0 survived; id 3 M0003 batch 1 killed;
 *  id 4 M0004 batch 0 error `stranded` (a caused error). The window begins after id 1. */
const ROWS = [
  { code: "M0001", batchIndex: 0, verdict: "survived" },
  { code: "M0002", batchIndex: 0, verdict: "survived" },
  { code: "M0003", batchIndex: 1, verdict: "killed" },
  { code: "M0004", batchIndex: 0, verdict: "error", note: "stranded" },
] as const;

function storeNotes(windowFirst: boolean): { verdict: string; note: string | null }[] {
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
  for (const r of ROWS)
    store.recordMutant(runId, {
      mutantCode: r.code,
      astHash: `h-${r.code}`,
      codeunitName: "Sample",
      procedureName: "Post",
      operatorName: "conditional-boundary",
      operatorMajor: 1,
      file: "src\\Sample.Codeunit.al",
      line: 12,
      verdict: r.verdict as "survived",
      durationMs: 40,
      batchIndex: r.batchIndex,
      ...("note" in r ? { failureNote: r.note } : {}),
    });
  const lose = () => {
    store.markBatchLost(runId, 0, LOST);
    store.invalidateBatch(runId, 0, LOST);
  };
  if (!windowFirst) lose();
  store.markDegradedWindow(runId, 1, 0, WINDOW);
  if (windowFirst) lose();
  const out = store.db
    .query("SELECT verdict, failure_note AS note FROM mutants WHERE run_id = ? ORDER BY id")
    .all(runId) as { verdict: string; note: string | null }[];
  store.close();
  return out;
}

function reportNotes(): { verdict: string; note: string | null }[] {
  const outcomes = ROWS.map(
    (r) =>
      ({
        mutant: { mutantId: r.code },
        verdict: r.verdict,
        batchIndex: r.batchIndex,
        ...("note" in r ? { failureNote: r.note, cause: "stranded" } : {}),
      }) as unknown as SessionOutcome,
  );
  const seq = new WeakMap(outcomes.map((o, i) => [o, i + 1] as const));
  const invalidations = [{ batchIndex: 0, reason: LOST }];
  // As `foldEvents` runs them: the event order never reaches these passes.
  applyBatchInvalidations(outcomes, invalidations, seq);
  applyDegradedWindows(outcomes, seq, [{ afterSeq: 1, reason: WINDOW }], invalidations);
  return outcomes.map((o) => ({ verdict: o.verdict, note: o.failureNote ?? null }));
}

describe("R1358: the lost batch's note wins over the window's, the same in the store and the report", () => {
  const expected = [
    { verdict: "error", note: LOST },
    { verdict: "error", note: LOST },
    { verdict: "error", note: WINDOW },
    { verdict: "error", note: "stranded" },
  ];

  test("the window first, then the lost batch: the store overwrites the window's note", () => {
    expect(storeNotes(true)).toEqual(expected);
  });

  test("the lost batch first, then the window: the store keeps the lost batch's note", () => {
    expect(storeNotes(false)).toEqual(expected);
  });

  test("the report's passes give the same notes, and the same verdicts, as the store in either order", () => {
    expect(reportNotes()).toEqual(expected);
    expect(reportNotes()).toEqual(storeNotes(true));
    expect(reportNotes()).toEqual(storeNotes(false));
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
