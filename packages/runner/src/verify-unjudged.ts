// R1583: for `lethal verify`, whether a test that judged no mutant in the SOURCE run, and that verify does not send either,
// could kill a survivor. Outcomes and texts come from the source run's own baseline results. Only the coverage comes from the
// stored snapshot of the batch: a reused snapshot can hold a test that the source run left out or refused.
import type { TestMethodRef } from "./backend";
import type { BaselineObservation } from "./baseline-snapshot";
import type { MemberSite } from "./not-run-survivors";
import { describeTestPermissionsRefusal } from "./permission-canary";
import { testKeyOf } from "./selection";
import { isRunMutantLineCountMessage } from "./stale-test-app";
import { describeTestPageRefusal, mayBeLinuxPageRefusal } from "./testpage-unsupported";
import { type Unjudged, unjudgedOf, unjudgedReachOf } from "./unjudged";

/** `ResultsStore.baselineNotGreen`: the source run's baseline rows that are not a pass, one per batch and test. */
export interface SourceNotGreenRow {
  readonly codeunitId: number;
  readonly method: string;
  readonly outcome: string;
  readonly failureMessage?: string;
}

/** Why the test judged nothing in the source run; `undefined` when that cannot be told from what is stored. */
export function sourceReason(
  row: Pick<SourceNotGreenRow, "outcome" | "failureMessage">,
  snapshot: BaselineObservation | undefined,
): "notRun" | "failed" | undefined {
  if (row.outcome !== "fail" && row.outcome !== "error") return "notRun";
  const text = row.failureMessage;
  const v = snapshot?.verdict;
  if (
    describeTestPermissionsRefusal(text) !== undefined ||
    describeTestPageRefusal(text, undefined) !== undefined ||
    isRunMutantLineCountMessage(text) ||
    v?.operation !== undefined ||
    v?.bodyNeverRan === true
  ) {
    return "notRun";
  }
  // Telling a page BC could not open from a failure needs the source of that run.
  if (mayBeLinuxPageRefusal(text)) return undefined;
  return row.outcome === "fail" || v !== undefined ? "failed" : undefined;
}

/** Per survivor (mutant id) its doubt; no entry: no such test, or each one passed in the batch verify works on. */
export function verifyUnjudged(a: {
  /** The tests verify does not send although no green run judged with them: unchanged and not green, or refused for a TestPage. */
  readonly tests: readonly { readonly ref: TestMethodRef; readonly testPageRefused: boolean }[];
  readonly notGreenRows: readonly SourceNotGreenRow[];
  /** The baseline of the batch verify works on; `undefined` when none is stored (a stopped test, or each test alone). */
  readonly snapshot: readonly BaselineObservation[] | undefined;
  /** The source run had more than one batch. Its baseline results do not say which batch a row is of. */
  readonly severalBatches: boolean;
  readonly mutants: readonly (MemberSite & { readonly mutantId: string })[];
  readonly covering: ReadonlyMap<string, readonly TestMethodRef[]>;
  /** As for `unjudgedReachOf`. */
  readonly placed: (mutantId: string) => boolean;
}): ReadonlyMap<string, Unjudged> {
  const inSnapshot = new Map((a.snapshot ?? []).map((b) => [testKeyOf(b.ref), b]));
  const rowsOf = new Map<string, SourceNotGreenRow[]>();
  for (const r of a.notGreenRows) {
    const key = `${r.codeunitId}::${r.method}`; // `testKeyOf`
    rowsOf.set(key, [...(rowsOf.get(key) ?? []), r]);
  }
  const reasonOf = new Map<string, "notRun" | "failed" | undefined>();
  const baseline = a.tests.flatMap(({ ref, testPageRefused }): BaselineObservation[] => {
    const key = testKeyOf(ref);
    const rows = rowsOf.get(key) ?? [];
    const snap = inSnapshot.get(key);
    const skipped = rows.some((r) => r.outcome === "skip");
    // Green in this batch, so it did judge the batch's mutants; the run's red row is another batch's.
    if (!testPageRefused && !skipped && snap?.verdict.outcome === "pass") return [];
    // The run's rows do not name their batch, so with several batches only the snapshot says what happened in this one.
    const row = a.severalBatches ? snap?.verdict : rows[0];
    const reason =
      testPageRefused || skipped
        ? "notRun"
        : row === undefined
          ? undefined
          : sourceReason(row, snap);
    const name = `${ref.codeunitName}.${ref.method}`; // `qualifiedTestName`
    // Two codeunits of one name: the reasons must agree to be said.
    reasonOf.set(name, reasonOf.has(name) && reasonOf.get(name) !== reason ? undefined : reason);
    const coverage = skipped ? undefined : snap?.verdict.coverage;
    return [
      {
        ref,
        verdict: {
          ref,
          outcome: "error",
          durationMs: 0,
          ...(coverage !== undefined ? { coverage } : {}),
        },
      },
    ];
  });
  const reach = unjudgedReachOf(baseline, a.mutants, a.covering, a.placed);
  if (reach === undefined) return new Map();
  const rows = new Map(reach.rows.map((r) => [r.mutantId, r]));
  return new Map(
    a.mutants.map((m) => {
      const { reached = [], near = [] } = rows.get(m.mutantId) ?? {};
      const names = (reached.length > 0 ? reached : near).flatMap((i) => reach.tests[i] ?? []);
      const because = (why: "notRun" | "failed" | undefined) =>
        names.filter((n) => reasonOf.get(n) === why);
      const unknown = because(undefined);
      const u = unjudgedOf(reached.length, near.length, because("notRun"), because("failed"));
      return [m.mutantId, unknown.length > 0 ? { ...u, reasonNotKnown: unknown } : u];
    }),
  );
}
