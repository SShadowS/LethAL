// PR-381 (R1197), PR-387: survivors in an al-runner-v3 or bcdev run that had tests not run at baseline.
// Spec: docs/superpowers/specs/2026-11-23-pr381-refused-test-survivors-caveat.md
// A test v3 refused, timed out or stopped at baseline kills nothing, so a survivor only it would kill
// is unknown. No verdict changes: this is the count and the words that go beside every survivor count.
import { isV3RefusalText } from "./al-runner-rows";
import {
  V3_NOT_RUN_SUFFIX,
  V3_ONLY_ALONE_TAG,
  V3_REFUSED_NEARBY_TAG,
  V3_REFUSED_REACHED_TAG,
  onlyAloneCuts,
  refusedReachedTests,
} from "./al-runner-v3-backend";
import { isBcServerName } from "./backend";
import type { CoverageMap, TestMethodRef } from "./backend";
import { SURVIVING_VERDICTS } from "./equivalence-marks";
import type { MutantOutcome } from "./report";
import { buildCoverageIndex, memberKeyOf, objectKeyOf, testKeyOf } from "./selection";

/** Where a mutant stands, as `refusedReach` looks it up. */
export interface MemberSite {
  readonly objectType: string;
  readonly codeunitId: number;
  readonly procedureName: string;
  readonly triggerName?: string;
  /** With `reachLine`: the mutant's own statement is known, so an alone reach is read by line. */
  readonly reachGrain?: string;
  readonly reachLine?: number;
}

/**
 * R1530: per mutant, the refused baseline tests (qualified names, sorted) that reach it. `rows`: the refused baseline rows
 * only. Two sources, added to each other:
 * - what the test had run before v3 refused it (`coverage`, R609): by procedure or trigger, since the test stopped early;
 * - what it ran ALONE, where it passed (`aloneCoverage`): by the mutant's own line. By procedure for a mutant without one,
 *   and in an object where v3 reported a line that no member could be named for.
 * By NAME: an overload, or a second trigger of the same name in one object, counts as reached too.
 * It names too few for a test without an alone reach, where its own coverage lacks a line the test may run on BC: code
 * after the refusal, and the START lines (R1431: the login and the codeunit's `OnRun`), which al-runner gives to the
 * request's first test only. Those are left out on purpose: they hold the first test's body too, so every mutant that test
 * covers would be marked. An alone reach holds its own start lines, and nothing is taken out of it: what "every alone test
 * reaches" is the whole reach when only one test was stopped.
 */
export function refusedReach(
  rows: readonly {
    readonly ref: TestMethodRef;
    readonly coverage?: CoverageMap;
    readonly aloneCoverage?: CoverageMap;
  }[],
): (m: MemberSite) => readonly string[] {
  const nameOf = new Map(
    rows.map((r) => [testKeyOf(r.ref), `${r.ref.codeunitName}.${r.ref.method}`]),
  );
  const before = memberReach(rows);
  const aloneRows = rows.flatMap((r) =>
    r.aloneCoverage === undefined ? [] : [{ ref: r.ref, coverage: r.aloneCoverage }],
  );
  const alone = memberReach(aloneRows);
  const at = "alone reach";
  const lines = new Map(
    aloneRows.map((r) => [
      testKeyOf(r.ref),
      {
        hit: new Set(
          r.coverage.entries.map((e) => `${objectKeyOf(e.objectType, e.objectId, at)}:${e.line}`),
        ),
        gaps: new Set(
          (r.coverage.namingGaps ?? []).map((g) => objectKeyOf(g.objectType, g.objectId, at)),
        ),
        byLine: r.coverage.granularity === "line",
      },
    ]),
  );
  return (m) => {
    const object = objectKeyOf(m.objectType, m.codeunitId, at);
    const byLine = m.reachGrain === "statement" && m.reachLine !== undefined;
    const ran = alone(m).filter((t) => {
      const l = lines.get(t);
      return (
        !byLine || l?.byLine !== true || l.gaps.has(object) || l.hit.has(`${object}:${m.reachLine}`)
      );
    });
    return [...new Set([...before(m), ...ran])].map((t) => nameOf.get(t) ?? t).sort();
  };
}

/** Per mutant, the test keys of `rows` that hit its procedure or trigger. */
function memberReach(
  rows: readonly { readonly ref: TestMethodRef; readonly coverage?: CoverageMap }[],
): (m: MemberSite) => readonly string[] {
  // A hit that no member could be named for (`namingGaps`) counts as an entry without a name: the whole object.
  const { byMember, byObject, byObjectUnnamed } = buildCoverageIndex(
    rows.map((r) =>
      r.coverage?.namingGaps === undefined
        ? r
        : {
            ref: r.ref,
            coverage: {
              ...r.coverage,
              entries: [
                ...r.coverage.entries,
                ...r.coverage.namingGaps.map(({ objectType, objectId }) => ({
                  objectType,
                  objectId,
                })),
              ],
            },
          },
    ),
  );
  return (m) => {
    const member = m.procedureName || m.triggerName || "";
    const at = "refused reach";
    const object = objectKeyOf(m.objectType, m.codeunitId, at);
    // Without a name on either side it is not known which member ran, so the whole object counts (none seen on v3).
    return member === ""
      ? [...(byObject.get(object) ?? [])]
      : [
          ...(byMember.get(memberKeyOf(m.objectType, m.codeunitId, member, at)) ?? []),
          ...(byObjectUnnamed.get(object) ?? []),
        ];
  };
}

/** R1530: is this survivor marked, and why? The refused tests by name; `undefined` names: an older build's note. */
export function survivorMark(m: Pick<MutantOutcome, "verdict" | "failureNote">):
  | {
      readonly reachedBy?: readonly string[] | undefined;
      readonly onlyAloneAfter?: readonly string[] | undefined;
    }
  | undefined {
  const note = m.failureNote ?? "";
  const reached = note.includes(V3_REFUSED_REACHED_TAG);
  const alone = note.includes(V3_ONLY_ALONE_TAG);
  if (m.verdict !== "survived" || (!reached && !alone)) return undefined;
  return {
    ...(reached ? { reachedBy: refusedReachedTests(note) } : {}),
    ...(alone ? { onlyAloneAfter: onlyAloneCuts(note) } : {}),
  };
}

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
  /** R1530: al-runner-v3 only; absent when it is not known (an older report). */
  readonly refusedAtBaseline?: RefusedAtBaseline;
  /** A `SessionReport`'s rows. */
  readonly mutants?: readonly Pick<MutantOutcome, "verdict" | "failureNote" | "unjudged">[];
  readonly validity?: { readonly caveats: readonly string[] };
  readonly testsOnly?: readonly string[];
  /** R1583: written on every report of now (`[]` when none), so its absence tells an older report. */
  readonly failedAtBaseline?: readonly string[];
  /** R1486: tests LethAL did not send. Not in `notRunAtBaseline`. */
  readonly stalePartRefused?: { readonly tests: readonly string[] };
}

/**
 * R1583: the survivors by what a test that judged no mutant could mean for them (`MutantOutcome.unjudged`). With `noDoubt`
 * they add up to `survivors`.
 */
export interface UnjudgedCounts {
  readonly reached: number;
  readonly nearby: number;
  readonly notKnown: number;
  /** Survivors of a batch in which every test passed. Only when above 0. */
  readonly noDoubt?: number;
  /** Tests not run to a verdict in at least one batch: `notRunAtBaseline` and `stalePartRefused`, less `failedTests`. */
  readonly notRunTests: number;
  /** `failedAtBaseline`. */
  readonly failedTests: number;
}

/** R1530: the baseline tests al-runner v3 refused. */
export interface RefusedAtBaseline {
  readonly tests: number;
  /** Of them, the ones with no stored coverage: what they had run is not known. */
  readonly withoutReach: number;
  /** See `NotRunSurvivors.refusedTestsNotTriedAlone`. Absent (a report of before the step): not known. */
  readonly notTriedAlone?: number;
}

/** The kills and survivors a score is made of. */
export interface ScoredCounts {
  readonly killed: number;
  readonly survived: number;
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
  /** R1530: tests al-runner v3 refused at baseline. Absent on bcdev and in an older report: not known. */
  readonly refusedTests?: number;
  /** R1530: of `refusedTests`, the ones whose reach was not stored, so no survivor can be marked for them. */
  readonly refusedTestsWithoutReach?: number;
  /** R1530: of `refusedTests`, the ones refused only because of an earlier test that did not run alone (no time, a stop, an error, no baseline daemon) or gave no usable coverage there, so too few survivors may be marked. */
  readonly refusedTestsNotTriedAlone?: number;
  /**
   * R1530: survivors carrying `[v3-refused-test-reached]`. 0 is written. ABSENT MEANS NOT KNOWN, never none: bcdev, an
   * older report, coverage off, or no refused test with a stored reach. The three fields below come and go with it.
   */
  readonly reachedByRefusedTest?: number;
  /** R1530: survivors marked for both reasons (that one and `onlyAloneTests`). */
  readonly markedForBoth?: number;
  /** R1530: marked survivors in all, each counted once. */
  readonly markedSurvivors?: number;
  /** R1530: what the score would be if every marked survivor were a kill. Unmarked survivors can be false too. */
  readonly scoreIfMarkedWereKills?: number;
  /** R1583: absent in a report written before the field. */
  readonly unjudged?: UnjudgedCounts;
}

/** What a reader prints for an al-runner-v3 report written before the field existed. */
export const NOT_RECORDED_TEXT = "tests not run at baseline: not recorded in this report";

const survivorRows = (r: NotRunView) =>
  (r.mutants ?? []).filter((m) => SURVIVING_VERDICTS.has(m.verdict));

/**
 * The rule, pure, on ANY backend: `undefined` unless a `survived` or `known-survivor` row stands beside a test that judged
 * no mutant: one not run at baseline or, since R1583, one that failed there. In an older report (no `failedAtBaseline`) only
 * `notRunAtBaseline` counts. confirm-merge passes a view holding only the survivors still measured by v3.
 */
export function notRunSurvivors(
  r: NotRunView,
  /** The counts the score beside this result is made of. */
  scored: ScoredCounts,
): NotRunSurvivors | undefined {
  const tests = r.notRunAtBaseline ?? [];
  const rows = survivorRows(r);
  if (rows.length === 0) return undefined;
  const unjudged = unjudgedCounts(r, rows);
  const beside =
    unjudged === undefined ? tests.length : unjudged.reached + unjudged.nearby + unjudged.notKnown;
  if (beside === 0) return undefined;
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
    ...markCounts(r, coverageOff, scored),
    ...(unjudged !== undefined ? { unjudged } : {}),
  };
}

function unjudgedCounts(
  r: NotRunView,
  rows: readonly Pick<MutantOutcome, "unjudged">[],
): UnjudgedCounts | undefined {
  if (r.failedAtBaseline === undefined) return undefined;
  const failed = new Set(r.failedAtBaseline);
  const notRun = new Set([...(r.notRunAtBaseline ?? []), ...(r.stalePartRefused?.tests ?? [])]);
  const of = (state: string) => rows.filter((m) => m.unjudged?.state === state).length;
  const noDoubt = rows.filter((m) => m.unjudged === undefined).length;
  return {
    reached: of("reached"),
    nearby: of("nearby"),
    notKnown: of("not-known"),
    ...(noDoubt > 0 ? { noDoubt } : {}),
    // bcdev-client lists a test that failed in `notRunAtBaseline` too.
    notRunTests: [...notRun].filter((t) => !failed.has(t)).length,
    failedTests: failed.size,
  };
}

function markCounts(r: NotRunView, coverageOff: boolean, scored: ScoredCounts) {
  const refused = r.refusedAtBaseline;
  if (refused === undefined) return {};
  const tests = {
    refusedTests: refused.tests,
    refusedTestsWithoutReach: refused.withoutReach,
    ...(refused.notTriedAlone !== undefined
      ? { refusedTestsNotTriedAlone: refused.notTriedAlone }
      : {}),
  };
  const known = refused.tests === 0 || refused.withoutReach < refused.tests;
  if (coverageOff || !known) return tests;
  const marks = survivorRows(r).flatMap((m) => survivorMark(m) ?? []);
  const reached = marks.filter((m) => "reachedBy" in m).length;
  const all = scored.killed + scored.survived;
  return {
    ...tests,
    reachedByRefusedTest: reached,
    markedForBoth: marks.filter((m) => "reachedBy" in m && "onlyAloneAfter" in m).length,
    markedSurvivors: marks.length,
    ...(all > 0 ? { scoreIfMarkedWereKills: (scored.killed + marks.length) / all } : {}),
  };
}

/**
 * R1530: the lines about refused tests and marked survivors, or none when no test was refused. Said also with 0 marked
 * rows: a refused test can have reached code that no mark shows.
 */
export function refusedMarkLines(r: NotRunView): string[] {
  const n = r.survivorsBesideUnrunTests;
  // Its text is about al-runner's refusals, so a BC run prints none of it.
  if (n === undefined || n.refusedTests === 0 || isBcServerName(r.backend)) return [];
  const beyond =
    "A refused test may also reach code beyond the marked survivors, for example after the point of its refusal or in code that runs at login, so another survivor can be false too. The marks see only tests that al-runner refused or stopped, not a test that ran and gave a wrong result.";
  const alone = n.onlyAloneTests ?? 0;
  if (n.reachedByRefusedTest === undefined || n.markedSurvivors === undefined) {
    const refused =
      n.refusedTests === undefined
        ? ""
        : `al-runner v3 refused ${n.refusedTests} test(s) at baseline. `;
    const marked =
      alone > 0
        ? ` ${alone} survivor(s) are marked for another reason: every test that covers them ran alone after a refusal.`
        : "";
    return [
      `${refused}Which survivors a refused test had reached is not known.${marked} ${beyond} (R1530)`,
    ];
  }
  const score =
    n.scoreIfMarkedWereKills === undefined || n.markedSurvivors === 0
      ? ""
      : ` The score would be ${(n.scoreIfMarkedWereKills * 100).toFixed(1)}% if every marked survivor were a kill.`;
  const why =
    n.markedSurvivors === 0
      ? ""
      : ` (${n.reachedByRefusedTest} in code a refused test had run before its refusal or runs when alone, ${alone} covered only by tests that ran alone after a refusal, ${n.markedForBoth ?? 0} of them for both reasons)`;
  const without = n.refusedTestsWithoutReach ?? 0;
  const partly =
    without > 0
      ? ` For ${without} of the refused tests it is not known what they run, so no survivor is marked for them.`
      : "";
  const untried =
    (n.refusedTestsNotTriedAlone ?? 0) > 0
      ? ` ${n.refusedTestsNotTriedAlone} of them were refused only because of an earlier test and did not run alone (no time, a stop, an error or no baseline daemon) or gave no usable coverage there, so too few survivors may be marked.`
      : "";
  return [
    `al-runner v3 refused ${n.refusedTests} test(s) at baseline. ${n.markedSurvivors} survivor(s) are marked as possibly false${why}.${score}${partly}${untried} ${beyond} (R1530)`,
  ];
}

/**
 * The sentence, raw numbers (no thousands separators). A narrowed or `--tests-only` run counts "of this
 * session's tests".
 */
export function notRunSentence(
  n: NotRunSurvivors,
  scope: { readonly testsOnly?: readonly string[]; readonly backend?: string } = {},
): string {
  if (n.unjudged !== undefined) return unjudgedSentence(n.survivors, n.unjudged, scope);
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

/** R1583: the counts by state, the cause and what to do. A cause with 0 tests is not named. No full stop: callers go on. */
function unjudgedSentence(
  survivors: number,
  u: UnjudgedCounts,
  scope: { readonly testsOnly?: readonly string[]; readonly backend?: string },
): string {
  const ofSession = (scope.testsOnly?.length ?? 0) > 0;
  const tests = (n: number) =>
    ofSession ? `${n} of this session's tests` : `${n} ${n === 1 ? "test" : "tests"}`;
  const why = [
    ...(u.notRunTests > 0
      ? [`${tests(u.notRunTests)} ${u.notRunTests === 1 ? "was" : "were"} not run`]
      : []),
    ...(u.failedTests > 0 ? [`${tests(u.failedTests)} did not pass at this run's baseline`] : []),
  ].join(" and ");
  // No cause: a merged row whose doubt comes from the BC run, beside an al-runner run where every test passed.
  const because = why === "" ? "" : `, because ${why}`;
  const noDoubt =
    u.noDoubt === undefined ? "" : `, ${u.noDoubt} in batches where every test passed`;
  // A row measured on BC cannot be settled by running the app on BC.
  const onBc = scope.backend !== undefined && isBcServerName(scope.backend);
  return `Of ${survivors} survivors: ${u.reached} reached by a test that judged nothing, ${u.nearby} near such a test, ${u.notKnown} not known${noDoubt}${because}. Such a test kills nothing, so a survivor that only such a test would kill is not a real gap in your tests. Get those tests to run and pass${onBc ? "" : ", or run this app on BC"}`;
}

/**
 * The line a reader prints beside a survivor count: the sentence, the "not recorded" text for an
 * al-runner-v3 report that has survivors and predates the field, or `undefined` when there is nothing
 * to say.
 */
export function notRunLine(r: NotRunView): string | undefined {
  // The stored field is what the run measured; recompute only when it is absent (an older report), or for
  // confirm-merge's subset, which strips it first.
  // The sentence reads no score, so none is given here.
  const n = r.survivorsBesideUnrunTests ?? notRunSurvivors(r, { killed: 0, survived: 0 });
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
