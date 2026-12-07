// R1376 (PR-728): an invalidation or a degraded window keeps every error's own note, in the report as in the store
// (`INVALIDATION_SKIPS_SQL`): a stranded skip (whose note `wasStranded` reads), and an error with no `cause`. And the
// tier-slowdown stop's "N row(s) in the window" count (`report.ts`, rows whose note starts with the tier prefix) is
// pinned at the store's figure: a cause-less error after the window is not counted in it.
import { describe, expect, test } from "bun:test";
import { IDENTITY_SCHEME } from "@lethal/schemata";
import type { SessionOutcome } from "../src/report";
import { applyBatchInvalidations, applyDegradedWindows } from "../src/report-fold";
import { STRANDED_SKIP_NOTE } from "../src/resume";
import { ResultsStore } from "../src/store";
import { TIER_SLOWDOWN_REASON_PREFIX } from "../src/tier-slowdown";

const LOST = "lease lost: batch";
const TIER = `${TIER_SLOWDOWN_REASON_PREFIX} the tier slowed`;
const BACKEND = "the backend said no"; // an error the walk recorded with no cause

/** Row ids 1..4 in this order; all in batch 0. A report outcome's seq is its row id. */
const ROWS = [
  { code: "M0001", verdict: "survived" },
  { code: "M0002", verdict: "error", note: STRANDED_SKIP_NOTE }, // a stranded skip: error, no cause
  { code: "M0003", verdict: "error", note: BACKEND }, // a cause-less walk error
  { code: "M0004", verdict: "killed" },
] as const;

type Row = { verdict: string; note: string | null };

function storeNotes(apply: (s: ResultsStore, runId: number) => void): Row[] {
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
      batchIndex: 0,
      ...("note" in r ? { failureNote: r.note } : {}),
    });
  }
  apply(store, runId);
  const out = store.db
    .query("SELECT verdict, failure_note AS note FROM mutants WHERE run_id = ? ORDER BY id")
    .all(runId) as Row[];
  store.close();
  return out;
}

/** The outcomes as the fold builds them: a stranded skip and a walk error carry a note and no `cause`. */
function outcomes(): { xs: SessionOutcome[]; seq: WeakMap<SessionOutcome, number> } {
  const xs = ROWS.map(
    (r) =>
      ({
        mutant: { mutantId: r.code },
        verdict: r.verdict,
        batchIndex: 0,
        ...("note" in r ? { failureNote: r.note } : {}),
      }) as unknown as SessionOutcome,
  );
  return { xs, seq: new WeakMap(xs.map((o, i) => [o, i + 1] as const)) };
}
const rows = (xs: readonly SessionOutcome[]): Row[] =>
  xs.map((o) => ({ verdict: o.verdict, note: o.failureNote ?? null }));

describe("R1376: an invalidation keeps every error's own note, in the report as in the store", () => {
  test("a lost batch: the stranded skip and the cause-less error keep their notes in both", () => {
    const { xs, seq } = outcomes();
    applyBatchInvalidations(xs, [{ batchIndex: 0, reason: LOST }], seq);
    const expected = [
      { verdict: "error", note: LOST },
      { verdict: "error", note: STRANDED_SKIP_NOTE },
      { verdict: "error", note: BACKEND },
      { verdict: "error", note: LOST },
    ];
    expect(rows(xs)).toEqual(expected);
    expect(storeNotes((s, id) => s.invalidateBatch(id, 0, LOST))).toEqual(expected);
  });

  test("a tier-slowdown window after row 1: the count of rows with the tier note is 1 (M0004), as in the store", () => {
    const { xs, seq } = outcomes();
    applyDegradedWindows(xs, seq, [{ afterSeq: 1, reason: TIER }], []);
    const stored = storeNotes((s, id) => s.markDegradedWindow(id, 1, 0, TIER));
    expect(rows(xs)).toEqual(stored);
    // `report.ts`'s "N row(s) in the window": rows whose note starts with the tier prefix.
    const inWindow = (rs: readonly Row[]) =>
      rs.filter((r) => r.note?.startsWith(TIER_SLOWDOWN_REASON_PREFIX) === true).length;
    expect(inWindow(rows(xs))).toBe(1);
    expect(inWindow(stored)).toBe(1);
  });
});
