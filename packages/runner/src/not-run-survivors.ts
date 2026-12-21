// PR-381 (R1197), PR-387: survivors in an al-runner-v3 or bcdev run that had tests not run at baseline.
// Spec: docs/superpowers/specs/2026-11-23-pr381-refused-test-survivors-caveat.md
// A test v3 refused, timed out or stopped at baseline kills nothing, so a survivor only it would kill
// is unknown. No verdict changes: this is the count and the words that go beside every survivor count.
import { isV3RefusalText } from "./al-runner-rows";
import {
  V3_NOT_RUN_SUFFIX,
  V3_ONLY_ALONE_TAG,
  V3_REFUSED_NEARBY_TAG,
} from "./al-runner-v3-backend";
import { isBcServerName } from "./backend";
import { SURVIVING_VERDICTS } from "./equivalence-marks";
import type { MutantOutcome } from "./report";

/**
 * A baseline row v3 did not run to a verdict: the test never ran, so it would run on BC. Counted:
 * - a refusal (v3's `NotRun: out-of-scope:` text, or the `V3_NOT_RUN_SUFFIX` a verdict carries; `includes`,
 *   because pointers are appended after the suffix);
 * - a timeout (a test LethAL stopped is a `timeout` too) and a `deadline-exceeded` row;
 * - v3's "contract" notRun rows (`v3RowVerdict`), and a baseline transport failure.
 * NOT counted: a test that ran and failed or errored on its own, and the R-236c TestPage-scan skip (PR-387).
 */
export function isNotRunBaselineRow(v: {
  readonly outcome: string;
  readonly failureMessage?: string;
}): boolean {
  const m = v.failureMessage ?? "";
  return (
    v.outcome === "timeout" ||
    v.outcome === "deadline-exceeded" ||
    isV3RefusalText(m) ||
    m.includes(V3_NOT_RUN_SUFFIX) ||
    (m.startsWith("al-runner-v3 contract:") &&
      (m.includes(" is notRun with status ") ||
        m.includes(", but the call was sent --test-timeout-secs "))) ||
    m.startsWith("al-runner-v3 transport failure:")
  );
}

/**
 * PR-387: a bcdev baseline row (a `baseline-batch-finished` verdict) whose test BC could not run:
 * a refusal, a timeout or stop, a skip of any origin, or a body that never ran (`notRun`).
 * NOT counted: a test that ran and failed on its own, and `stale-test-app` (the session stops first).
 */
export function isBcdevNotRunBaselineRow(v: {
  readonly outcome: string;
  readonly classification: readonly string[];
  readonly notRun?: true;
}): boolean {
  // `stale-test-app` wins over every other sign (a skip, a body that never ran): it is a refusal of the whole session.
  if (v.classification.includes("stale-test-app")) return false;
  return (
    v.notRun === true ||
    v.outcome === "timeout" ||
    v.outcome === "deadline-exceeded" ||
    v.outcome === "skip" ||
    v.classification.some(
      (c) =>
        c === "tests-testpage-refused" ||
        c === "tests-stale-part-refused" ||
        c === "tests-testpage-unsupported" ||
        c === "tests-permission-refused" ||
        c === "baseline-test-stopped",
    )
  );
}

/** The report as this module reads it. A `SessionReport` fits; so does a bare test fixture. */
export interface NotRunView {
  readonly backend: string;
  /** Written on every al-runner-v3 and bcdev report (`[]` when none); absent on older reports. */
  readonly notRunAtBaseline?: readonly string[];
  /** The stored result: readers print from it when present. */
  readonly survivorsBesideUnrunTests?: NotRunSurvivors;
  /** A `SessionReport`'s rows. */
  readonly mutants?: readonly Pick<MutantOutcome, "verdict" | "failureNote">[];
  readonly validity?: { readonly caveats: readonly string[] };
  readonly testsOnly?: readonly string[];
}

export interface NotRunSurvivors {
  /** `survived` and `known-survivor` rows. */
  readonly survivors: number;
  /** Tests not run at baseline (v3 or BC refused, timed out or stopped them). */
  readonly notRunTests: number;
  /** Survivors carrying `[v3-refused-test-nearby]`. Omitted with coverage off. */
  readonly sharingACodeunit?: number;
  /**
   * PR-856 (R1406): survivors carrying `[v3-only-alone-tests]`. Only when above 0: a report written before the tag existed
   * cannot be told from one with none, so absent means "none marked", never "none at risk".
   */
  readonly onlyAloneTests?: number;
}

/** What a reader prints for an al-runner-v3 report written before the field existed. */
export const NOT_RECORDED_TEXT = "tests not run at baseline: not recorded in this report";

const survivorRows = (r: NotRunView) =>
  (r.mutants ?? []).filter((m) => SURVIVING_VERDICTS.has(m.verdict));

/**
 * The rule, pure, on ANY backend: `undefined` unless `notRunAtBaseline` is non-empty and the report has at
 * least one `survived` or `known-survivor` row. (Both al-runner-v3 and bcdev fill the field.) confirm-merge passes a view holding only the survivors still measured by v3.
 */
export function notRunSurvivors(r: NotRunView): NotRunSurvivors | undefined {
  const tests = r.notRunAtBaseline ?? [];
  if (tests.length === 0) return undefined;
  const rows = survivorRows(r);
  if (rows.length === 0) return undefined;
  const coverageOff = (r.validity?.caveats ?? []).includes("al-runner-v3-coverage-off");
  const tagged = (tag: string) => rows.filter((m) => (m.failureNote ?? "").includes(tag)).length;
  const onlyAlone = tagged(V3_ONLY_ALONE_TAG);
  return {
    survivors: rows.length,
    notRunTests: tests.length,
    // bcdev writes neither tag.
    ...(coverageOff || isBcServerName(r.backend)
      ? {}
      : { sharingACodeunit: tagged(V3_REFUSED_NEARBY_TAG) }),
    ...(onlyAlone > 0 ? { onlyAloneTests: onlyAlone } : {}),
  };
}

/**
 * The sentence, raw numbers (no thousands separators). A narrowed or `--tests-only` run counts "of this
 * session's tests".
 */
export function notRunSentence(
  n: NotRunSurvivors,
  scope: { readonly testsOnly?: readonly string[]; readonly backend?: string } = {},
): string {
  const tests =
    scope.testsOnly !== undefined && scope.testsOnly.length > 0
      ? `${n.notRunTests} of this session's tests`
      : `${n.notRunTests} ${n.notRunTests === 1 ? "test" : "tests"}`;
  const hint =
    n.sharingACodeunit === undefined
      ? ""
      : `; ${n.sharingACodeunit} carry the nearby tag (a hint, not a bound)`;
  const alone =
    n.onlyAloneTests === undefined
      ? ""
      : `; check first the ${n.onlyAloneTests} whose failureNote in the run report holds ${V3_ONLY_ALONE_TAG}: only tests that ran alone cover them`;
  const who =
    scope.backend !== undefined && isBcServerName(scope.backend)
      ? "BC could not run at baseline in LethAL's session (TestPage or permission refusals, timed out or stopped"
      : "v3 did not run at baseline (refused, timed out or stopped";
  return `${n.survivors} survivors, all in a run with ${tests} ${who}; such a test kills nothing, so a survivor only it would kill is unknown)${hint}${alone}`;
}

/**
 * The line a reader prints beside a survivor count: the sentence, the "not recorded" text for an
 * al-runner-v3 report that has survivors and predates the field, or `undefined` when there is nothing
 * to say.
 */
export function notRunLine(r: NotRunView): string | undefined {
  // The stored field is what the run measured; recompute only when it is absent (an older report), or for
  // confirm-merge's subset, which strips it first.
  const n = r.survivorsBesideUnrunTests ?? notRunSurvivors(r);
  if (n !== undefined) {
    return notRunSentence(n, {
      backend: r.backend,
      ...(r.testsOnly !== undefined ? { testsOnly: r.testsOnly } : {}),
    });
  }
  return (r.backend === "al-runner-v3" || isBcServerName(r.backend)) &&
    r.notRunAtBaseline === undefined &&
    survivorRows(r).length > 0
    ? NOT_RECORDED_TEXT
    : undefined;
}

/**
 * R1451: the line beside the score about `no-coverage`, or `undefined` without such a test or such a mutant. "Can": the run
 * does not know what a test that stopped early would have reached, and no way to name that test per mutant was right often enough.
 */
export function notRunNoCoverageLine(r: NotRunView): string | undefined {
  const tests = r.notRunAtBaseline ?? [];
  const rows = (r.mutants ?? []).filter((m) => m.verdict === "no-coverage");
  if (tests.length === 0 || rows.length === 0) return undefined;
  // A note lists its tests as `(A.One, B.Two)`: match a whole entry, so `A.One` is not found in `A.OneMore`.
  const entries = tests.flatMap((t) => [`(${t})`, `(${t}, `, `, ${t})`, `, ${t}, `]);
  const naming = rows.filter((m) => entries.some((e) => m.failureNote?.includes(e))).length;
  const named = naming > 0 ? ` (${naming} of them name one in their failureNote)` : "";
  return `The ${rows.length} no-coverage mutant(s) can include code that only the ${tests.length} test(s) without a verdict at baseline reach${named}. Before you write a test, look whether one of those tests (notRunAtBaseline in the run report) already covers that code.`;
}
