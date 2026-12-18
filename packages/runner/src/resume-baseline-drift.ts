// PR-595 (R1298): a resumed run whose baseline grades a test differently from an earlier run whose verdicts it carries.
// c8: a partner project's calendar-dependent test passed in runs 1-2 and failed after midnight in runs 3-4, so the 142 mutants only it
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

/** The verdict of the resumed run that this batch carries for a mutant, or would carry if a green test covered it. */
export type UsableVerdict =
  /** `killer`: the stored killing test, often a bare method name; undefined when the row names none. */
  | { readonly kind: "kill"; readonly killer: string | undefined }
  /** `faced`: the qualified tests the survivor ran against where it was scored. */
  | { readonly kind: "survivor"; readonly faced: readonly string[] };

export interface DriftMutant {
  readonly id: string;
  /** A green test covers it in this session. */
  readonly coveredNow: boolean;
  readonly usable: UsableVerdict | undefined;
}

/**
 * The mutants of a batch that a test turned red (green in an earlier run of the chain, not green now) touches:
 * - not carried, and the test covered it: it is scored without that test now;
 * - not carried, and a green test covered it in that earlier run but none does now;
 * - a usable verdict, but no green test covers it now;
 * - a carried kill by that test (a bare killer name equal to its method counts; so does a kill with no named killer
 *   that the test covered);
 * - a carried survivor the test covered, whose faced list does not name it.
 * "Covered" is read from the newest earlier run that has the test green with stored coverage, through `splitOf` (the
 * session's own split over that run's WHOLE baseline). With no such run the test is `coverageUnknown`. Under coverage
 * "none" a test covers every mutant.
 *
 * A test turned green touches nothing: R646 runs a survivor again when a test it never faced covers it now. With no
 * usable verdict in the batch, every row rests on today's baseline, so nothing is touched either.
 */
export function driftTouched(a: {
  readonly flips: readonly GradeFlip[];
  readonly priors: readonly PriorBaseline[];
  readonly coverageNone: boolean;
  readonly mutants: readonly DriftMutant[];
  readonly splitOf: (
    baseline: NonNullable<PriorBaseline["baseline"]>,
  ) => ReadonlyMap<string, readonly TestMethodRef[]>;
  readonly nameOf: (ref: TestMethodRef) => string;
}): { readonly mutants: readonly string[]; readonly coverageUnknown: readonly string[] } {
  const red = a.flips.filter((f) => f.now === "not-green");
  if (red.length === 0 || !a.mutants.some((m) => m.usable !== undefined))
    return { mutants: [], coverageUnknown: [] };
  const touched = new Set<string>();
  const coverageUnknown: string[] = [];
  const splits = new Map<number, ReadonlyMap<string, readonly TestMethodRef[]>>();
  for (const f of red) {
    const key = testKeyOf(f.ref);
    const name = a.nameOf(f.ref);
    let split: ReadonlyMap<string, readonly TestMethodRef[]> | undefined;
    if (!a.coverageNone) {
      const was = greenBaselineOf(f, a.priors);
      if (was === undefined) coverageUnknown.push(name);
      else {
        split = splits.get(was.runId) ?? a.splitOf(was.baseline);
        splits.set(was.runId, split);
      }
    }
    for (const m of a.mutants) {
      const then = split?.get(m.id) ?? [];
      const covered = a.coverageNone || then.some((r) => testKeyOf(r) === key);
      const u = m.usable;
      const isTouched =
        u === undefined
          ? covered || (then.length > 0 && !m.coveredNow)
          : !m.coveredNow ||
            (u.kind === "survivor"
              ? covered && !u.faced.includes(name)
              : u.killer === undefined
                ? covered
                : u.killer === f.ref.method || u.killer === name);
      if (isTouched) touched.add(m.id);
    }
  }
  return { mutants: [...touched].sort(), coverageUnknown: coverageUnknown.sort() };
}

/** R1298: a resume stopped before it scored a batch, because a test turned red under verdicts it would carry. */
export class ResumeBaselineDriftError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResumeBaselineDriftError";
  }
}

/**
 * R1298: a resume stopped at a batch where no baseline test passes, while an earlier run of the chain has a kill or a
 * survivor for one of its mutants. Not drift: it needs no earlier baseline to compare with, and no flag covers it.
 */
export class ResumeNoGreenBaselineError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ResumeNoGreenBaselineError";
  }
}

/** What a refusal in a late batch costs; "" when the run had scored nothing. */
const scoredAgainText = (scored: number, priorRunId: number): string =>
  scored > 0
    ? ` This run had already scored ${scored} mutant(s) in earlier batches. Resuming run ${priorRunId} scores them again.`
    : "";

export function resumeNoGreenBaselineMessage(a: {
  readonly batchIndex: number;
  /** The batch's own note: what the tests failed with. */
  readonly note: string;
  /** Mutants of the batch with a kill or a survivor in run `heldBy`, the newest of the chain that has one. */
  readonly held: number;
  readonly heldBy: number;
  readonly priorRunId: number;
  readonly scoredAgain: number;
}): string {
  // A resume reads the named run's rows only.
  const elsewhere =
    a.heldBy === a.priorRunId
      ? ""
      : ` Run ${a.priorRunId} has no kill or survivor in this batch, so resuming it scores the batch again. \`--resume-run ${a.heldBy}\` can carry run ${a.heldBy}'s, where no newer run or server restart prevents it, but scores again what run ${a.priorRunId} scored itself.`;
  return `resume-no-green-baseline-refused: batch ${a.batchIndex}: no baseline test passes, so none of its mutants can be scored: ${a.note.replace(/\.$/, "")}. ${a.held} of them have a verdict from run ${a.heldBy}. Going on would record an error for each, and a newer error keeps the earlier verdict from being carried (R1409). The earlier verdicts are kept. Fix the cause, then resume run ${a.priorRunId} again.${elsewhere} --accept-baseline-drift does not cover this case.${scoredAgainText(a.scoredAgain, a.priorRunId)} (R1298)`;
}

export function resumeBaselineDriftMessage(a: {
  readonly batchIndex: number;
  /** The flips turned red only. */
  readonly red: readonly GradeFlip[];
  readonly nameOf: (ref: TestMethodRef) => string;
  readonly touched: number;
  readonly coverageUnknown: number;
  readonly priorRunId: number;
  /** Mutants the refused run scored itself in earlier batches: the next resume scores them again. */
  readonly scoredAgain: number;
}): string {
  const shown = a.red.slice(0, 5).map((f) => {
    const green = f.earlier.find((e) => e.grade === "green");
    return `${a.nameOf(f.ref)} (green in run ${green?.runId}, red now)`;
  });
  const more = a.red.length - shown.length;
  const head = `resume-baseline-drift-refused: batch ${a.batchIndex}: ${a.red.length} baseline test(s) are red now and were green in an earlier run: ${shown.join(", ")}${more > 0 ? `, and ${more} more` : ""}.`;
  const cost = scoredAgainText(a.scoredAgain, a.priorRunId);
  const mixed = `so a report that carries run ${a.priorRunId}'s verdicts`;
  const why = [
    ...(a.touched > 0
      ? [`${a.touched} mutant(s) depend on them, ${mixed} would mix two baselines.`]
      : []),
    ...(a.coverageUnknown > 0
      ? [
          `${a.coverageUnknown} of these tests have no stored green coverage: the mutants that depend on them cannot be counted or listed${a.touched > 0 ? "" : `, ${mixed} may mix two baselines`}.`,
        ]
      : []),
  ].join(" ");
  return `${head} ${why} Run without the resume flag to score everything on today's baseline, or pass \`--resume-run ${a.priorRunId} --accept-baseline-drift\` to go on: the report then lists the mutants it can name (R1298).${cost}`;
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
