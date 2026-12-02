// PR-595 (R1298): a resumed run whose baseline grades a test differently from an earlier run whose verdicts it carries.
// c8: a calendar-dependent DO test passed in runs 1-2 and failed after midnight in runs 3-4, so the 142 mutants only it
// covered moved to `no-coverage` in the resumed runs while the report still carried runs 1-2's rows. This module is the
// pure comparison: which tests changed grade, and against which run. The session decides which mutants that touches.
import type { TestMethodRef, TestVerdict } from "./backend";
import { testKeyOf } from "./selection";

/** Whether a baseline test's coverage counts: only a pass does (`select`'s `greenTests`). */
export type BaselineGrade = "green" | "not-green";

export function gradeOf(outcome: TestVerdict["outcome"]): BaselineGrade {
  return outcome === "pass" ? "green" : "not-green";
}

/** One earlier run's baseline for this batch's tree: its rows, or `undefined` when none is stored (unknown). */
export interface PriorBaseline {
  readonly runId: number;
  readonly baseline:
    | readonly { readonly ref: TestMethodRef; readonly verdict: TestVerdict }[]
    | undefined;
}

export interface GradeFlip {
  readonly ref: TestMethodRef;
  readonly now: BaselineGrade;
  /** Every earlier run that graded this test, newest first, with its grade (some equal `now`, at least one not). */
  readonly earlier: readonly { readonly runId: number; readonly grade: BaselineGrade }[];
}

/**
 * The tests whose grade now differs from their grade in at least one earlier run. An earlier run with no stored
 * baseline is returned in `unknownRuns` (unknown is not "unchanged"); a test absent from an earlier run's baseline is
 * simply not compared with that run (it was not in scope there).
 */
export function baselineGradeFlips(
  current: readonly { readonly ref: TestMethodRef; readonly verdict: TestVerdict }[],
  priors: readonly PriorBaseline[],
): { readonly flips: readonly GradeFlip[]; readonly unknownRuns: readonly number[] } {
  const byRun = priors.map((p) => ({
    runId: p.runId,
    grades:
      p.baseline === undefined
        ? undefined
        : new Map(p.baseline.map((b) => [testKeyOf(b.ref), gradeOf(b.verdict.outcome)] as const)),
  }));
  const flips: GradeFlip[] = [];
  for (const b of current) {
    const now = gradeOf(b.verdict.outcome);
    const key = testKeyOf(b.ref);
    const earlier: { runId: number; grade: BaselineGrade }[] = [];
    for (const r of byRun) {
      const g = r.grades?.get(key);
      if (g !== undefined) earlier.push({ runId: r.runId, grade: g });
    }
    if (earlier.some((e) => e.grade !== now)) flips.push({ ref: b.ref, now, earlier });
  }
  return { flips, unknownRuns: byRun.filter((r) => r.grades === undefined).map((r) => r.runId) };
}

/**
 * The mutants of a batch whose verdict may rest on the other grade of a flipped test:
 * - turned green: the mutants it covers now (`covering`), which an earlier run scored without it;
 * - turned red, under coverage "none": every executed mutant (each ran every green test);
 * - turned red: the mutants whose covering set, in the newest earlier run where it was green, held it. `covering`
 *   in that run is rebuilt by `splitOf` (the session's own coverage split over that run's WHOLE baseline), so the
 *   fallbacks and the line rule decide as they did then. With no stored coverage, the test is `coverageUnknown`.
 */
export function driftAffected(a: {
  readonly flips: readonly GradeFlip[];
  readonly priors: readonly PriorBaseline[];
  readonly coverageNone: boolean;
  readonly execute: readonly string[];
  readonly covering: ReadonlyMap<string, readonly TestMethodRef[]>;
  /** The covering sets an earlier baseline gives this batch's mutants (memoised per run by the caller or here). */
  readonly splitOf: (
    baseline: NonNullable<PriorBaseline["baseline"]>,
  ) => ReadonlyMap<string, readonly TestMethodRef[]>;
  readonly nameOf: (ref: TestMethodRef) => string;
}): { readonly mutants: readonly string[]; readonly coverageUnknown: readonly string[] } {
  const affected = new Set<string>();
  const coverageUnknown: string[] = [];
  const splits = new Map<number, ReadonlyMap<string, readonly TestMethodRef[]>>();
  const holds = (refs: readonly TestMethodRef[], key: string) =>
    refs.some((r) => testKeyOf(r) === key);
  for (const f of a.flips) {
    const key = testKeyOf(f.ref);
    if (f.now === "green") {
      for (const [id, refs] of a.covering) if (holds(refs, key)) affected.add(id);
    } else if (a.coverageNone) {
      for (const id of a.execute) affected.add(id);
    } else {
      const was = greenBaselineOf(f, a.priors);
      if (was === undefined) {
        coverageUnknown.push(a.nameOf(f.ref));
        continue;
      }
      let split = splits.get(was.runId);
      if (split === undefined) {
        split = a.splitOf(was.baseline);
        splits.set(was.runId, split);
      }
      for (const [id, refs] of split) if (holds(refs, key)) affected.add(id);
    }
  }
  return { mutants: [...affected].sort(), coverageUnknown: coverageUnknown.sort() };
}

/**
 * For a test that was green in an earlier run and is not now: the newest earlier run where it was green AND its row
 * stored coverage, with that run's whole baseline (the split the carried rows were scored with). `undefined` when no
 * such run stored its coverage.
 */
export function greenBaselineOf(
  flip: GradeFlip,
  priors: readonly PriorBaseline[],
):
  | { readonly runId: number; readonly baseline: NonNullable<PriorBaseline["baseline"]> }
  | undefined {
  const key = testKeyOf(flip.ref);
  for (const e of flip.earlier) {
    if (e.grade !== "green") continue;
    const baseline = priors.find((p) => p.runId === e.runId)?.baseline;
    const row = baseline?.find((b) => testKeyOf(b.ref) === key);
    if (baseline !== undefined && row?.verdict.coverage !== undefined)
      return { runId: e.runId, baseline };
  }
  return undefined;
}
