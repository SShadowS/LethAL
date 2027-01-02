import type { EquivalenceRisk } from "@lethal/engine";
import { CARRIER_KINDS, IDENTITY_SCHEME } from "@lethal/schemata";
import type { MutantManifestEntry, ReachGrain } from "@lethal/schemata";
import { RAN_AFTER_HEAD_NOTE } from "./al-runner-rows";
import { V3_NOT_RUN_SUFFIX } from "./al-runner-v3-backend";
import type { BaselineCrossCheck } from "./al-runner-v3-baseline-check";
import { RECHECK_UNEXERCISED, RECHECK_WARNING } from "./al-runner-v3-config";
import {
  ASSERTION_SCREEN_DIAGNOSIS,
  ASSERTION_SCREEN_DISCRIMINATION_NOTES,
  type AssertionScreenDiscrimination,
  killMessageOf,
  looksLikeAssertionFailure,
  looksLikeRunnerRefusal,
} from "./assertion-screen";
import { isBcServer, isBcdevClient } from "./backend";
import type {
  BackendCapabilities,
  CoverageMode,
  StopEvidence,
  TestMethodRef,
  TestOutcome,
} from "./backend";
import type { LethalBuild } from "./build-info";
import { type ChangedTestsRecord, RUN_AGAIN, changedTestsLines } from "./changed-tests-report";
import type { ConfirmRecord } from "./confirm";
import type { DependencyPackages } from "./dependency-packages";
import type { DependencyReportSourceRecord } from "./dependency-report-source";
import {
  type DotnetRefusalGroup,
  type NearestDotnetNote,
  dotnetCauseText,
  nearestDotnetReach,
  nearestDotnetText,
} from "./dotnet-refusal";
import {
  EQUIVALENCE_MARKS_FILENAME,
  type EquivalenceMarkReport,
  type JudgedOn,
  SURVIVING_VERDICTS,
  applyEquivalenceMarks,
  judgedOnLine,
  judgedOnOf,
  refusedMarkLine,
} from "./equivalence-marks";
import type { MutantCostMs, MutantPrune, PruneAuditReport, RunEvent } from "./events";
import { type ExcludedSites, declarativeSitesView, notInstrumentedView } from "./excluded-sites";
import type { OtherFiles } from "./files-in-app";
import type { HybridRecord } from "./hybrid-run";
import type { Interpretation } from "./interpretation";
import type { IsolationChoiceRow } from "./isolation-auto";
import { type ChangedSinceSource, type LineRange, changedTestsNote } from "./line-filter";
import { type DaemonChurnStop, churnStopText } from "./mutant-windows";
import {
  notRunLine,
  notRunNoCoverageLine,
  notRunSurvivors,
  refusedMarkLines,
} from "./not-run-survivors";
import type { NotRunSurvivors } from "./not-run-survivors";
import { type PermissionCanaryResult, permissionCanaryWarnings } from "./permission-canary";
import {
  PLATFORM_ARTIFACT_KILL_DIAGNOSIS,
  PLATFORM_FAILURE_TEXT_MECHANISMS,
  PLATFORM_KILL_MECHANISM_EXPLANATIONS,
  failureTextMechanisms,
} from "./platform-artifact-kills";
import { type FoldStatics, type FoldedReport, foldEvents } from "./report-fold";
import { writeReport } from "./report-save";
import { RESTRICTIVE_DEFAULT_DIAGNOSIS } from "./restrictive-default";
import type { CoverageAttribution } from "./selection";
import { identityKeyOf, isCarryDisabled, memberGroupNameOf, serializeKey } from "./selection";
import { STALE_PART_DIAGNOSIS } from "./stale-part-scan";
import type { BatchArtifact, MeasuredIn, MutantVerdict, RunnerKind } from "./store";
import {
  REQUEST_PAGE_ALSO_SENTENCE,
  REQUEST_PAGE_DIAGNOSIS,
  TESTPAGE_DIAGNOSIS,
  TESTPAGE_REFUSED_DIAGNOSIS,
} from "./testpage-unsupported";
import { TIER_SLOWDOWN_REASON_PREFIX } from "./tier-slowdown";
import {
  type Unjudged,
  type UnjudgedMismatch,
  unjudgedMismatchText,
  unjudgedWhy,
} from "./unjudged";
import { unreachedTableLine } from "./unreached-table";

export type { BatchArtifact };

/**
 * PR-144: on a row the recheck recovered. `withheldFailure` and `afterTest` are what the main pass
 * withheld (`withheldKillOf`). `killerGreenInMainBaseline` is whether the killing test passed in the main
 * pass's baseline; `false` means the recheck killed with a test the main pass never trusted.
 */
export interface IsolatedRecheck {
  readonly withheldFailure: string;
  readonly afterTest?: string;
  readonly killerGreenInMainBaseline: boolean;
}

/**
 * PR-537 (R1269 (b)): on a `killed` row the shaped-survivor recheck turned from `survived`: the main pass (v3 `auto`,
 * this codeunit on `test`) ran the codeunit's once-per-codeunit setup only for its first test; the recheck ran each of
 * its tests alone (`method`), as BC's path does, and one killed. `shapedCodeunits`: the shaped test codeunits among the
 * row's main-pass covering codeunits.
 */
export interface ShapedRecheckMark {
  readonly shapedCodeunits: readonly string[];
}

/**
 * PR-538 (R1273): this row's walk re-ran `tests` alone (one single call each, a fresh session) because each one's warm
 * replay showed a batch-only failure: it failed UNMUTATED at its position in the batched replay, so the batched failure
 * could be state an earlier method of the op left in the shared session. The row's verdict is the one the walk then
 * decided (the alone run's position-1 path: a kill is confirmed alone unmutated and reproduced).
 */
export interface AloneRecheckMark {
  /** `Codeunit.Method`, in walk order. */
  readonly tests: readonly string[];
}

/** PR-537: `SessionReport.shapedRecheck`, the shaped-survivor recheck's session figures. */
export interface ShapedRecheckSummary {
  /** The test app's shaped (A or B) test codeunits, by name. */
  readonly shapedCodeunits: readonly string[];
  /** Test files the shape parser could not classify (named, never read as unshaped). */
  readonly unparsed: readonly string[];
  /** Main-pass survivors with a shaped covering codeunit. */
  readonly targets: number;
  /** Of those, killed by the recheck. */
  readonly killed: number;
  /** The recheck's own `method` baseline: the targets' shaped codeunits' tests. */
  readonly baselineTests: number;
  readonly elapsedMs: number;
  /** Why it did not run (an explicit isolation, a stop, a failure); absent when it ran or had no target. */
  readonly skipped?: string;
  /**
   * PR-540: shaped codeunits `auto` already ran under `method` in the main pass, so not rechecked (the recheck's mode is
   * the one they ran under). Present when any.
   */
  readonly onMethod?: readonly string[];
  /** PR-540: survivors not rechecked because only `onMethod` codeunits covered them (not in `targets`). */
  readonly onMethodSurvivors?: number;
}

/**
 * Internal accumulation record produced while `runSession` walks batches and
 * mutants. `buildReport` folds a list of these into the public `SessionReport`.
 */
export interface SessionOutcome {
  readonly mutant: MutantManifestEntry;
  readonly verdict: MutantVerdict;
  readonly batchIndex: number;
  readonly killingTest?: string;
  /**
   * C02-06 decision 14: the killer's FULL identity (codeunit id and name, not just the bare
   * method name `killingTest` carries), set beside `killingTest` at every site that decides a
   * kill. Internal only: never copied onto `MutantOutcome` or any `RunEvent`, so `SessionReport`
   * and both generated schemas do not move. A `--resume` carried verdict has no ref and leaves
   * this absent, same as every other verdict that never confirmed a kill here.
   */
  readonly killingTestRef?: TestMethodRef;
  /**
   * C02-06 decision 13: under `requireEveryMethodGreen`, the requested methods that had no valid
   * green unmutated run, which is why this outcome is `error`. Structured data for `lethal verify`,
   * so it never parses `failureNote`. Internal only, like `killingTestRef`: set only by
   * `runNamedMutants`, which builds no report. PR-650: under `leaveOutInvalidBaseline` the mutant
   * may instead have RUN against its other methods, and these are the ones left out of that run.
   */
  readonly invalidBaseline?: readonly TestMethodRef[];
  /** PR-650: each `invalidBaseline` method as "<name> (<why>)", in the same order. Internal, as above. */
  readonly invalidBaselineWhy?: readonly string[];
  readonly failureNote?: string;
  /** R86 — see `MutantOutcome.killingTestFailure`. */
  readonly killingTestFailure?: string;
  /** R206 — see `MutantOutcome.killPosition`. */
  readonly killPosition?: number;
  /** GitHub #49 — see `MutantOutcome.stopEvidence`. */
  readonly stopEvidence?: StopEvidence;
  /** R577 — see `MutantOutcome.killReproduced`. */
  readonly killReproduced?: true;
  /** R577 — see `MutantOutcome.reproducedFailure`. */
  readonly reproducedFailure?: string;
  /**
   * Structural reason for an "error" verdict, set only at the two call
   * sites in orchestrator.ts that actually know it — see
   * `ERROR_CAUSE_INTERPRETATIONS` for what each value means to a reader.
   * Deliberately NOT derived from `failureNote` text: `failureNote` also
   * carries arbitrary backend-thrown text (e.g. the batch-deploy-failure
   * handler's `String(err)`), which could otherwise collide with a prefix
   * match.
   */
  readonly cause?: MutantErrorCause;
  /** PR-144: set by a `mutant-rechecked` event that recovered this row. See `IsolatedRecheck`. */
  readonly isolatedRecheck?: IsolatedRecheck;
  /** PR-537: set by a `mutant-shaped-rechecked` event that killed this former survivor. See `ShapedRecheckMark`. */
  readonly shapedRecheck?: ShapedRecheckMark;
  /** PR-538: set by a `mutant-alone-rechecked` event. See `AloneRecheckMark`. */
  readonly aloneRecheck?: AloneRecheckMark;
  /**
   * Summed duration of the test runs this mutant was scored by, in ms — the same value
   * `record()` already persists to `mutants.duration_ms`. 0 for a mutant nothing ran against
   * (`no-coverage`, known-survivor skip) and for a batch-wide failure that recorded outcomes
   * without executing them.
   *
   * Surfaced so the report can state what a run COST, not only what it found: extrapolating a
   * narrowed run (`--only`) to a whole project needs per-mutant cost separated from the fixed
   * deploy and baseline overhead, and that separation cannot be recovered from a wall-clock total.
   */
  readonly durationMs?: number;
  /** PR-599 (R1300): every call this mutant cost, by role (the `mutant-scored` event's `costMs`). */
  readonly costMs?: MutantCostMs;
  /** PR-671 §9: the mutant's prune (`mutant-scored`'s `prune`, plus its batch-end audit). */
  readonly prune?: MutantPrune;
  /**
   * Qualified names of the tests this mutant was actually RUN against. Absent when nothing ran it
   * (`no-coverage`, known-survivor skip, a batch-wide failure).
   *
   * The other half of an actionable survivor: knowing a mutant survived is only half a finding —
   * acting on it means knowing which tests already exercise that code and failed to notice, which
   * is where a new assertion belongs. Without it a consumer has to re-derive coverage selection
   * from outside, which no report reader can do.
   */
  readonly coveringTests?: readonly string[];
  /** R1583: see `MutantOutcome.unjudged`. Set by the fold only. */
  readonly unjudged?: Unjudged;
  /** Which attribution path placed `coveringTests` — see `MutantOutcome.coverageAttribution`. */
  readonly coverageAttribution?: CoverageAttribution;
  /** R1431: see `MutantOutcome.coveredByStart`. */
  readonly coveredByStart?: readonly string[];
  /** R1520: see `MutantOutcome.ranNothing`. */
  readonly ranNothing?: true;
  /** Whether any instrumented guard fired while this mutant ran — see
   *  `MutantOutcome.guardObserved`. Absent when nothing ran it, or on a backend that cannot
   *  attest (al-runner). */
  readonly guardObserved?: boolean;
  /** GH-24: see `MutantOutcome.guardReached`. The grain is read off `mutant.reachGrain`. */
  readonly guardReached?: boolean;
  /** GH-24: see `MutantOutcome.reachedBy`. Present exactly when `guardReached` is. */
  readonly reachedBy?: readonly string[];
  /** R1317: see `MutantOutcome.reachMeasuredInRun`. */
  readonly reachMeasuredInRun?: number;
  /** R1550: see `MutantOutcome.measuredIn`. */
  readonly measuredIn?: MeasuredIn;
  /** R54: this verdict was CARRIED from a prior run by `--resume`, not measured here — see
   *  `MutantOutcome.carried`. */
  readonly carried?: boolean;
  /**
   * Event-stream refactor (spec 2026-08-05 §A): for a CARRIED outcome only, the prior run's own
   * cost — sourced from `mutant-carried.priorDurationMs` (events.ts), which is the ONLY duration
   * field that event carries. `durationMs` above stays absent/0 for a carried outcome (this run
   * spent nothing on it), so the aggregate cost computation in `buildReport` can read `durationMs`
   * alone and structurally never see a carried cost — no filter required, R54 made unrepresentable
   * rather than guarded. This field exists purely so the per-mutant OUTPUT row can still show what
   * the verdict originally cost; `buildReport` reads it ONLY when `carried === true`.
   */
  readonly priorDurationMs?: number;
  /**
   * R69 Phase 2 Task 5 — which execution path produced this verdict (see `RunnerKind`, store.ts).
   * `undefined` means fenced: every call site that predates Task 6's client-services routing, and
   * every verdict recorded before this field existed. `buildReport` is where that reading happens
   * — see `MutantOutcome.runner`, which is never left ambiguous the way this input field is.
   */
  readonly runner?: RunnerKind;
}

/**
 * A file `generateMutationSet` (orchestrator.ts) dropped because no object it declares can carry
 * the injected `var MutationSelector: Codeunit "Mutation Selector";` guard (`CARRIER_KINDS` in
 * @lethal/schemata lists the kinds that can; a query cannot, an xmlport can since R924). See
 * `SessionReport.notInstrumented`.
 */
export interface NotInstrumentedFile {
  readonly file: string;
  /** Object kind(s) this file declares, e.g. `"page_declaration"` — from `describeObjectKinds`. */
  readonly kinds: string;
  /** Mutation sites the tier-1 operators found here, none of which could ever run. */
  readonly sites: number;
}

/**
 * R144: a file holding sites an operator matched that are NOT inside executable AL, and which
 * LethAL therefore refuses to mutate at all. See `SessionReport.declarativeSites`.
 *
 * SIBLING of `NotInstrumentedFile`, and the distinction is the whole point: that one says "this
 * FILE cannot carry the mechanism", this one says "this SITE cannot". A file can appear in both
 * lists, in neither, or in one alone.
 */
export interface DeclarativeSiteFile {
  readonly file: string;
  /** Object kind(s) this file declares, e.g. `"page_declaration"` — from `describeObjectKinds`. */
  readonly kinds: string;
  /**
   * Specs dropped here, counted per SPEC rather than per source position: two operators claiming
   * the same declarative property count twice, the same way `MutationSetResult.excludedByOperator`
   * counts. The figure R135 recorded for a partner project (154 across 47 files) is a spec
   * count too, so the two are comparable.
   */
  readonly sites: number;
}

/**
 * Bumped whenever a field is renamed, removed, or changes meaning, and whenever a field is added as
 * REQUIRED. A machine-consumed contract with no version breaks silently the first time it changes,
 * and the consumer has no way to notice.
 *
 * **R157 narrowed this rule, which used to read "additive fields do not require a bump".** That is
 * true for a READER — a consumer that does not know a field is unaffected by it — and false for a
 * VALIDATOR. `declarativeSites` and `preprocessorSymbols` were both added as required while this
 * number stayed 2, so `docs/campaign/2026-08-08-r85-swap-population/rung2.report.json` is a genuine
 * v2 report that the published v2 schema REJECTS, and a consumer validating an archive meets that
 * as a false rejection with the schema looking like the thing at fault.
 *
 * So: an added OPTIONAL field is still free. An added REQUIRED field is a new shape and bumps.
 * The rule is enforced rather than remembered — `packages/runner/tests/schemas.test.ts` pins the
 * root `required` set of every published schema, so adding a required field reddens a test that
 * names this decision instead of shipping a second shape under one number.
 *
 * The existing v2 drift is NOT retroactively fixed by a bump to 3: that would relabel reports
 * already written and archived as v2, which is a worse lie than the one it corrects. v2 is recorded
 * as having two shapes, the schema describes the one this build writes, and the rule applies from
 * here.
 *
 * R188: the next bump also removes `notInstrumented` and `declarativeSites` and makes `excludedSites` required (a test holds this).
 */
export const REPORT_SCHEMA_VERSION = 3;

/**
 * R231, and why the version above is 3. Mutant ids restart at `M0001` in every batch
 * (`assignMutantIds`), so on a multi-batch run a bare `mutantCode` does not name one mutant. v2's
 * run-level lists (`platformArtifactKills`, `assertionScreen`, `unplaceableMutants`,
 * `likelyEquivalentSurvivors`) held bare codes, so a reader could join one batch's fact to another
 * batch's row. v3 writes each entry as this token, and the `readerMarkedEquivalent` entries carry
 * `batchIndex` beside `mutantCode`. Every list element changed MEANING, so the version bumped.
 *
 * It is the exact id `lethal verify --survivors` parses, so a list entry can be pasted into verify.
 * `survivorsByProcedure[].survivorCodes` is the one list left bare: see `SurvivorGroup`.
 */
export function mutantRef(batchIndex: number, mutantCode: string): string {
  return `${batchIndex}/${mutantCode}`;
}

/** R231: a run-level list's entries, as `mutantRef` ids sorted by batch then code. */
function refsOf(rows: readonly MutantOutcome[]): string[] {
  return [...rows].sort(byBatchThenCode).map((m) => mutantRef(m.batchIndex, m.mutantCode));
}

/** R231: the order every batch-qualified list is written in, batch first, then code. */
function byBatchThenCode(
  a: { readonly batchIndex: number; readonly mutantCode: string },
  b: { readonly batchIndex: number; readonly mutantCode: string },
): number {
  return a.batchIndex - b.batchIndex || a.mutantCode.localeCompare(b.mutantCode);
}

/**
 * The closed set of reasons `buildReport` can attach to a run — see the 11 `caveats.push(...)`
 * call sites below, which are the only producers. A free `string[]` let a typo silently never
 * match a consumer's check; this union turns that into a compile error at the push site instead.
 */
export type Caveat =
  | "baseline-red"
  | "narrowed"
  | "operator-narrowed"
  | "line-narrowed"
  | "tests-narrowed"
  | "uninstrumentable-files"
  | "files-refused"
  | "stale-test-app"
  | "tests-permission-refused"
  | "tests-testpage-unsupported"
  | "tests-testpage-refused"
  | "tests-stale-part-refused"
  | "tests-restrictive-default-at-risk"
  | "session-kind-mismatch"
  | "runner-disagreement"
  | "stop-hung-sessions"
  | "stop-answer-400"
  | "resumed"
  | "resume-baseline-drift"
  | "untargeted-triggers"
  | "attribution-unplaceable"
  | "platform-artifact-kills"
  | "kills-without-assertion"
  | "declarative-sites-dropped"
  | "all-errors"
  | "some-errors"
  | "session-warm"
  | "preproc-files-refused"
  | "tests-compiled-out"
  | "test-symbols-unverified"
  | "project-symlink-skipped"
  | "run-timings-void"
  // PR-658 (R1336): the freeze watch saw a task freeze of 150 ms or more during the run.
  | "run-froze"
  | "baseline-test-stopped"
  | "al-runner-v3-serve-default-fallback"
  | "al-runner-v3-serve-default-fallback-warmup"
  | "al-runner-v3-coverage-off"
  | "al-runner-v3-measure-mode"
  | "time-budget-reached"
  | "nondebuggable-no-coverage"
  | "withheld-kills"
  // PR-144: the recheck recovered at least one withheld kill.
  | "isolated-recheck-kills"
  | "recheck-budget-exhausted"
  // PR-537: the shaped-survivor recheck turned at least one survivor into a kill.
  | "shaped-recheck-kills"
  // PR-538: at least one row's walk re-ran a batch-only failure alone.
  | "alone-recheck-verdicts"
  // R1131: at least one row was not scored because its start WorkDate moved from the batch's baseline.
  | "workdate-changed"
  // PR-381 (R1197), PR-387: survivors in an al-runner-v3 or bcdev run with tests not run at baseline.
  | "survivors-beside-unrun-tests"
  // PR-456 (R1229): a survivor was carried across a server restart that lost the database.
  | "resumed-across-restart"
  // PR-472: `--no-kill-ledger` in a run made before R1412, when the ledger was the default. New runs never raise it.
  | "kill-ledger-off"
  // R1412: `--kill-ledger` was on (bcdev only).
  | "kill-ledger-on"
  // PR-479: a bcdev-client run with coverage OFF, and no other: a survivor may be a mutant no test reached.
  | "client-no-coverage"
  // PR-511: every report of a bcdev-client run, coverage on or off: the mode's open risks.
  | "client-mode-risks"
  // PR-511 (amendment 4 item 2): the coverage settings could not be put back after the run. From the warning itself.
  | "client-suite-restore-failed"
  // PR-671 §5: a prune audit disagreed this run (from the `prune-audit-mismatch` event, bucket empty or not).
  | "prune-audit-mismatch"
  // PR-671 §9: some walk stopped at c(r), so its survivor rests on a sampled audit (residual risk A).
  | "bc-reach-prune-sampled"
  // R584: the target's `app.json` names a `runtime` below 17.0. From the warning itself: no field.
  | "runtime-untested"
  // R1583: LethAL has a bug in what it says about the survivors a test without a verdict could have killed.
  | "unjudged-mismatch"
  // R1587: a recheck this report should hold has not ended. From `recheckUnfinished`.
  | "recheck-unfinished"
  // R1590: al-runner ran .NET with the version of the nearest known BC build, and a baseline pass is flagged or that is not known.
  | "nearest-dotnet-version";

/** R1587: what a report still lacks from the rechecks after the main pass. */
export interface RecheckUnfinished {
  /** Withheld kills that read `error` and that no recheck has answered for. */
  readonly withheld: number;
  /** Survivors of a test codeunit whose tests can depend on each other, not yet run again on their own. */
  readonly shaped: number;
  /** What ended the rechecks. Absent: this is the report saved before them, which the final one replaces. */
  readonly stoppedBy?: string;
}

/**
 * R403 phase C: one test the arm filter dealt with, as `SessionReport.excludedTests` lists it.
 * `test` is `Codeunit.method` (the name every other test list in the report uses), `file` is
 * relative to the test dir.
 */
export interface ExcludedTestRecord {
  readonly test: string;
  readonly file: string;
  /** R745: `exclude-test` = left out by `--exclude-test`, never run; raises `tests-narrowed`. */
  /** PR-212 (R1113): `company-write` = a BC run left it out by default because it writes the Company table; same effect. */
  readonly reason: "compiled-out" | "preproc-undecided-kept" | "exclude-test" | "company-write";
}

/** PR-583 (R1292): one `--bcdev-warm-up` throwaway, as `SessionReport.baselineWarmUps` lists it. */
export interface BaselineWarmUpRecord {
  readonly batchIndex: number;
  /** Qualified `Codeunit.Method`. */
  readonly test: string;
  readonly outcome: TestOutcome;
  readonly durationMs: number;
  readonly failureMessage?: string;
  /** Its answer was a lease loss or in-flight-unknown, which stopped the session as a baseline test's would. */
  readonly stopped?: true;
  /** LethAL's own stop ended it on the server (R658's `stopState`), before the counted baseline began. */
  readonly stoppedByUs?: true;
}

/**
 * PR-595 (R1298): a resumed run whose baseline graded a test differently from an earlier run whose verdicts this report
 * carries, or could not compare. Folded from the `resume-baseline-drift` events, one per batch that drifted.
 */
export interface ResumeBaselineDrift {
  /** Each flipped test per batch: its grade now and in every earlier run that graded it, newest first. */
  readonly tests: readonly {
    readonly batchIndex: number;
    /** Qualified `Codeunit.Method`. */
    readonly test: string;
    readonly now: "green" | "not-green";
    readonly earlier: readonly { readonly runId: number; readonly grade: "green" | "not-green" }[];
  }[];
  /** Mutant codes that depend on a test turned red (R1298: `driftTouched`), sorted. */
  readonly mutants: readonly string[];
  /** Tests that turned red whose earlier green coverage no run stored: their mutants are not in `mutants`. */
  readonly coverageUnknown: readonly string[];
  /** Earlier runs with no stored baseline for a batch's tree: compared as unknown, never as unchanged. */
  readonly unknownRuns: readonly number[];
  /** The resume chain reached a resumed run stored before PR-595, so the runs before it were not compared. */
  readonly chainCut: boolean;
}

/**
 * What each `Caveat` MEANS for a reader, and — where the roadmap entry that filed it recorded one
 * — what a reader must do before trusting the numbers around it. Co-located with `Caveat` itself
 * for the same reason `ATTRIBUTION_INTERPRETATIONS` sits next to `CoverageAttribution`
 * (selection.ts): whoever adds or edits a `caveats.push(...)` call below is looking at the same
 * file that states what the pushed value means, so the two cannot drift into two accounts of one
 * fact. Promoted from the doc comments already attached to each caveat's push site and its related
 * field below — see `Interpretation` (interpretation.ts) for the shape.
 *
 * WHAT CO-LOCATION BUYS, AND WHAT IT DOES NOT. It buys KEYING: an interpretation cannot exist
 * without a machine value to hang on, cannot drift from that value's own definition, and cannot
 * ship without a `basis` that resolves against `ROADMAP.md` (interpretation.test.ts). `lethal
 * explain` then emits these constants BY REFERENCE and a path pin refuses any other field
 * (explain.ts) — so free-floating prose cannot reach a consumer.
 *
 * It does NOT police what the prose SAYS. Target-prescriptive advice — "these deserve attention
 * first", "consider covering this line" — added to a `meaning` below ships green through every one
 * of those mechanisms, and was measured doing so. The rule that an interpretation states what is
 * proven about the target and never what test to write (see explain.ts's "THE LINE") is a human
 * judgement at review time, enforced by whoever reviews an edit to this constant. Nothing here
 * checks it, and a reader should not believe otherwise.
 */
export const CAVEAT_INTERPRETATIONS: Record<Caveat, Interpretation> = {
  "baseline-red": {
    meaning:
      "The baseline was not green: some tests failed or errored before any mutant ran, or were " +
      "refused before sending because they have a reachable call that may open a TestPage (see " +
      "tests-testpage-refused). Consequence (R55): baseline-red dropped those tests from the " +
      "green set. With coverage on, a mutant that only they cover is not judged: it reads `error`, or " +
      "`no-coverage` when al-runner refused them or nothing shows what they reach. With coverage off " +
      "it runs against the green tests and can read `survived`. Resolve this before reading survivors.",
    entailedNegative:
      "Does not mean the score is merely lower than it should be — it means some mutants could " +
      "not be scored at all.",
    basis: "R55",
  },
  narrowed: {
    meaning:
      "The run was scoped by `--only` (or `--exclude`, or `--confirm-from`, which deploys only the " +
      "mutants a v3 report selected: see `confirm`; or `--hybrid-from`, whose report holds only the rows BC " +
      "measured: see `hybrid`; or `--changed-tests`, which measures what the changed tests decide and has no score: " +
      "see `changedTests`). `mutationScore` covers what was RUN, and a narrowed " +
      "run's score describes the chosen slice, not the project.",
    entailedNegative:
      "`only` selects which mutants run and cannot itself change a verdict — unlike " +
      "`tests-narrowed`, which selects which tests run and can.",
    basis: "R41",
  },
  "operator-narrowed": {
    meaning:
      "The run was scoped by `--operator`, `--exclude-operator` or `--profile slim`. `mutationScore` covers the operators in `operators` ONLY, and " +
      "an operator-scoped score describes how the suite handles that kind of change, not the " +
      "project.",
    entailedNegative:
      "`operator` selects which mutants run and cannot itself change a verdict: the filter is " +
      "applied AFTER per-file dedup, so every mutant it deploys is one an unfiltered run would " +
      "have deployed too. It is separate from `narrowed` (`--only`) because the two narrow " +
      "different axes and a reader must be able to tell which one produced the number.",
    basis: "R127",
  },
  "line-narrowed": {
    meaning:
      "The run was scoped by `--lines` or `--changed-since`. `mutationScore` covers mutants whose " +
      "span touches the given lines ONLY, and describes how the suite handles those lines (a " +
      "pull request's changes, typically), not the project. Changed TESTS are not measured, and survivors on " +
      "other lines were not looked for. `lines.changedSince.changedTestFiles` lists the test project's changed " +
      "`.al` files; absent means that nobody checked, never that none changed (R1525).",
    entailedNegative:
      "The line filter selects which mutants run and cannot itself change a verdict: it is " +
      "applied AFTER per-file dedup, so every mutant it deploys is one an unfiltered run would " +
      "have deployed too. A mutant whose span covers both a given line and other lines is kept.",
    basis: "R227",
  },
  "tests-narrowed": {
    meaning:
      "Some tests were left out: by `--tests-only` (whole test files), by `--exclude-test` (single " +
      "methods, in `excludedTests` with reason `exclude-test`), or by LethAL itself with no flag " +
      "given: a bcdev run leaves out the tests that write the Company table (reason `company-write`; " +
      "`--keep-company-tests` runs them). That CAN change a verdict: a mutant whose killing test was " +
      "left out is reported `survived` or `no-coverage`, or, when a left-out Company test names its " +
      "object and no other test covers it, `error` (`left-out-test-reach`).",
    entailedNegative:
      "Leaving out tests can manufacture a survivor; unlike `narrowed` (`--only`), " +
      "which selects which mutants run and cannot change a verdict.",
    basis: "R45",
  },
  "uninstrumentable-files": {
    meaning:
      "Some files were never instrumented because no object they declare can carry the " +
      "selector-var guard (R5; `CARRIER_KINDS` lists the kinds that can, so a query cannot). " +
      "`mutationScore` is computed ONLY over instrumented sites, so `reliability` is " +
      "`narrowed` when such a file holds sites (R399).",
    entailedNegative:
      "A project whose skipped files hold a large share of its code can otherwise read as a " +
      "confident, near-complete score while most of the project was never measured at all.",
    basis: "R5",
  },
  "files-refused": {
    meaning:
      "Some files were refused whole at instrumentation (R307): a rule the instrumenter could not " +
      "satisfy for that file, named in `excludedSites` with reason `instrumentation-refused`. The " +
      "file ran unmutated, so `mutationScore` is computed WITHOUT its sites.",
    entailedNegative:
      "Does not mean the other files are unreliable: each file is refused or kept on its own, " +
      "and a kept file's verdicts are unaffected by a refused neighbour.",
    basis: "R307",
  },
  "stale-test-app": {
    meaning:
      "The server returned no result for tests the source declares, meaning the published test " +
      "app does not contain them: what is deployed is older than the source being measured.",
    entailedNegative:
      "Does not mean mutation scoring is broken: the baseline going red and mutants falling to " +
      "`no-coverage` is a symptom of a stale deploy, not a scoring defect. Publishing the test " +
      "app is the user's own workflow — LethAL can only name the mismatch, not fix it.",
    basis: "R31",
  },
  "tests-permission-refused": {
    meaning:
      "BC's permission system refused these tests, which is neither flakiness nor an " +
      "unsupported test type: the test codeunit most likely omits `TestPermissions = Disabled`, " +
      "and AL's Restrictive default strips a test body of write permission on its own app's " +
      "tables. Declare `TestPermissions = Disabled;` on the test codeunit and re-run.",
    entailedNegative:
      "Distinct from `baseline-red`: that one says the measurement is degraded; this one says " +
      "the degradation has a known, one-line cause in the target's own source.",
    basis: "R35",
  },
  "tests-testpage-unsupported": {
    // TESTPAGE_DIAGNOSIS (testpage-unsupported.ts) is itself already the shared explanation
    // between the session-level report and the per-mutant note "so the two state the same thing
    // rather than drifting into two accounts of one fact" — reusing the constant here, rather
    // than copying its text, extends that same guarantee to this interpretation.
    meaning: TESTPAGE_DIAGNOSIS,
    entailedNegative:
      "Distinct from `baseline-red` AND from `tests-permission-refused`. The first says the " +
      "measurement is degraded; the second says the degradation has a one-line fix in the " +
      "user's own source. This one says the degradation has NO target-side fix at all — these " +
      "tests cannot run on this execution path.",
    basis: "R69",
  },
  "tests-testpage-refused": {
    meaning: TESTPAGE_REFUSED_DIAGNOSIS,
    entailedNegative:
      "Distinct from `tests-testpage-unsupported`: that one is BC's own refusal of a test LethAL " +
      "sent; this one is LethAL's static decision from the test source, and the test never reached " +
      "BC. It does not say the test is wrong, nor that it would open a page on this path.",
    basis: "R236",
  },
  "tests-stale-part-refused": {
    meaning:
      "N test(s) were not scored on al-runner: each reads a page part after editing a field of the host page, and al-runner may show the part's old rows (#11038), which can kill a mutant BC would not. Mutants they alone cover are reported without them.",
    entailedNegative:
      "LethAL's static decision from the test source, on al-runner only: the test's result was never read (it may still " +
      "have executed inside its codeunit's run). It does not say " +
      "the test is wrong, nor that the host field's validate writes the part's table (the rule is wider than the shape " +
      "and does not resolve that). Distinct from `tests-testpage-refused`.",
    basis: "R1486",
  },
  "tests-restrictive-default-at-risk": {
    meaning: RESTRICTIVE_DEFAULT_DIAGNOSIS,
    entailedNegative:
      "Does NOT change a verdict, a count or `mutationScore`: the labelled kills and survivors " +
      "stay as al-runner scored them. Nor does it say they are wrong: a `firm` test writes with " +
      "Insert or Modify, refused on BC whatever the table holds, but an `uncertain-*` test is " +
      "refused only when the table it touches holds rows, which a parse cannot see. The scan is " +
      "by parse: branches are not distinguished, and an access or a lowering inside another " +
      "codeunit is not seen, so a label can be wrong both ways and absence does not clear a run.",
    basis: "R1048",
  },
  "session-kind-mismatch": {
    meaning:
      "This run's backend runs its tests in a different session kind than the one `ciSessionKind` says your CI uses (a client " +
      "session, GuiAllowed true, or a headless one, GuiAllowed false), and `sessionKindSensitiveTests` lists tests that can " +
      "give a different result in the other kind: a test that binds HandlerFunctions, one the TestPage scan refuses " +
      "(al-runner-v3 only), or one the scan could not read (al-runner-v3 only). bcdev runs headless; bcdev-client runs a client; " +
      "al-runner-v3 runs a client unless alRunnerV3.noClient is true.",
    entailedNegative:
      "Does NOT change a verdict, a count or `mutationScore`, and does not say a listed test differs: it says it can. A test " +
      "that differs in a way the scan cannot see (an unhandled Confirm in app code) is not listed, so absence does not clear a run.",
    basis: "R1168",
  },
  "runner-disagreement": {
    meaning:
      "Tests that PASSED on the bc-dev-mcp hub (they were in the green set) and then FAILED, " +
      "unmutated, on the fenced runner that produces every verdict. NOT a wrong-verdict " +
      "warning: the mutants these tests cover are already `error cause=unstable`, because a " +
      "kill requires the unmutated fenced confirmation to PASS.",
    entailedNegative:
      "One confirmation cannot separate a deterministic disagreement from a genuinely flaky " +
      "test — this caveat names the CAUSE so the reader stops debugging flakiness, it does not " +
      "mean any verdict is wrong. Distinct from `baseline-red` and `tests-permission-refused`, " +
      "which describe the user's own tests: this describes LethAL measuring the green set on a " +
      "different session type from the verdicts — a property of the CONFIGURATION, fixed by " +
      "changing it.",
    basis: "R59",
  },
  "stop-hung-sessions": {
    meaning:
      "A `timeout-killed` verdict scored through `--stop-hung-sessions` rests on LethAL's own " +
      "stop of the session being confirmed and on the answer BC gave the held request (BC's 408 " +
      "naming the stop, or on BC 29 the exact 400, see `stop-answer-400`) — NOT on a failing " +
      "assertion, and not on any attestation. The run cannot even say whether an instrumented " +
      "site executed.",
    entailedNegative:
      "This verdict is evidentially weaker than every other kill, and it is permanent: " +
      "`timeout-killed` is carryable by `--resume`.",
    basis: "R53",
  },
  "stop-answer-400": {
    meaning:
      "At least one `timeout-killed` verdict ended in BC's HTTP 400 \"begin transaction world " +
      'not called" (row field `stopEvidence`: `begin-transaction-world`), not in the 408 that ' +
      "names the stop. BC did not name the stop. The verdict rests on LethAL's own stop being " +
      "confirmed plus that exact 400 arriving on the held request. Evidence limit: measured on " +
      "6 of 6 hangs on one BC 29 build (29.0.54011.57673; the issue's server was .57293), in 4 " +
      "runs with no stop the text never appeared, and BC's own session list was not read.",
    entailedNegative:
      "A BC build that uses this text for some other failure after a confirmed stop of ours " +
      "would score wrongly. Weaker than the 408 form, and permanent: `--resume` carries it. " +
      "Read together with `stop-hung-sessions`.",
    basis: "R833",
  },
  resumed: {
    meaning:
      "This run was assembled with `--resume`. The verdicts carried are real measurements " +
      "taken over the same source (identity-matched) and the same scope (fingerprint-matched) " +
      "— a composite of two sessions. Every batch was deployed again, also one whose verdicts were all carried (not one that holds only " +
      "stranded mutants the resume skips); a batch whose instrumented " +
      "source and test app hash the same as a prior run's may have had that run's BASELINE " +
      "reused rather than re-run, and the run's `resume-baseline-reused` warnings name which " +
      "(R192). A carried survivor was run, where it was scored, against every test that covers " +
      "it in this run (R646).",
    entailedNegative:
      "Not a reliability downgrade the way `baseline-red` is — calling a resumed run " +
      "'degraded' would put an honest resume in the same bucket as a red baseline. What a " +
      "reused baseline does NOT re-establish is the environment's DATA: a test that was green " +
      "then and would be red now is not re-detected, which is the same exposure every run has " +
      "between its baseline and its last mutant.",
    basis: "R47",
  },
  "resume-baseline-drift": {
    meaning:
      "At least one baseline test was green in an earlier run whose verdicts this report carries and was " +
      "red in this resumed run, and mutants depend on it. A resume refuses this by default; whoever ran it " +
      "accepted it with `--accept-baseline-drift`. The test counted for some rows and not for others, so " +
      "the report rests on two different baselines. `resumeBaselineDrift` names each test, its grade per " +
      "run, and the mutants that depend on it.",
    entailedNegative:
      "A listed mutant's verdict is not comparable with another run's until the test is graded the same " +
      "way in both: a calendar-dependent test that passed yesterday and fails today moves every mutant " +
      "only it covers (to `error` or `no-coverage`, with coverage on), and that move is the environment's, not the code's. Re-run the " +
      "listed mutants in one session, or read them with this caveat. A test in `coverageUnknown` has " +
      "mutants this list cannot name.",
    basis: "R1298",
  },
  "untargeted-triggers": {
    meaning:
      "Some TABLE trigger mutants took `coverageFilter`'s FALLBACK 2 — coverage placed them " +
      "nowhere at all, so every green test counts as covering them.",
    entailedNegative:
      "NOT a defect on its own: a genuinely unreachable-by-coverage trigger SHOULD run " +
      "everything rather than be dropped as `no-coverage`. It is a number to pin, and a rise " +
      "in it is the thing to explain.",
    basis: "R29",
  },
  "attribution-unplaceable": {
    meaning:
      "Some mutants are counted in `no-coverage` because coverage saw their object execute a " +
      "member it could NOT NAME, and LethAL declined to guess whether that member was theirs. " +
      "`unplaceableCount` is how many.",
    entailedNegative:
      "NOT a statement about the test suite, and the single most important thing not to read it " +
      "as one: plain `no-coverage` says 'your tests do not reach this code', and for these it " +
      "says 'LethAL could not tell'. Measured downstream at 223 of 2058 mutants across 17 " +
      "reports before this caveat existed, where it was reported as the suite's own gap. It is " +
      "also not a wrong verdict: excluding them from the score is still honest, because we do " +
      'not know. Re-run with coverage off to score them (bcdev: "coverageMode": "none"; ' +
      'al-runner-v3: "alRunnerV3": {"coverage": "none"}).',
    basis: "R175",
  },
  "platform-artifact-kills": {
    meaning: PLATFORM_ARTIFACT_KILL_DIAGNOSIS,
    entailedNegative:
      "Does NOT mean those verdicts are wrong, and does not change one: they stay `killed` and " +
      "they stay in `mutationScore`. Nor does its absence mean every other kill was earned by an " +
      "assertion: only a few operators tag sites (`remove-commit`, `swap-modify-flag`, " +
      "`flip-boolean-literal`), and the one failure-text mechanism (`linux-rdlc-stub`, any " +
      "operator) knows one message of BC for Linux.",
    basis: "R72",
  },
  "kills-without-assertion": {
    meaning: ASSERTION_SCREEN_DIAGNOSIS,
    entailedNegative:
      "Does NOT mean those kills are false, and does not change one. On the only corpus this rule " +
      "has been scored against it flagged 23 of 73 kills at 26.1% precision — so most flagged " +
      "kills were real. Read `assertionScreen.discrimination` before reading the count at all: on " +
      "a suite that raises via bare `Error(...)` the rule flags everything and separates nothing.",
    basis: "R121",
  },
  "declarative-sites-dropped": {
    meaning:
      "An operator matched code-shaped text inside a DECLARATIVE AL surface — a page or report " +
      "property whose value is an expression — and LethAL dropped it rather than mutating it. " +
      "There is no statement to wrap, and R135 ruled (2026-08-14, measured) that LethAL does not " +
      "mutate declarative surfaces: the second deployment path that would cost roughly 163x per " +
      "mutant on the one real project measured. `declarativeSites.files` names where they are.",
    entailedNegative:
      "These are NOT mutants that survived, NOT mutants recorded no-coverage, and NOT a gap in " +
      "the operator set — they never became mutants at all and are absent from every count in " +
      "this report, `mutationScore` included. Nor does the number say how much risk hides there: " +
      "it counts specs operators happened to claim, which is not the same as sites worth mutating.",
    basis: "R144",
  },
  "all-errors": {
    meaning:
      "Every mutant this run recorded is an `error`: the run measured NOTHING. `mutationScore` is " +
      "null, `counts.errors` equals the recorded total, and `reliability` is degraded on that " +
      "ground alone. The cause is in each mutant's `failureNote` (measured 2026-09-02: an " +
      "instrumented artifact `alc` refused, so all 155 mutants errored, and the run exited 0 with " +
      "a `narrowed` validity and no word about it). The process exits 4 for this.",
    entailedNegative:
      "Not a statement about the target's tests in either direction. No mutant was executed, so " +
      "there is no survivor to act on and no kill to credit; the only actionable item is the " +
      "failure note.",
    basis: "R190",
  },
  "some-errors": {
    meaning:
      "At least one mutant this run recorded is an `error`, and at least one is not. An `error` mutant " +
      "is in neither part of `mutationScore` ((killed + timeoutKilled) / (killed + timeoutKilled + " +
      "survived)), so the score can read higher OR lower than it would had those mutants run: a " +
      "survivor among them would have lowered it (6 killed, 1 survived, 1 error is 6/7 = 85.7%, " +
      "and 6/8 = 75.0% had the error survived), a kill would have raised it (7/8 = 87.5%). " +
      "`counts.errors` is how many; it includes the " +
      "`deadline-exceeded` and `unstable` rows. The cause of each is in its `failureNote` " +
      "(measured 2026-11-06, R841: an `#if` shape that splits a statement gives an artifact alc " +
      "refuses for one mutant, which isolation drops by name and the rest are scored). The " +
      "console states the range the score could read had they run.",
    entailedNegative:
      "Not a statement about the target's tests, and not a wrong verdict: the mutants that ran " +
      "were measured. It does not say the errored mutants would have survived, only that the " +
      "score does not cover them. It does not change `reliability` or the exit code.",
    basis: "R844",
  },
  "session-warm": {
    meaning:
      "At least one grouped call (`RunMutantMany`) ran in this session, so a mutant's covering " +
      "tests ran back to back in ONE server session, and a kill is: the test fails (or exceeds its " +
      "budget) with the mutant active, in a session that was fresh at the call's start, where the " +
      "same ordered prefix of tests passes (and completes inside budget) without it in another " +
      "fresh session. That is the context the target's own CI runs in and the product runs in " +
      "(a warm `SingleInstance` cache, say); the older cold-per-test context was an accident of " +
      "one session per request. A kill with `killPosition > 1` was measured warm and confirmed by " +
      "replaying its prefix unmutated; `warmKills` counts them. A kill with `killPosition` 1 ran " +
      "first in a session the server reported fresh (`testRunsBefore` 0), which is asserted per " +
      "call and recorded as `session-reused` when it fails, never as a kill. A kill without " +
      "`killPosition` predates the field (carried by `--resume`). Under `--resume` two mutants " +
      "can have been ordered by different kill ledgers, so positions compare within one scoring.",
    entailedNegative:
      "A test that fails only COLD (passes warm) hides a kill here and is reported `survived`: the " +
      "accepted direction, never a manufactured kill. `--no-group-runs` scores every test cold, " +
      "at the pre-R198 cost. A 408 (a timeout) carries no session keys, so a `timeout-killed` at " +
      "position 1 is not asserted fresh by the guard; one at position > 1 is, through its replay.",
    basis: "R206",
  },
  "preproc-files-refused": {
    meaning:
      "At least one file holds a preprocessor directive LethAL cannot evaluate exactly as alc " +
      "does, so NO mutant was generated anywhere in that file. It is still compiled and " +
      "published unchanged. `excludedSites.files` names each such file with the reason " +
      "`preproc-undecided` and a reason code; `mutationScore` is computed only over the other files, " +
      "so `reliability` is `narrowed` when such a file holds sites (R399).",
    entailedNegative:
      "Not a gap in the target's tests and not a failed run: the refused files were never " +
      "measured, in either direction. A refused file can have 0 sites, so count its rows, not " +
      "its `sites`.",
    basis: "R214",
  },
  "tests-compiled-out": {
    meaning:
      "At least one test in the test source sits in a `#if` arm that the test app's build symbols " +
      "do not compile, so it was NOT run. `excludedTests` names each one. The build symbols are " +
      "DERIVED (see `testBuildSymbols`), not read from the built test app, except where bcdev " +
      "checked them against the published package.",
    entailedNegative:
      "Not a failed test and not a gap in the suite: a test that is not compiled does not exist in " +
      "that build. A mutant only such a test would have killed reads `no-coverage` or `survived`.",
    basis: "R403",
  },
  "test-symbols-unverified": {
    meaning:
      "bcdev had no compiled test package to read, and at least one test file has a `#if` around a " +
      "`[Test]`. Every test in those files was kept and sent, as before, because the build symbols " +
      "the test app was built with could not be checked. `testSymbolsUnverifiedFiles` names the " +
      "files. A test the published build does not contain fails the baseline there.",
    entailedNegative:
      "Does not mean any test was dropped, and does not mean the symbols are wrong: they were " +
      "simply not verified against the built app.",
    basis: "R403",
  },
  "project-symlink-skipped": {
    meaning:
      "A walk of a folder LethAL built or reads as a cache found a link (symlink or junction) and " +
      "skipped it rather than following it. The target and test folders refuse links before the " +
      "run starts, so this is a tripwire that should never fire: the `project-symlink-skipped` " +
      "warning names the folder and the links. A skipped `.al` file there was not hashed, indexed " +
      "or read, while alc and al-runner may have compiled it.",
    entailedNegative:
      "Does not mean the target or test project holds a link: those refuse by name instead.",
    basis: "R631",
  },
  "run-timings-void": {
    meaning:
      "This run MAY have spanned a suspend of the machine it ran on: the host's suspend log (the file LETHAL_SLEEP_LOG " +
      "names) shows one, or cannot vouch for the run (a writer gap, a lost start, an unreadable log), or LethAL's own " +
      "clock saw one, or its freeze watch saw a task freeze or cannot vouch (PR-658). The `run-timings-void` warning says " +
      "which. Every timed reading of this run is VOID: its wall time, per-mutant and " +
      "per-phase figures, and any speed comparison made from it. Re-run it before quoting a time.",
    entailedNegative:
      "Does not mean any verdict is wrong because of a sleep: LethAL's deadlines are monotonic, so a sleep cannot turn a " +
      "pass into a timeout (PR-264). A task freeze can: when the run also carries `run-froze`, read that caveat. Does not " +
      "mean the run was cut short.",
    basis: "R1154",
  },
  "run-froze": {
    meaning:
      "LethAL's freeze watch (a timer on its own thread, PR-658) fired at least 150 ms late during this run: LethAL's " +
      "threads were stalled while the monotonic clock kept running, as a failed suspend attempt does (CPU throttling of " +
      "the process looks the same; the watch cannot tell which). The `run-froze` warning " +
      "gives the count, the largest freeze and when. Durations and deadlines include the freezes, so a test can run past " +
      "its deadline because of the host: a `timeout-killed` verdict in this run may come from the host, not the mutant. " +
      "Re-run those mutants before trusting them. Every timed reading of this run is void too.",
    entailedNegative:
      "Does not mean any verdict other than `timeout-killed` is in doubt: a freeze delays a test, it does not change " +
      "what the test asserts. Does not mean a freeze shorter than about 150 ms did not happen: the watch cannot tell those " +
      "from load. Never moves a verdict.",
    basis: "R1336",
  },
  "baseline-test-stopped": {
    meaning:
      "One or more baseline tests ran past `--baseline-timeout-ms` with no mutant active, and " +
      "LethAL stopped each one on the server (BC answered the held request with its 408, or on " +
      "BC 29 with the exact 400 after our confirmed stop, or the op was already tombstoned by " +
      "that stop). They are `timeout`, " +
      "not green, so they cover no mutant: a mutant covered only by them reads `no-coverage` " +
      "(see baseline-red). The server was left clean. LethAL stops such a test whether or not " +
      "`--stop-hung-sessions` is given, because an abandoned one keeps running and blocks the " +
      "server's lease until an NST restart. Raise `--baseline-timeout-ms` if a test is slow " +
      "rather than hung (R658).",
    entailedNegative:
      "Not a statement about any mutant, and not `stop-hung-sessions`: no mutant was stopped. " +
      "Not a quarantine: a stop BC never answers quarantines the run instead, at the baseline, " +
      "the cold kill confirm and the warm replay alike.",
    basis: "R658",
  },
  "al-runner-v3-serve-default-fallback": {
    meaning:
      "Some or all of the al-runner-v3 session ran one-shot, not on the serve-entries default, for a " +
      "reason that held before any process started. Either (a) the WHOLE session ran one-shot, because " +
      "of a build with no serve-entries path, or, in a session run again after a refused warm-up (see " +
      "al-runner-v3-serve-default-fallback-warmup), of a test method name whose shape serve-entries is not proven for: " +
      "every verdict it measured was measured on one-shot, which is slower per mutant; or (b) ONLY the " +
      "test codeunits the warning names (each holds a method name serve-entries is not proven for) ran " +
      "one-shot inside the serve session, and every other codeunit ran on serve. A verdict a --resume " +
      "carried from an earlier run keeps the transport that run used. The " +
      "`al-runner-v3-serve-default-fallback` warning says which case holds and names each reason, " +
      "codeunit and method; set `alRunnerV3.transport` to choose a transport yourself (R761, R922, R937).",
    entailedNegative:
      "Not a statement about any mutant. Not a wrong verdict: one-shot is the transport the " +
      "serve-entries default is proven against.",
    basis: "R922",
  },
  "al-runner-v3-serve-default-fallback-warmup": {
    meaning:
      "The al-runner-v3 session started on the serve-entries default, met a warm-up row that R612 " +
      "refuses by name (a Company read, a missing DotNet sidecar), and was run again from the start " +
      "on one-shot, as an explicit one-shot run is. Every verdict in this report was measured on " +
      "one-shot; nothing of the serve attempt is kept in this report. Its run row stays in the store, " +
      "marked so --resume skips it. The `al-runner-v3-serve-default-fallback-warmup` " +
      "warning names the row, its reason and that run (R786).",
    entailedNegative:
      "Not a statement about any mutant. Not a wrong verdict: one-shot is the transport the " +
      "serve-entries default is proven against.",
    basis: "R786",
  },
  "al-runner-v3-coverage-off": {
    meaning:
      "LethAL turned coverage off for this whole al-runner-v3 run, because the coverage index has no " +
      "rule for the #if wrapper shape in the files the report's `coverageOffFiles` names. Every survivor " +
      "ran against every green test. So `survived` includes mutants no test reached, `no-coverage` reads 0 for " +
      "that reason, and the survivor list is not reliable as a list of gaps a test reached and missed. " +
      "Before acting on a survivor, check that a test reaches its line.",
    entailedNegative:
      "Not a statement that any one survivor is unreached: this run cannot tell. Not a wrong kill: a " +
      "killed mutant was killed by a test that ran.",
    basis: "R907",
  },
  "al-runner-v3-measure-mode": {
    meaning:
      "This run MEASURED an al-runner build (`--al-runner-measure`, named in the report's " +
      "`alRunnerMeasure`): the build may never have passed the update gate. Facts only the gate measures " +
      "were not taken from any record: the build's own pin was not used (only the pin `alRunnerMeasure` " +
      "names), batching, echo drop, stop groups and login replay were off unless this session's own probe " +
      "allowed them, timeout-is-cpu was not trusted (every timed-out kill was reproduced), the Assert half " +
      "of message-has-no-type-prefix was not measured, and an `unlike-bc` defect warned instead of " +
      "refusing. Compare it only with another run under the same `alRunnerMeasure` value.",
    entailedNegative:
      "Not a verdict on the project and never authoritative: no gate, baseline, freeze, hybrid or resume " +
      "of a normal run accepts it. Not a statement that the build is wrong.",
    basis: "R1354",
  },
  "time-budget-reached": {
    meaning:
      "The run was stopped before it had scored every mutant: by --time-budget, or by what " +
      "`timeBudget` names (`stoppedBySignal`, `stoppedByMemory`, `stoppedByDaemonChurn`, " +
      "`stoppedByTierSlowdown`). The mutants it did not " +
      "reach are LEFT OUT of this report: they are not survivors, not no-coverage, not errors, and they " +
      "are not in the score. `timeBudget.unscheduledCount` counts those of the batch it stopped in; " +
      "`timeBudget.batchesNotStarted` counts the batches after it, which never started and whose " +
      "mutants are not counted. The run is not finished, so `--resume` continues it, carrying " +
      "the verdicts already scored and running only the rest (a `--changed-tests` run cannot be resumed: run it again). Except when `timeBudget.afterMainPass` is set " +
      "(PR-277): a signal (or guard) came after the main pass had scored every mutant, so nothing was left out. " +
      "Then, with `recheckUnfinished`, a recheck was cut short or not started and `--resume` repeats it (R1587); " +
      "without it the run is finished and there is nothing to resume. When `timeBudget.stoppedByTierSlowdown` is set (PR-466, " +
      "a first cut), the BC tier slowed down and the rows from the window's start on ARE in this report, " +
      "as `error` with the slowdown note; `--resume` re-runs them.",
    entailedNegative:
      "Not a statement about any mutant that was left out. Not a wrong verdict: every mutant that is " +
      "in the report ran to completion. Its test run was never cut short by the budget; only a " +
      "prefetch request's deadline is shortened to the time left, and a prefetch that cannot finish " +
      "is dropped, so its mutants run as live requests with their usual deadline.",
    basis: "R912",
  },
  "nondebuggable-no-coverage": {
    meaning:
      "At least one `no-coverage` mutant sits inside a procedure or trigger that carries " +
      "`[NonDebuggable]`, on a bcdev run, or a bcdev-client run with coverage on. BC records no Code Coverage line inside such a member, so its code may " +
      "have run while coverage shows nothing: these mutants are not shown to be untested. A run " +
      'with coverageMode "none" runs every mutant against every green test and scores them.',
    entailedNegative:
      "Not a statement that the tests cover these mutants, and not a gap in the tests: the " +
      "coverage record cannot tell. Not a wrong verdict on any other mutant.",
    basis: "R1049",
  },
  "withheld-kills": {
    meaning:
      "At least one `error` mutant is a withheld kill. A covering test failed under it, but " +
      "al-runner v3 did not trust the failure, because an earlier test of its codeunit was refused, " +
      "failed or ran out of time and the state it left is not BC's. Such a mutant is outside " +
      "`mutationScore`, so the score leaves out a kill candidate. Each such mutant carries " +
      "`withheldKill` (the withheld failure, and the earlier test when v3 names it). The count is a " +
      "lower bound: some are hidden behind a direct refusal met first. Per-test isolation runs each " +
      "test in its own session, where the earlier test is never sent. Under a config that forces " +
      '`"alRunnerV3.isolation": "test"`, the default `"auto"` moves to method the codeunits whose ' +
      "baseline passes strictly more tests so, or ties with a test v3 refused by name. On one large " +
      "project it scored 450 of 451 such errors, at about 21 min more baseline and about 3x the time per " +
      'mutant in moved codeunits (R1102). Under `"auto"`, the ones left are in codeunits auto kept on ' +
      '"test". `"method"` runs every codeunit one test per session, which moves other baseline ' +
      "outcomes (R1102 measured 156 on that project). al-runner's own rule is asked about in #8218.",
    entailedNegative:
      "Not a kill LethAL counts, not a wrong verdict, and not a claim that BC would kill each one: " +
      "the earlier test's effect on the state is unknown, and a trusted failure would still be " +
      "confirmed and reproduced.",
    basis: "R1108",
  },
  "isolated-recheck-kills": {
    meaning:
      "At least one `killed` mutant was recovered by the recheck (`alRunnerV3.recheckWithheldKills`, on by default, " +
      "`false` opts out; PR-144, PR-182): the main pass withheld its kill, and a second step re-ran it under method isolation, " +
      "one test per session, and the kill reproduced. Each such mutant carries `isolatedRecheck`. " +
      `${RECHECK_WARNING} ${RECHECK_UNEXERCISED} ` +
      "Method isolation removes the state an earlier test left; it does not give BC's state back. " +
      "A kill is recovered only if every test of the killing test's codeunit that passed in the main baseline " +
      "still passes alone. That check cannot judge tests v3 refused at baseline, so it does not answer " +
      "whether a refused test's state mattered; only a BC comparison does. " +
      "A row the recheck does not recover stays `error`, unmeasured, never a kill. " +
      "Evidence (PR-170): of 58 sampled recovered kills, BC confirmed 42 and found 0 false; 16 could not be measured " +
      "(9 TestPage-only killers, 7 killers red at BC's baseline). " +
      "The count of `withheld-kills` rows is the ones still withheld.",
    entailedNegative:
      "Not a wrong verdict, and not a claim that BC would kill each one: no kill in this report has been run on BC. " +
      "Not a change to any kill or survivor the main pass scored.",
    basis: "R1108",
  },
  "recheck-budget-exhausted": {
    meaning:
      "A recheck ran out of its own time budget (`alRunnerV3.recheckBudgetSeconds`, scaled with the recheck's " +
      "baseline time up to twice that) before it scored every target. For the withheld-kill recheck, the ones it " +
      "never reached stay `error`, and their note says the budget ran out, not that the recheck found nothing. For the " +
      "shaped-survivor recheck (R1313), they stay `survived`, and the warning names them (up to 20). The " +
      "`recheck-budget-exhausted` warning gives the count.",
    entailedNegative:
      "Those rows are not measured as errors or survivors by the code: on a quieter host, or with a larger budget, " +
      "the same recheck may recover them as kills (c8 left 36 that c7 recovered). Do not compare them with another " +
      "run's verdicts as refusal or survivor moves, do not read them as unkillable, and do not read such a survivor " +
      "as a measured test gap.",
    basis: "R1299",
  },
  "shaped-recheck-kills": {
    meaning:
      "At least one `killed` mutant was a `survived` row of the main pass that the shaped-survivor recheck killed " +
      '(PR-537, R1269; on by default for `alRunnerV3.isolation: "auto"`). A covering test codeunit of the row keeps state ' +
      "across its tests (an Initialize guard, or a global written in one procedure and read in another), and `auto` kept " +
      "it on `test`, where the codeunit's setup runs only for its first test. The recheck ran that codeunit's tests one " +
      "per session (`method`), as BC's path does, and a test killed it; the kill was confirmed unmutated and reproduced in " +
      "that session. Each such mutant carries `shapedRecheck`, and `SessionReport.shapedRecheck` counts them. " +
      "Measured on the invented Initialize pair: v3 `test` and `auto` survived 4 of 4, v3 `method` and BC killed 4 of 4.",
    entailedNegative:
      "Not a kill without a run: each was killed under the mutant in its own session. Not a change to any kill the main " +
      "pass scored, and never a survivor turned into an error: a recheck that does not kill leaves `survived`.",
    basis: "R1269",
  },
  "alone-recheck-verdicts": {
    meaning:
      "At least one mutant's verdict was decided by re-running a test alone (PR-538, R1273; bcdev). The test failed under " +
      "the mutant at a position after the first in a batched call, and failed UNMUTATED at the same position when the " +
      "call was replayed: a batch-only failure. The methods of one batched call share one BC session, so state an " +
      "earlier method left behind (a SingleInstance codeunit's values or a binding it holds, GlobalLanguage) can reach " +
      "it. LethAL then ran it once more alone, in its own session, under the mutant, and decided it there as at position " +
      "1: a failure is a kill only when it also passes alone unmutated and the failure reproduces; a pass lets the walk " +
      "go on. Each such row carries `aloneRecheck`, naming the tests. Measured on an invented probe (BC 28.4): " +
      "these rows were `error` (unstable) before.",
    entailedNegative:
      "Not a kill without a confirm: a recovered kill passed alone unmutated and reproduced. Not a claim about the " +
      "batched run, whose failure stays unattributed. Not a change to any row whose batched failure did not also fail " +
      "unmutated in the replay.",
    basis: "R1273",
  },
  "workdate-changed": {
    meaning:
      "At least one mutant is `error` / `workdate-changed`: an answer started on another WorkDate than its " +
      "batch's baseline (`baselineWorkDate` is the first batch's), so it was not scored, and neither was " +
      "anything after it in that batch. In a demo company a posting during the run moves the start date. " +
      "The affected rows are outside `mutationScore`. Re-run them (a resume re-runs the first batch's baseline and reads the new date) on a quiet company (R1131).",
    entailedNegative:
      "Not a wrong kill and not a wrong survivor: no verdict was taken under a moved date. Not a claim that " +
      "the baseline was wrong, and not a measure of how many rows a date move would have changed.",
    basis: "R1131",
  },
  "survivors-beside-unrun-tests": {
    meaning:
      "Some tests of this run could not be run to a verdict at baseline: the runner refused them, they " +
      "timed out or LethAL stopped them (`notRunAtBaseline` names them; it is filled for " +
      "al-runner-v3 and bcdev runs). Such a test kills nothing here, and there is no coverage for it, so a mutant that only it would kill reads " +
      "`survived`. A test that ran and did not pass at baseline (`failedAtBaseline`) judges no mutant either, and counts the same (R1583). " +
      "Every `survived` and `known-survivor` row of the run is counted in " +
      "`survivorsBesideUnrunTests.survivors`, which says nothing about how many are false. " +
      "Each row says in its field `unjudged` what is known about it, and `survivorsBesideUnrunTests.unjudged` counts the rows by state: " +
      "`reached` (such a test had run the mutant's procedure or trigger, or runs its statement when alone), `nearby` (one is in the codeunit " +
      "of a covering test) and `not-known`. A row without the field is in a batch in which every test passed (`noDoubt`); in a report " +
      "without `failedAtBaseline`, which is older, it means not known. The field speaks only of the tests of this run. " +
      "`markedSurvivors` (al-runner-v3 only, R1530) counts the survivors marked as possibly false, each once, for one or both " +
      "of two reasons: `reachedByRefusedTest` (the note `[v3-refused-test-reached]`), a refused test had run code of the " +
      "mutant's procedure or trigger before its refusal, or runs the mutant's statement when it runs alone; and " +
      "`onlyAloneTests`, below. `markedForBoth` have both. " +
      "`scoreIfMarkedWereKills` is the score if every marked survivor were a kill; `mutationScore` stays as it is. Unmarked " +
      "survivors can be false too, so the true score can be higher still: a refused test may reach code only after the point of its " +
      "refusal, code that runs at login is listed for a codeunit's first test only, and for " +
      "`refusedTestsWithoutReach` of the `refusedTests` it is not known what they run. `refusedTestsNotTriedAlone` of them " +
      "were refused only because of an earlier test and did not run alone, or gave no usable coverage there, so too few survivors may be marked. " +
      "The marks see only tests that al-runner refused or stopped, not a test that ran and gave a wrong result. When `reachedByRefusedTest` is " +
      "absent, which survivors a refused test had reached is NOT KNOWN; it does not mean none. " +
      "`sharingACodeunit` (al-runner-v3 runs only) counts the survivors that carry the `[v3-refused-test-nearby]` note, a hint " +
      "and not a bound (omitted when coverage is off). Evidence: on one run of a partner project, 9 of 47 survivors " +
      "were killed on BC by a test v3 had refused at baseline. `onlyAloneTests` (al-runner-v3 runs only, omitted when " +
      "there is none) counts the survivors that carry `[v3-only-alone-tests]`: every test that covers them ran alone, " +
      "because v3 refused another test of the same codeunit. Such a survivor may be false; it is not known to be. Check " +
      "these first: all 9 above would carry the mark, but it rests on that one codeunit (R1406). " +
      "`--confirm-from` runs the `survived` ones together with the other noted survivors (`--confirm-noted only-alone`: without " +
      "the others), and BC may not be able to run the refused test either. A run with `isolateTests` or method isolation runs every test alone and marks none. To narrow the count, run the " +
      "survivors where those tests can run: in BC's client session for TestPage tests, on BC " +
      "(`lethal run --confirm-from`) for v3 refusals. A static call-graph reach that names the " +
      "survivors a refused test can reach was measured as no gain (PR-386, closed).",
    entailedNegative:
      "Not a wrong verdict, and not a claim that any one survivor is killable: no verdict moved and " +
      "no score changed. Not a claim that a test in `failedAtBaseline` fails in your own test run: on al-runner a test " +
      "can also fail because al-runner differs from BC.",
    basis: "R1197",
  },
  "kill-ledger-off": {
    meaning:
      "An earlier LethAL made this run with `--no-kill-ledger`, when the kill ledger was still the " +
      "default: every mutant's covering tests ran in one fixed order (narrowest test first, then the " +
      "name), whatever had killed before. That order is the default now (R1412), so a new run in it " +
      "does not carry this caveat. A verdict can differ from a run with the kill ledger, in either " +
      "direction, where a test's outcome depends on the tests run before it.",
    entailedNegative:
      "Not a weaker run: a mutant is `survived` only after every covering test passed. The order is " +
      "not the one the project's CI runs (a test codeunit's declared order; R1235).",
    basis: "R1174",
  },
  "kill-ledger-on": {
    meaning:
      "`--kill-ledger` was on: tests that already killed a mutant in the same procedure ran first " +
      "(R197), so the order of a mutant's tests depended on earlier kills. That can put a test ahead " +
      "of another test of its own codeunit. If the moved test fails only on state the other one " +
      "leaves behind, it passes, and the mutant is reported `survived` although the default order " +
      "kills it. Measured on BC on a fixture built for it: 4 of 52 survivors (R1412). A survivor " +
      "whose order crossed two test codeunits is walked a second time (R1174); one whose order " +
      "changed only inside a codeunit is not.",
    entailedNegative:
      "Not a claim that any one survivor here is wrong, and not about kills: a kill is confirmed as " +
      "always. The default order is not free of every such effect either: it is not the order the " +
      "project's CI runs (a test codeunit's declared order; R1235). And a bcdev report WITHOUT this " +
      "caveat can still have used the ledger: before R1412 it was the default, and only a run " +
      "without it was marked (`kill-ledger-off`). Compare two reports across that change with care.",
    basis: "R1412",
  },
  "resumed-across-restart": {
    meaning:
      "At least one SURVIVOR in this report was carried across a server restart that lost the " +
      "database (the server's generation and database id both changed since the run it was measured in). " +
      "That survivor was measured on the EARLIER database. Before it was carried, the apps were checked " +
      "(the test app, its dependencies and the source, as for any resume) and its batch's fresh baseline " +
      "was compared with the earlier run's, test by test, outcome, start WorkDate and coverage, and was " +
      "equal. That equality was checked on the UNMUTATED baseline only. Kills were not carried: they were " +
      "re-run on the current database. Strands stay skipped, as on any resume.",
    entailedNegative:
      "Not a claim that the carried survivors are wrong, and not a reliability downgrade like " +
      "`baseline-red`. It corrects the `resumed` caveat's remark that the exposure is the same as every " +
      "run's: here the data under the survivors may have changed in ways no baseline test observes (a " +
      "value that decides a branch inside a procedure, or rows left over since the earlier setup). A " +
      "survivor can only hide a kill that way, never invent one; re-running without `--resume` removes it.",
    basis: "R1229",
  },
  "client-no-coverage": {
    meaning:
      "This run used the experimental bcdev-client backend with coverage off: every mutant ran every test " +
      "codeunit, so a survivor may be a mutant no test reached. Do not read these survivors as headless " +
      "survivors. A mutant no test reached is `survived` here, where a headless run reports it `no-coverage`. " +
      "(This caveat is absent on a run with coverage on. The mode-wide risks are in `client-mode-risks`.)",
    entailedNegative:
      "Not a claim that any survivor is wrong, and not a claim that a kill is: a kill is reproduced and " +
      "confirmed before it is reported. It says only that this run's survivors do not compare with a " +
      "headless run's.",
    basis: "R1170",
  },
  "client-mode-risks": {
    meaning:
      "This run used the experimental bcdev-client backend, on every report of it, with coverage on or off. " +
      "A verdict can differ from a headless run's for two reasons. First, the killing test is the first " +
      "failing method in the codeunit's declared order. Second, a codeunit's methods share one isolation, so " +
      "data an earlier method wrote is still there for the later ones. Risks not measured in this build: a " +
      "test that starts a second session of its own; a number sequence, which a test's rollback does not " +
      "undo; stored secrets, a write made before a test starts, and an event handler that raises an error; a " +
      "background session or job started at login, which can reach a mutant during a run; a handler for the " +
      "test runner's own per-method events, which runs outside the test's rollback; a forced reset that does " +
      "not restart the server, which can leave a dead session behind; and a mutant that never ends, which " +
      "blocks the server until it is restarted and ends the run's remaining work. With coverage on there is " +
      "one more gap: code that runs in a child session (one started from AL code, a task scheduler job or a " +
      "page background task) is not seen by coverage, because coverage is collected for the test's own " +
      "session only, so a mutant reached only through a child session may read `no-coverage`. Also with " +
      "coverage on, event subscribers in a dependency library are not scanned for a route coverage does not " +
      "see; only the test app's own subscribers are. And a coverage download cut between two rows is not " +
      "noticed: the rows after the cut are lost, so a mutant may read `no-coverage` or `survived` wrongly " +
      "(R1256; never seen on a real server). Every client op rebuilds the DEFAULT suite's method " +
      "lines, which resets the user's own Run flags there, and that cannot be restored. Before the first " +
      "op the run reads DEFAULT's first viewport and refuses if a visible line has Run = false, but only " +
      "the first viewport is checked: a switched-off line further down is not seen, and is switched on.",
    entailedNegative:
      "Not a claim that any survivor is wrong, and not a claim that a kill is: a kill is reproduced and " +
      "confirmed before it is reported. It says only that the open risks above were not measured.",
    basis: "R1170",
  },
  "client-suite-restore-failed": {
    meaning:
      "This run used the experimental bcdev-client backend, and after its last op it could not put the " +
      "test suite's coverage settings (tracking type, map and track-all-sessions on page 130455) back to " +
      "what they were before the run. The settings stay as the run left them in the BC server's test " +
      "suite. The run's own verdicts are not affected. The warning event names the reason.",
    entailedNegative:
      "Not a statement about any verdict, and not a sign the run measured wrongly. It says only that the " +
      "user's coverage settings on that server were not restored.",
    basis: "R1170",
  },
  "prune-audit-mismatch": {
    meaning:
      "A bcdev reach-prune audit disagreed with the prune this run: a dropped test failed under a mutation or reached " +
      "its line. Pruning stopped for the rest of the run, replay reuse went off and its evidence was marked stale, " +
      "every pruned survivor of the run is `error` / `prune-unchecked` (outside the score), and the files involved " +
      "are disqualified from pruning until their source changes. The `bc-reach-prune-audit-mismatch` warning names " +
      "the mutant, the dropped test and the check; one marked unconfirmed was a failure that was never a confirmed " +
      "kill (possibly a flaky test). Re-run the affected files (PR-671 §5).",
    entailedNegative:
      "Not a claim that any reported kill or non-pruned survivor is wrong: those were measured with every covering " +
      "test. Not a claim that the prune lost a kill in every file, only that this run cannot vouch for it.",
    basis: "R1289",
  },
  "bc-reach-prune-sampled": {
    meaning:
      "Some survivors come from walks the bcdev reach prune (`on`) stopped after the last test that reaches them: the " +
      "dropped tests were not run under those mutants (`prune.prunedTests`). An unmutated replay (this run's, or a " +
      "stored one lent to it) showed those tests never reach the mutated line, so in one session they cannot see the " +
      "mutation. What the replay cannot rule out is checked only by a sample of audits (1 in N, plus at most one " +
      "batch-end audit per file and batch, when it can run): a test whose outcome or path depends on state another " +
      "session left behind, and an `error` that would have read as `survived`. A stored replay is not proof of a " +
      "healthy BC server: the check before storing it can miss a server that was slow from the start, or that became " +
      "several times slower. `bcReachPrune` gives the audits and their results (PR-671 §1, §4).",
    entailedNegative:
      "Not a claim that any pruned survivor would have been killed. Not a claim about kills, or about mutants whose " +
      "walk did not stop: the prune dropped no test for those.",
    basis: "R1289",
  },
  "runtime-untested": {
    meaning:
      "The app's `app.json` names a `runtime` below 17.0. LethAL is built and tested for runtime 17.0 (BC 28) and " +
      "newer, so nothing about this run was ever checked on such an app: use the result at your own risk. The run's " +
      "first lines name the runtime.",
    entailedNegative:
      "Not a claim that any verdict here is wrong, and no known fault for runtime 14.0 to 16.x. A report WITHOUT this " +
      "caveat does not prove 17.0 or newer: a `runtime` that is missing or unreadable raises a notice in the run and no " +
      "caveat, and older LethAL versions never looked.",
    basis: "R584",
  },
  "unjudged-mismatch": {
    meaning:
      "LethAL has a bug: what it recorded about the baseline tests that judged no mutant does not fit together, so it cannot say " +
      "which survivors such a test could have killed. `unjudgedMismatch` names the batch and what did not fit. Every surviving row " +
      "of that batch, or of the whole run when no batch is named, has `unjudged` with the state `not-known`. Please report it.",
    entailedNegative:
      "Not a claim that any verdict or the score is wrong: the field `unjudged` changes neither. The rows of the other batches are " +
      "not affected.",
    basis: "R1583",
  },
  "recheck-unfinished": {
    meaning:
      "This report is not final. Every mutant of the main pass is in it, but the rechecks that come after the main pass have " +
      "not ended. `recheckUnfinished.withheld` counts kills that still read `error`, and `recheckUnfinished.shaped` counts " +
      "survivors that a recheck can still turn into kills. Without `stoppedBy`, it was saved before the rechecks, and the final " +
      "report replaces it: if the run is no longer going, it was ended from outside. With `stoppedBy`, that ended the " +
      "rechecks. Either way the run is not finished, and `--resume` repeats what is missing. A `--changed-tests` run, and a run " +
      "whose rows are all `error`, cannot be resumed: run it again.",
    entailedNegative:
      "Not a wrong verdict: a recheck only turns these `error` and `survived` rows into kills. So the score can still move, and " +
      "nothing should be compared with this report.",
    basis: "R1587",
  },
  "nearest-dotnet-version": {
    meaning:
      "al-runner does not know which .NET version the run's BC build has, so it runs .NET calls with the version of the nearest " +
      "build it knows. `nearestDotnet` names both builds and that version. `nearestDotnet.flaggedTests` is an upper limit: the " +
      "baseline tests that al-runner flagged, passed or not, among them every one that called .NET. It can be long, because al-runner " +
      "flags tests for other reasons too. When the list is absent, it is not known which tests it concerns: al-runner first said it " +
      "after a baseline, so .NET was called under a mutant, or the baseline is of an earlier run. A verdict that rests on a test that calls .NET is not proven for the real build.",
    entailedNegative:
      "Not a claim that any test behaves differently on the real build. A baseline test that is not in the list did not " +
      "call .NET there. What a test calls only under a mutant is not recorded per test, and a call from setup code flags no test.",
    basis: "R1590",
  },
};

/**
 * R1108: the "withheld kill" shape of an error row. al-runner v3 reports a covering test that FAILED
 * as `NotRun: out-of-scope: ...; this failure is not trusted: <failure>` when an earlier test of its
 * codeunit was refused, failed or ran out of time. Derived from the recorded fields only, so it moves
 * no verdict. Undercounting is the safe direction: confirm/reproduce notes carry another prefix and
 * are not matched, and the manual-binding cascade (R1019) is al-runner's own artifact.
 */
const WITHHELD_PREFIX = "NotRun: out-of-scope: ";
const WITHHELD_PHRASE = "this failure is not trusted: ";
const WITHHELD_AFTER = [
  "an earlier test of this codeunit was refused while it ran (",
  "a test before this one in the codeunit did not pass (",
];
// The v3 backend appends V3_NOT_RUN_SUFFIX to every refused row (`v3RowVerdict`), and LethAL's own notes (PR-51's held
// note, PR-108's cap note) come after the whole row, so the suffix ends the failure. Only a note without the suffix
// falls back to LethAL's note texts: those words could occur inside a failure message itself.
const WITHHELD_SUFFIX = ` ${V3_NOT_RUN_SUFFIX}`;
const WITHHELD_FALLBACK_CUTS = [
  " the timeout of ",
  " a timeout of ",
  " after the timeout: ",
  " the walk stopped after ",
];

/** PR-867 (R1419): starts the note on each withheld kill of a recheck that did not run at all. */
export const RECHECK_NOT_RUN_NOTE = "[recheck kept error: the recheck did not run (";

export function withheldKillOf(
  verdict: string,
  cause: string | undefined,
  failureNote: string | undefined,
): { readonly failure: string; readonly afterTest?: string } | undefined {
  if (verdict !== "error" || cause !== "runner-refused" || failureNote === undefined)
    return undefined;
  if (!failureNote.startsWith(WITHHELD_PREFIX)) return undefined;
  // PR-867: only al-runner's own text, up to the suffix. A later note may quote an error that holds these words.
  const s = failureNote.indexOf(WITHHELD_SUFFIX);
  const own = s < 0 ? failureNote : failureNote.slice(0, s);
  if (own.includes("left a manual event subscription bound")) return undefined;
  const at = own.lastIndexOf(WITHHELD_PHRASE);
  if (at < 0) return undefined;
  let rest = own.slice(at + WITHHELD_PHRASE.length);
  if (s < 0)
    for (const cut of WITHHELD_FALLBACK_CUTS) {
      const i = rest.indexOf(cut);
      if (i >= 0) rest = rest.slice(0, i);
    }
  const tail = failureNote.slice(WITHHELD_PREFIX.length);
  let afterTest: string | undefined;
  for (const p of WITHHELD_AFTER) {
    if (!tail.startsWith(p)) continue;
    const name = tail.slice(p.length);
    const end = name.indexOf(": ");
    if (end > 0) afterTest = name.slice(0, end);
  }
  // PR-635 amendment 4: LethAL's own head note on a ran-after row (`withRanAfterHeads`), after the not-run suffix.
  // Review: only AFTER the suffix (al-runner's and the test's text come before it), and the name ends at the "]" that
  // closes the note (then the end, or LethAL's next "[" note), so a "]" inside an AL name stays in it.
  const h = s < 0 ? -1 : failureNote.indexOf(` ${RAN_AFTER_HEAD_NOTE}`, s);
  if (afterTest === undefined && h >= 0) {
    const name = failureNote.slice(h + RAN_AFTER_HEAD_NOTE.length + 1);
    const close = name.search(/\](?: \[|$)/);
    if (close > 0) afterTest = name.slice(0, close);
  }
  return { failure: rest.trim(), ...(afterTest !== undefined ? { afterTest } : {}) };
}

/**
 * The closed set of STRUCTURAL reasons an `error` verdict can name — see `MutantOutcome.cause`.
 *
 * A named type rather than the inline union it replaces at both declaration sites, for the same
 * reason `Caveat` is one: `ERROR_CAUSE_INTERPRETATIONS`'s `Record<>` below then makes adding a
 * third cause a COMPILE error until its interpretation exists. An inline union at each site could
 * grow a variant that no reader of the report has any way to interpret.
 */
export type MutantErrorCause =
  | "deadline-exceeded"
  | "unstable"
  | "stranded"
  | "result-lost"
  // R198: the per-mutant ways a grouped call (`RunMutantMany`) can end without scoring, and
  // R203's `op-stopped`, which the single-method call can produce too.
  | "group-run-error"
  | "group-answer-malformed"
  | "group-coverage-incomplete"
  | "op-stopped"
  | "stopped-after-completion"
  // R1478: our stop was confirmed and BC answered it, but the read that shows whether the method had completed
  // failed (HTTP 500 three times, or another failure once).
  | "completion-unread"
  // R-204b (R202): a stop was sent, not refused, and the group's answer arrived but could not be
  // used. A lost answer after such a stop is `stranded` since R665.
  | "stop-outcome-unconfirmed"
  // R206: the session guard and the warm confirmation's own endings.
  | "session-reused"
  | "warm-prefix-unstable"
  | "warm-timeout-unconfirmed"
  | "warm-confirmation-incomplete"
  // R514: a timeout on a reused baseline whose unmutated confirm took more than half the budget.
  | "reused-budget-stale"
  // R516: a position-1 timeout whose unmutated confirm took more than half the budget it was
  // sent, where that budget was not a reused snapshot's (this run's baseline, or R515's confirm).
  | "timeout-unconfirmed"
  // R534: al-runner ANSWERED with a row that is not a verdict about the mutant, or refused a
  // surface it does not support. Never re-sent, never a session abort, never a kill.
  | "runner-test-error"
  | "runner-refused"
  // R577: the killer failed (or timed out) under the mutant and passed with no mutant, but the
  // reproduction under the mutant did not end with it failing (or timing out) again.
  | "kill-not-reproduced"
  // R658: the unmutated cold confirm also ran past its budget and LethAL's stop ended it (BC's 408,
  // or the op was already tombstoned by that stop).
  | "confirm-stopped"
  // R688: under the mutant BC's suite discovery listed no methods for a covering test codeunit, and
  // with no mutant active its test ran; the other covering tests ran and none killed it.
  | "test-discovery-failed"
  // R1131: an answer's start WorkDate differed from the batch's baseline date (or an earlier answer of the
  // batch had), so the row is not scored.
  | "workdate-changed"
  // PR-212 (R1113): no remaining test covers this mutant, and it sits in an object a left-out company-writing test names.
  | "left-out-test-reach"
  // PR-479 (479a): a bcdev-client test failed under the mutant, but no row at or before it shows the mutant reached.
  | "client-kill-unreached"
  // PR-479 (479a): ActivateForClient gave no usable answer; the op may be active, and the lane is quarantined.
  | "client-activation-unknown"
  // PR-479 (479a): a bcdev-client op failed one of its named row checks (the note names the check).
  | "client-run-failed"
  // PR-671 §5: a pruned survivor of a run in which a prune audit disagreed; not re-run in the run.
  | "prune-unchecked";

/**
 * What each `MutantErrorCause` MEANS for a reader, and — because both are facts about LethAL's OWN
 * machinery rather than about the target's code — what to do about it. Co-located with
 * `MutantErrorCause` for the same reason `CAVEAT_INTERPRETATIONS` sits next to `Caveat`.
 *
 * Prescription is admissible here and NOT admissible for, say, an equivalence guess about a
 * survivor, and the line is not taste: a `cause` is a machine value this report already carries, so
 * the claim is keyed and checkable, and its subject is LethAL's timeout/confirmation machinery,
 * which LethAL is the authority on. A claim about whether the customer's mutated expression is
 * semantically equivalent has no field to key on and no measurement behind it.
 */
export const ERROR_CAUSE_INTERPRETATIONS: Record<MutantErrorCause, Interpretation> = {
  "deadline-exceeded": {
    meaning:
      "LethAL's OWN client-side timer expired — infrastructure, so this mutant was NOT measured. " +
      "R91 measured what this usually is on real AL: mutants that are SLOW, not hung (deleting a " +
      "`SetCurrentKey` makes the following filtered query pick a worse plan and scan). Re-run " +
      "with `--mutant-timeout-ms` raised — 180000 took three consecutive stranding runs to zero " +
      "— together with `--resume`, which keeps the verdicts already measured.",
    entailedNegative:
      "Not a verdict, and in particular not `timeout-killed`, which IS one. R91's control is that " +
      "a genuinely non-terminating mutant still scored `timeout-killed` at 30172 ms in the same " +
      "run where raising the floor eliminated every one of these: the machinery separates the two " +
      "correctly once the budget is honest.",
    basis: "R91",
  },
  unstable: {
    meaning:
      "The killing test ALSO failed unmutated, at baseline confirmation, so the kill could not be " +
      "confirmed and the mutant is recorded `error` (score-excluded) rather than `killed`.",
    entailedNegative:
      'Says nothing about the mutant by construction — neither killed nor survived. "Unstable" is ' +
      "a guess about flakiness, and two named diagnoses replace it when either applies: see " +
      '`CAVEAT_INTERPRETATIONS["tests-permission-refused"]` (a one-line fix in the target\'s own ' +
      'test codeunit) and `CAVEAT_INTERPRETATIONS["runner-disagreement"]` (a configuration ' +
      "property, not flakiness at all).",
    // R27's TITLE is struck through VOID (it followed R1), but its surviving half is precisely this
    // value: "LethAL currently reports those mutants as `error cause=unstable` rather than naming
    // the cause". Read past the strikethrough to the "What survives as a genuine product concern"
    // sentence. Cited here rather than R35 because R35 is about DETECTING a permissions refusal,
    // which is one named cause of `unstable` rather than what the verdict itself means.
    basis: "R27",
  },
  stranded: {
    meaning:
      "This mutant's run returned no readable result AND its operation could not be confirmed " +
      "complete, so the tier was quarantined and the mutant was NOT measured. R91 measured what " +
      "this usually is on real AL: a mutant that is SLOW rather than hung (deleting a " +
      "`SetCurrentKey` makes the following filtered query pick a worse plan and scan). Re-run with " +
      "`--mutant-timeout-ms` raised — 180000 took three consecutive stranding runs to zero — " +
      "together with `--resume`, which keeps the verdicts already measured. The tier itself needs " +
      "`lethal clear-quarantine` once it is known to be healthy; a strand is the one cause here " +
      "that leaves LethAL unsure whether the container is still executing.",
    entailedNegative:
      "Not a verdict, and — unlike `deadline-exceeded` — not even a statement that the mutant " +
      "finished. `deadline-exceeded` means a backend told us the run was over; a strand means we " +
      "do not know, which is why it quarantines and `deadline-exceeded` does not. On `--resume` " +
      "these are SKIPPED by default rather than retried (a mutant that never terminates " +
      "reproduces this every time and blocks every mutant behind it); pass `--retry-stranded` to " +
      "attempt them anyway.",
    // R114 filed the gap; R91 is where the prescription's number was measured, and R53 is where
    // the resume-side skip and its `--retry-stranded` escape were decided. R114 is cited because
    // it is the row that establishes this cause exists at all.
    basis: "R114",
  },
  "result-lost": {
    meaning:
      "The run completed on the server — `GetOperationStatus` confirms it — but its ANSWER could " +
      "not be read, and the one retry that earns was unreadable too. So this mutant was not " +
      "scored. The container is explicitly fine: nothing is stranded, no tier is quarantined, and " +
      "nothing needs clearing. Re-run with `--resume`, which re-executes an `error` outcome rather " +
      "than carrying it, and this mutant simply gets measured on the second pass.",
    entailedNegative:
      "Not a verdict, and NOT a strand: `stranded` means we do not know whether the mutant " +
      "finished, and this is the case where we know it did. That difference is the whole reason " +
      "the two are separate causes — a strand costs a tier quarantine and is SKIPPED by `--resume` " +
      "until `--retry-stranded`, while this costs one mutant and fixes itself on the next run. " +
      "Reading them as the same thing would send an operator to recycle a healthy container.",
    // R122 filed it. The behaviour it describes predates the cause by a long way — the notes at
    // the two `lostAck === "completed"` sites already said all of this in prose that nothing could
    // key on, which is the same gap R114 closed for the strand.
    basis: "R122",
  },
  "group-run-error": {
    meaning:
      "The server's loop that runs this mutant's covering tests in one call (`RunMutantMany`, R198) " +
      "RAISED inside a test run, and the call was not scored; the server's own error text is in " +
      "the failure note. The op was still finished (phase 3 ran), so the container is clean and " +
      "nothing is quarantined. Re-run with `--resume`, which re-executes an `error` outcome.",
    entailedNegative:
      "Not a verdict for any of the mutant's tests, including ones that may have passed before the " +
      "raise: a group answer is scored whole or not at all.",
    basis: "R198",
  },
  "group-answer-malformed": {
    meaning:
      "The server's answer to a grouped call (`RunMutantMany`, R198) did not match what was asked: " +
      "a missing or impossible `endedBy`/`ranCount`, an entry at the wrong index or naming a " +
      "different method, or a prefix that does not add up. The answer text is in the failure " +
      "note. The mutant was not scored; the container is clean. Re-run with `--resume`.",
    entailedNegative:
      "Not a survivor, however many entries passed: three of thirty-five methods returned, all " +
      "passing, is this cause and never `survived`.",
    basis: "R198",
  },
  "group-coverage-incomplete": {
    meaning:
      "Every grouped call for this mutant answered, every returned method passed, and yet the set " +
      "of methods actually attempted is not the mutant's covering set (a continuation skipped " +
      "some). LethAL refuses to call that a survivor. Re-run with `--resume`.",
    entailedNegative:
      "Not `survived`: a survivor is a mutant that EVERY covering test ran against and none " +
      "noticed; this is the guard that keeps a chunking bug from manufacturing one.",
    basis: "R198",
  },
  "op-stopped": {
    meaning:
      "This mutant's run exceeded its budget, LethAL's stop was confirmed server-side, but the " +
      "session finished the test before the stop landed and reached phase 3, which refused to " +
      "record a result for an op our own stop had already tombstoned. No result, no verdict; the " +
      "lease was NOT lost and the container is clean. Re-run with `--resume`, or raise " +
      "`--mutant-timeout-ms` if the test is slow rather than hung (R203).",
    entailedNegative:
      "Not a lease loss: before R203 this exact answer latched `lease-lost` and invalidated the " +
      "batch's verdicts, with a note naming a cause nobody caused. Not `timeout-killed` either, " +
      "because no 408 proved the stop ended the run.",
    basis: "R203",
  },
  "stopped-after-completion": {
    meaning:
      "LethAL's stop was confirmed and BC answered the held request with its stop 408, but the " +
      "server's progress row shows the stopped method had already RECORDED its completion before " +
      "the session died. The verdict that 408 would have earned is refused: the method finished. " +
      "Re-run with `--resume`, or raise `--mutant-timeout-ms` for a slow test (R204).",
    entailedNegative:
      "Not `timeout-killed`: R204's narrowing exists because a stop landing between a test's last " +
      "statement and its result being recorded would otherwise score a passing test as a kill. A " +
      "narrowing, not a proof: a session killed inside that write rolls it back and still scores.",
    basis: "R204",
  },
  "completion-unread": {
    meaning:
      "LethAL's stop was confirmed and BC answered it, but the read that shows whether the stopped " +
      "method had already RECORDED its completion failed: three times in a row on HTTP 500 (BC's " +
      "license check can do this, R1478), or once on any other failure. Without that read the stop's " +
      "408 is not evidence of a hang, so the run is not scored. Re-run with `--resume`.",
    entailedNegative:
      "Not `timeout-killed`: R204's narrowing needs that read to separate a test that ran past its " +
      "budget from one that had finished, and a read that never came back is that step missing, not " +
      'answering "no completion". Not `survived` either: the run was stopped. Outside the score.',
    basis: "R204",
  },
  "stop-outcome-unconfirmed": {
    meaning:
      "LethAL sent a stop for this grouped run because it exceeded its budget, and the group's " +
      "answer arrived but could not be used (malformed, or the server's loop raised). The stop " +
      "was not refused, so whether it ended the run or the test finished first is not " +
      "established, and the run is not retried: a hang need not recur, so a passing retry would " +
      "prove nothing. No verdict. Re-run with `--resume` (R202). An answer that never arrived " +
      "after such a stop is `stranded` instead (R665).",
    entailedNegative:
      "Not `survived`: a retry that passed after a stop that may have ended the run is exactly how " +
      "a real timeout became a survivor before R-204b. Not `timeout-killed` either: no stop 408 " +
      "proved the stop ended the run. Not `stranded`: an answer came back over HTTP, so the call " +
      "itself ended.",
    basis: "R202",
  },
  "session-reused": {
    meaning:
      "The server reported that the session this call ran in had already run test methods before " +
      "the call started (`testRunsBefore > 0`): the platform handed LethAL a session another call " +
      "had used, so the state at the call's start (a `SingleInstance` cache, say) was that call's, " +
      "possibly another mutant's. A failure or a timeout measured there is not attributable to " +
      "this mutant and is recorded as an error, never a kill. Re-run with `--resume`; if it " +
      "recurs across a run, the environment pools web-service sessions and no kill measured on it " +
      "can be published under R206's ruling (R206).",
    entailedNegative:
      "Not a statement about the mutant or the test: neither was measured in a fresh session. A " +
      "PASSING run in a reused session stays `survived`, because a reused session can hide a " +
      "kill but cannot manufacture one.",
    basis: "R206",
  },
  "warm-prefix-unstable": {
    meaning:
      "This mutant's killer failed at position k > 1 of its group call, and the confirmation " +
      "replayed methods 1..k UNMUTATED in a fresh session: a method BEFORE the killer failed in " +
      "the replay. The suite's own order sensitivity, not the mutant; the note names the method " +
      "and its position. No verdict. Re-run with `--no-group-runs` to score this mutant cold, or " +
      "fix the order dependence in the test suite (R206).",
    entailedNegative:
      "Not `unstable` in today's sense (that is the KILLER failing unmutated, kept under its own " +
      "cause), and not a kill: the failure the mutated run saw may have been the prefix's, not " +
      "the mutant's.",
    basis: "R206",
  },
  "warm-timeout-unconfirmed": {
    meaning:
      "This mutant's killer exceeded its budget at position k > 1 of its group call and was " +
      "stopped; the confirmation replayed methods 1..k unmutated, and method k either completed " +
      "in more than half the budget that was measured for it cold (R53's 2x margin, R516), or " +
      "was stopped again. The warm session, not the mutant, made it slow, so the timeout is not " +
      "attributed. No verdict. Raise `--mutant-timeout-ms`, or re-run with `--no-group-runs` (R206).",
    entailedNegative:
      "Not `timeout-killed`: that verdict rests on the mutant being what exceeded the budget, and " +
      "the replay showed the unmutated method exceeds it in the same position too. Also a " +
      "narrowing of R204 for k > 1: a method that merely finished just after its budget lands " +
      "here rather than as a kill.",
    basis: "R206",
  },
  "warm-confirmation-incomplete": {
    meaning:
      "This mutant's killer failed or timed out at position k > 1 of its group call, and the " +
      "confirmation replay of methods 1..k unmutated, or the mutated reproduction of the same " +
      "prefix, ended at the server's headroom cap before reaching method k (a replay is a slower " +
      "re-run on wall clock, so the cap can fire on a prefix that fitted once). For a failed " +
      "killer, the killer was then run alone under the mutant (the row's `aloneRecheck` mark) and " +
      "gave no confirmed, reproduced kill, and no later test killed the mutant (R1301). The kill " +
      "could not be confirmed. No verdict. Re-run with `--resume`, " +
      "or raise `--request-ceiling-ms` (R206).",
    entailedNegative:
      "Not a malformed answer and not a server fault: the cap is a clean, expected ending. Not a " +
      "kill: nothing established that the prefix passes unmutated.",
    basis: "R206",
  },
  "reused-budget-stale": {
    meaning:
      "This batch reused a stored baseline (`--resume`, R192), so the test's time budget came " +
      "from an earlier run. The test timed out under the mutant; re-run once with no mutant it " +
      "passed, but took more than half that budget, so it is slower today than the stored " +
      "baseline says. No verdict. Re-run without `--resume` to measure the baseline again (R514).",
    entailedNegative:
      "Not `timeout-killed`: a baseline measured today would have given the test a larger " +
      "budget, so the timeout is not the mutant's. Not `unstable`: the test passed with no " +
      "mutant; only its stored duration is out of date. Not `survived`: the mutated run never " +
      "finished.",
    basis: "R514",
  },
  "timeout-unconfirmed": {
    meaning:
      "On bcdev and al-runner one-shot: the test timed out at position 1 under the mutant, then " +
      "passed unmutated in more than half its budget, so the timeout is not attributed (R53's 2x " +
      "margin). Either the test is slower now than when its budget was set, or (workers > 1) this " +
      "worker's tier is slower, or the run is in the boundary band: a test whose budget is twice " +
      "its measured duration, or on al-runner one-shot a test whose compile plus body takes more " +
      "than half the budget. No verdict. Raise `--mutant-timeout-ms` to re-score it (R516). On " +
      "al-runner `--server` see R517.",
    entailedNegative:
      "Not `timeout-killed`: the unmutated run did not finish clearly inside the budget, so the " +
      "mutant is not shown to be what ran past it; a genuine hang can land here in the boundary " +
      "band (a lost kill, never a false one). Not `unstable`: the test passed with no mutant. Not " +
      "`survived`: the mutated run never finished.",
    basis: "R516",
  },
  "runner-test-error": {
    meaning:
      "al-runner ran the test and answered with a row that is not a verdict about the mutant: an " +
      "OnRun-trigger failure, an unexecuted UI handler, an unsupported test signature, a " +
      "`skipped` row, a timeout in wording this build does not know, or no row because the run " +
      "stopped at an earlier test's timeout. Not measured; never a kill. On bcdev, BC's test " +
      "runner reports most of these as a failed test. Read the note: it carries al-runner's own " +
      "message (R534).",
    entailedNegative:
      "Not `killed`: al-runner did not report that the test's assertion failed. Not a transport " +
      "failure: al-runner answered, so the row was not re-sent and the session went on. Not " +
      "`unstable`: that means the test also fails with no mutant.",
    basis: "R534",
  },
  "runner-refused": {
    meaning:
      "The test reached a surface al-runner refuses (`out-of-scope: ...`), so whether the mutant " +
      "changes its outcome on BC is unknown. Not measured; never a kill. Such a test cannot be " +
      "measured under al-runner; run it on bcdev (R534).",
    entailedNegative:
      "Not `killed`: the failure is al-runner's refusal, not the test's assertion. Not " +
      "`survived`: the test did not run to its end.",
    basis: "R534",
  },
  "kill-not-reproduced": {
    meaning:
      "The test failed under the mutant (or timed out) and passed with no mutant active, so it " +
      "looked like a kill. LethAL then re-ran it under the mutant, in the same context as the " +
      "kill, and the reproduction under the mutant did not end with this test failing (or, for " +
      "a timeout, timing out at the same budget) again. The note says how the reproduction " +
      "ended. A failure that does not repeat is not attributed to the mutant. No verdict. Re-run " +
      "with `--resume` to measure it again (R577).",
    entailedNegative:
      "Not `survived`: the test failed once under the mutant. Not `killed`: the failure did not " +
      "repeat. Not `unstable`: the test passed with no mutant.",
    basis: "R577",
  },
  "confirm-stopped": {
    meaning:
      "The test failed or timed out under the mutant. LethAL then ran it with no mutant active to " +
      "confirm the kill, and that run also ran past its budget, so LethAL stopped it on the server " +
      "(BC answered the held request with its 408, or on BC 29 with the exact 400 after our " +
      "confirmed stop, or the op was already tombstoned by that stop). A test that is " +
      "slow or hangs with no mutant says nothing about the mutant. No verdict, and the server was " +
      "left clean. Raise `--baseline-timeout-ms` or `--mutant-timeout-ms` if the test is slow " +
      "rather than hung, and re-run with `--resume` (R658).",
    entailedNegative:
      "Not `unstable`: the test did not fail with no mutant, it ran out of time. Not `stranded`: " +
      "a stop BC did not answer is `stranded` instead, and quarantined. Not a kill.",
    basis: "R658",
  },
  "test-discovery-failed": {
    meaning:
      "LethAL could not run one covering test codeunit's tests under this mutant: BC's suite " +
      "discovery listed none of its methods (BC runs a test codeunit's OnRun while it builds the " +
      "suite). With no mutant active LethAL ran that test, and it passed. The other covering tests " +
      "ran against the mutant and none killed it. The note names the codeunit (R688).",
    entailedNegative:
      "Not `survived`: not every covering test ran against the mutant. Not `killed`: no test " +
      "failed under it. Not `unstable`: the test passed with no mutant active. It does not say " +
      "the tests that did not run would miss the mutant.",
    basis: "R688",
  },
  "workdate-changed": {
    meaning:
      "An answer for this mutant (a covering test, its unmutated confirmation, its reproduction or its " +
      "replay) started on a different WorkDate than this batch's baseline, or an earlier answer of the " +
      "same batch had. In a demo company the start date is the last G/L posting date, so a posting during " +
      "the run moves it; so does midnight in a company with no demo data, for a fresh session. The row is " +
      "not scored, and neither is the rest of the batch (R1131). The note names both dates. Re-run: " +
      "a resume re-executes an `error` outcome and re-runs the first batch's baseline, so it reads the new date.",
    entailedNegative:
      "Not `killed`, not `survived`, not `unstable`: a start date that moved can change a test's " +
      "verdict, so no test ran under the same conditions as the baseline. A date move can cost a " +
      "verdict here, never invent one.",
    basis: "R1131",
  },
  "left-out-test-reach": {
    meaning:
      "This run left out test methods that write the Company table (`excludedTests`, reason `company-write`), and no test " +
      "that ran covers this mutant (under coverage `none`: none that ran killed it). It sits in an object one of the left-out methods names (a variable type or an " +
      "object reference, in the method or in one test-app procedure it calls), so one of them might cover it. It is NOT " +
      "MEASURED: not survived, not no-coverage. Over-approximate on purpose: an object only NAMED by such a method may " +
      "still be untested. Run with `--keep-company-tests` on a server you can restart to measure it (R1113).",
    entailedNegative:
      "Not `survived` and not `no-coverage`: no verdict was taken. Not a claim that a left-out test covers it, and not a " +
      "claim that none does. A mutant in an object no left-out method names keeps its own `no-coverage`.",
    basis: "R1113",
  },
  "client-kill-unreached": {
    meaning:
      "On the experimental bcdev-client backend, a test that passed at baseline failed under this mutant, but no " +
      "attestation row at or before it (in declared order) shows the mutant loaded at this op's generation and " +
      "reached: its statement marker (`observedActive`), or for enclosing and unplaced grain any of its guards " +
      "(`observedAny`). The note says whether this was the mutated run or its reproduction. A failure with no reach " +
      "is not attributed to the mutant. No verdict. Re-run to measure it again (PR-479).",
    entailedNegative:
      "Not `killed`: nothing shows the mutant ran before the failure. Not `survived`: a test failed under it.",
    basis: "R1170",
  },
  "client-activation-unknown": {
    meaning:
      "On the experimental bcdev-client backend, `ActivateForClient` gave no usable answer, so whether the op was " +
      "claimed is unknown. It is left for recovery (an NST restart plus `ForceResetLease`), the lane is " +
      "quarantined, and the run stops. No verdict (PR-479).",
    entailedNegative:
      "Not a verdict about the mutant: no test is known to have run under it. Not `stranded`: the run was never " +
      "known to start.",
    basis: "R1170",
  },
  "client-run-failed": {
    meaning:
      "On the experimental bcdev-client backend, one client op for this mutant (its run, the no-mutant " +
      "confirmation, or the reproduction) failed a named check: a row from another session or generation, a " +
      "missing or extra row or page result, a page and row that disagree, an unreadable answer, a driver refusal " +
      "before Activate, a refused Activate. The note names the check. No op was left running (one that may be is " +
      "`stranded` or `client-activation-unknown` instead). No verdict (PR-479).",
    entailedNegative:
      "Not `killed` and not `survived`: a run whose rows fail a check proves nothing about the mutant.",
    basis: "R1170",
  },
  "prune-unchecked": {
    meaning:
      "The mutant survived the tests the bcdev reach prune kept, but a prune audit of this run disagreed with the " +
      "prune (a dropped test failed under a mutation, or reached its line), so no pruned survivor of the run is " +
      "trusted. It was not re-run inside the run: its file is disqualified from pruning, so a fresh run of that file " +
      "runs every covering test (PR-671 §5).",
    entailedNegative:
      "Not `survived` and not `killed`: a dropped test may kill it, or may not. Not a claim that this mutant's own " +
      "prune was wrong; only one audit disagreed. Outside `mutationScore` and its denominator.",
    basis: "R1289",
  },
};

/**
 * What the score is a score OF — the report's own limits, synthesized in one place.
 *
 * The individual caveats already exist (`only`, `notInstrumented`, `baselineGreen`,
 * `unsupportedTests`), but scattered across four fields a consumer has to correlate. A reader —
 * human or agent — quotes `mutationScore` long before it joins four other fields, so the number
 * has to arrive with its own qualifications attached.
 */
export interface ReportValidity {
  /**
   * `full` — whole project, green baseline. `narrowed` — a flag scoped the run, sites or files were left out, the
   * run ended with mutants unmeasured (stopped, quarantined), or it is a hybrid run's BC half (R1423). `degraded` —
   * the baseline was not green, so some mutants could not be scored at all. `narrowed-degraded`
   * — both. Anything other than `full` means the score does NOT describe the project.
   */
  readonly reliability: "full" | "narrowed" | "degraded" | "narrowed-degraded";
  /** Human- and machine-readable reasons — see `Caveat` for the closed set. */
  readonly caveats: readonly Caveat[];
  /** One sentence naming what the score covers. Written for a consumer that will quote it. */
  readonly scoreDescribes: string;
  /** `total`: the tests of the session's list, also those that did not run (a resume that carried every
   *  batch, a stopped baseline, a refusal). `failing`: how many failed at baseline. `failing > 0` bounds how much this
   *  run could measure at all: a mutant covered only by failing tests cannot be scored. `failing`
   *  counts fail/error only; tests refused before sending (R-236c) are in `testPageRefused`, not
   *  here. */
  readonly baselineTests: { readonly total: number; readonly failing: number };
  /** Mutants that produced a scoreable verdict (killed/survived/timeout-killed), out of all
   *  recorded. The denominator `mutationScore` is actually computed over. */
  readonly scoredMutants: { readonly scored: number; readonly recorded: number };
  /**
   * R60, widened by R69 Phase 2 Task 5: one entry per execution path that ACTUALLY produced a
   * verdict in this report — never a static claim about every path LethAL could ever use.
   *
   * Until R69 Phase 2 there was exactly one path, so this used to be a single object asserted
   * unconditionally: `{ guiAllowed: false, clientType: "ODataV4", ... }` on EVERY authoritative
   * run. That is why it became an array rather than staying a bare object with an added case —
   * the single-object shape could only ever describe "the one path LethAL has", and the moment a
   * SECOND path exists (client-services, R69: `GuiAllowed=Yes`, `ClientType=Web`) the old sentence
   * is simply false for any run that used it even once. `REPORT_SCHEMA_VERSION` bumped to 2 for
   * exactly this: the field was renamed AND its cardinality changed, which is not a compatible
   * evolution for a machine-read report.
   *
   * LethAL's original (and still default) path executes every mutant headlessly. A developer
   * running the same suite from VS Code runs GUI-allowed, so plain headless execution is not
   * measuring the same branches as the developer would see, and nothing in the report used to say
   * so. Consequences, in the order they mislead, on the FENCED path specifically:
   *
   *   (a) A mutant inside a branch reachable only when a user can be prompted never executes
   *       fenced, so it cannot be killed there. It is reported `survived` or `no-coverage` — and
   *       BOTH read as statements about the test suite ("your tests are weak here") when the truth
   *       is that the fenced path never ran the code.
   *   (b) `Confirm` does not skip its branch on the fenced path, it FORCES the default answer, so
   *       the non-default arm is the unreachable one there. `Message` is a no-op and changes
   *       nothing. `Page.RunModal` is different again: it ERRORS, which can fail a test for a
   *       reason unrelated to the mutant.
   *   (c) `mutationScore`'s denominator therefore includes sites that were unreachable by
   *       construction on the fenced path.
   *
   * MEASURED, so the caveat is neither alarmism nor complacency (`scripts/measure-gui-guarded.ts`,
   * run 2026-07-31 against one large partner app, 551 `.al` files):
   * **62 of 19,850 mutation sites — 0.3% — sit lexically inside a `GuiAllowed`- or
   * `Confirm`-guarded branch.** A lower bound (it does not follow calls), but not one hiding a
   * large category: the `if not GuiAllowed then exit;` shape that would guard a whole procedure
   * without any site being lexically inside occurs 3 times in those 551 files. The 5.7% figure the
   * same script reports as an upper bound is dominated by `Message`, which causes no
   * unreachability at all.
   *
   * On the client-services path (R69) the SAME `Confirm` site behaves differently: an unhandled
   * `Confirm` RAISES rather than returning its default, so a mutant inside a `Confirm` branch can
   * genuinely reach a different verdict there than it would fenced. That divergence is exactly why
   * this became a per-path array instead of one asserted fact — a reader comparing two verdicts
   * for the same mutant needs to know they may legitimately differ, not just that one of them is
   * "the" execution mode.
   *
   * A CARRIED verdict (`--resume`) gets its own entry too, even when its runner matches one this
   * run also measured directly — see `buildReport`'s grouping. It was not produced by this run, so
   * folding it into this run's own measured entry would understate what a resumed report actually
   * is: a composite of (at least) two sessions.
   *
   * Always non-empty, even on a run with zero outcomes (e.g. quarantined before scoring anything)
   * — this remains, in the ordinary case, a property of how LethAL runs rather than a per-run
   * measurement, so a run that measured nothing still reports its default (fenced) context with a
   * `verdictCount` of 0.
   */
  readonly executionContexts: readonly ExecutionContext[];
}

/** One entry in `ReportValidity.executionContexts` — see that field for the full rationale. */
export interface ExecutionContext {
  /** Which path produced these verdicts — see `RunnerKind` (store.ts). */
  readonly runner: RunnerKind;
  /**
   * Whether this path can prompt a user. No longer a literal `false`: R69 Phase 2 is the "future
   * path" the old single-object comment predicted, and the type had to change exactly because that
   * happened — a `boolean` cannot drift silently the way widening a comment alone could have.
   */
  readonly guiAllowed: boolean;
  /** The session kind mutants execute under on this path. */
  readonly clientType: string;
  /** How that is known — measured, inferred from the runner's shape, or (for a carried verdict)
   *  named as coming from an earlier run. Never a bare claim. */
  readonly basis: string;
  /** How many of this report's verdicts were produced under this context — the denominator a
   *  reader needs to judge how much of the score this context actually accounts for. */
  readonly verdictCount: number;
  /**
   * R586: the al-runner-v3 build THIS session's directly measured verdicts ran on, its `--version`
   * line (`alrunner 3.0.0-alpha.2 (91253f2d6)`). Absent on every other backend and on carried
   * entries, whose build belongs to the run they came from.
   */
  readonly runnerBuild?: string;
  /** R586: the sha256 of that v3 binary, on the same terms as `runnerBuild`. */
  readonly binarySha256?: string;
  /**
   * R807: the run seed LethAL pinned (`ALRUNNER_SEED`) and the build reported back, so a run can be
   * replayed with `--seed`. Absent when the build reports none (alpha.7 and older), on every other
   * backend and on carried entries. Optional, so an older report stays valid.
   */
  readonly runSeed?: number;
  /**
   * R857: `true` when every test of this run ran alone (`--isolate-tests`), so its verdicts are not
   * comparable with a default run's. Absent otherwise: a default report does not change.
   */
  readonly isolateTests?: true;
  /**
   * R907: `true` when this run's tests ran in a session without a client (al-runner v3
   * `--no-client`: `GuiAllowed()` false, as on BC's web-service path). Only on directly measured
   * al-runner-v3 entries, never on carried ones. Absent otherwise: a default report does not change.
   */
  readonly noClient?: true;
  /**
   * R938: the `--environment` al-runner v3 ran under and where the choice came from. A run
   * with no stated environment is refused, so there is no "unstated" value. Only on directly
   * measured al-runner-v3 entries. Optional, so an older report stays valid.
   */
  readonly environment?: {
    readonly value: "saas" | "onprem";
    readonly source: "config" | "launch.json";
  };
  /**
   * R956: the `alRunnerV3.license` file this run passed as `--license`: its path and the sha256 of its
   * bytes, never its contents. Only on directly measured al-runner-v3 entries, and only when set.
   */
  readonly license?: { readonly path: string; readonly sha256: string };
  /** PR-282: the `alRunnerV3.companies` this run passed as `--companies`. Only on directly measured al-runner-v3 entries, and only when set. */
  readonly companies?: string;
  /** PR-297: `alRunnerV3.refusedCutTail` was ON (the default since PR-347): a green test after a baseline-refusal cut, if one happened, was measured alone. The key does not say a cut happened. Only when on. */
  readonly refusedCutTail?: true;
  /** PR-256: `alRunnerV3.stopGroups` was ON: mutant requests carried per-entry stop groups. Only when on. */
  readonly stopGroups?: true;
}

/** PR-247: one row of `SessionReport.costlyTests.top`. */
export interface CostlyTestRow {
  readonly test: string;
  /** Mutants (final outcome, carried ones not counted) whose `coveringTests` name this test. */
  readonly coveredMutants: number;
  /** Test rows recorded under a mutant. The unmutated confirmation rows (the NONE confirm, the warm-kill replay, `confirmFoundNone`) are left out. */
  readonly runs: number;
  /** Their own time, charged as R963 does (own time, else the call's wall once per call, else `durationMs`). */
  readonly ownMs: number;
  /** `ownMs / totalOwnMs` (0 when `totalOwnMs` is 0). */
  readonly share: number;
  /** `ownMs / runs`. */
  readonly meanMs: number;
  readonly baselineMs?: number;
  /** Kills (final outcome) credited to this test: exactly ONE of the mutant's covering tests matches `.endsWith("." + killingTest)`. */
  readonly kills: number;
  /** `kills / coveredMutants`, 0 when no mutant is covered. */
  readonly killRate: number;
  readonly msUnderSurvivors: number;
}

/** PR-247: see `SessionReport.costlyTests`. */
export interface CostlyTests {
  /** `this-session`: `carriedMutants` carried mutants' earlier sessions are not in the stream, so their tests are not counted. */
  readonly scope: "whole-run" | "this-session";
  readonly carriedMutants: number;
  /** Summed over EVERY test, not just `top`. */
  readonly totalOwnMs: number;
  /** Kills whose `killingTest` matched more than one covering test (two codeunits sharing a method name): credited to nobody. */
  readonly ambiguousKills: number;
  /** The 20 tests with the most `ownMs`; ties by `test` (code units). */
  readonly top: readonly CostlyTestRow[];
}

/** R1461: see `SessionReport.notRunCauses`. */
export interface NotRunCauseGroup {
  readonly codeunit: string;
  readonly earlierTest: string;
  readonly changed: string;
  readonly name: string;
  readonly tests: readonly string[];
}
export interface NotRunCauses {
  readonly groups: readonly NotRunCauseGroup[];
  /** R1585: the tests al-runner refused because it could not run .NET, by cause. Absent when there are none. */
  readonly dotnet?: readonly DotnetRefusalGroup[];
  readonly notRecognised: readonly string[];
}

/** R272: one discovered test method — see `SessionReport.testMethods`. */
export interface TestMethodRecord {
  /** Qualified `Codeunit.method`, the name `coveringTests` and `reachedBy` use. */
  readonly name: string;
  /** Project-relative file, present when every discovered ref of this name agrees on it. */
  readonly file?: string;
  /** 1-based line of the method's name, present when every ref of this name agrees on the file
   *  and the line. */
  readonly line?: number;
  /** The name was discovered more than once (two `#if` arms, R403) at different places, so no
   *  single location is given: one of them is not in the build. */
  readonly lineAmbiguous?: true;
  /** The smallest per-test baseline duration from THIS session's COMPLETED baseline batches
   *  (`TestVerdict.measuredDurationMs`); a batch whose baseline aborted (quarantine) contributes
   *  nothing. Absent: not measured per test in a completed batch (a resume-reused baseline, a
   *  failing test, a backend that reports none). Displayed, never a ranking key (R272). */
  readonly baselineDurationMs?: number;
  /** R907: `true` when a COMPLETED baseline batch of THIS session recorded a passing baseline for
   *  this test that al-runner flagged (the pass rests on an unprobed assumption). Absent otherwise
   *  (unflagged, failing, resume-reused, another backend). Only al-runner sets it. */
  readonly baselineFlagged?: true;
  /** R949: `true` when this test's baseline pass came from an al-runner serve daemon without `flagged`, and LethAL
   *  cannot tell whether that build puts it on such rows (upstream issue 7954): UNKNOWN, never "unflagged".
   *  Like `baselineFlagged`, set only for a baseline that ran in THIS session: absent for a one-shot
   *  answer (see `baselineFlagged`), no pass, or a resume-reused baseline (a resumed report says
   *  nothing about the flag either way). */
  readonly baselineFlaggedUnknown?: true;
}

/** Per-procedure survivor rollup — see `SessionReport.survivorsByProcedure`. */
export interface SurvivorGroup {
  readonly file: string;
  readonly codeunitName: string;
  readonly procedureName: string;
  /**
   * R351: a renamed split member's arm names, as on its mutants' rows (`MutantOutcome.
   * coverageArmNames`). Without it two such groups of one file read the same, `procedureName: ""`.
   */
  readonly coverageArmNames?: readonly string[];
  readonly survived: number;
  readonly noCoverage: number;
  readonly killed: number;
  /**
   * `mutantCode`s of the survivors here: references into `mutants[]`, not copies. Deliberately
   * BARE, unlike the R231 lists: a procedure lives in one file and `planArtifacts` puts each file
   * whole into ONE batch, so this group's `file` already names its batch and the codes cannot
   * collide. `batch-budget.test.ts` fails if a file's specs ever span two batches.
   */
  readonly survivorCodes: readonly string[];
}

/** PR-671 §9: a run's prune summary (`on` mode). */
export interface BcReachPruneSummary {
  /** Spec §2's decision per batch and file: `act`, its expected net (ms), or why not (the file then runs as `plan`). */
  readonly qualification: readonly {
    readonly batchIndex: number;
    readonly file: string;
    readonly act: boolean;
    readonly netMs?: number;
    readonly why?: string;
  }[];
  /** Mutants with a decided drop, by rule; how many walks stopped; the checks that kept a decided stop from happening. */
  readonly counts: {
    readonly e0: number;
    readonly suffixC: number;
    readonly stopped: number;
    /** R1362: walks that stopped, then were re-walked in full (R1174): the prune saved nothing for these. */
    readonly rewalked: number;
    readonly notStoppedByCheck: Readonly<Record<string, number>>;
  };
  /** The baseline time of every test the stopped walks did not run (the skipped time). */
  readonly prunedMs: number;
  /**
   * R1289 item 6: per batch (index as a string), the E0 walks run unpruned because no covered run had attested the
   * batch yet (§3 step 6, r9). A batch whose E0 walks all ran unpruned bought nothing from the prune. Only nonzero rows.
   */
  readonly e0UnattestedByBatch: Readonly<Record<string, number>>;
  /** §4's audits, from every result: `match`, `mismatch` (with spec r8's unconfirmed ones), `inconclusive`. */
  readonly audits: {
    readonly walk: number;
    readonly batchEnd: number;
    readonly match: number;
    readonly mismatch: number;
    readonly unconfirmedMismatch: number;
    readonly inconclusive: number;
  };
  /** §5: after a mismatch, the `prune-unchecked` rows by file; re-run each file to check them. Absent without any. */
  readonly pruneUncheckedByFile?: Readonly<Record<string, number>>;
}

export interface SessionReport {
  readonly schemaVersion: number;
  /**
   * The report's own limits, in one place — see `ReportValidity`. Always present.
   */
  readonly validity: ReportValidity;
  /** R1587: present when the rechecks after the main pass have not ended (caveat `recheck-unfinished`): not a final report. */
  readonly recheckUnfinished?: RecheckUnfinished;
  /**
   * Survivors grouped by the procedure they live in, most survivors first.
   *
   * 86 survivors in one codeunit is more than anyone fixes at once, and they collapse into far
   * fewer procedures — one missing assertion commonly explains several. Grouping is the ranking
   * INPUT the run itself knows and a consumer would have to re-derive; the ordering policy stays
   * with the consumer, which is why there is no computed priority score here. A number like that
   * would be wrong for someone's context and trusted uncritically anyway.
   */
  readonly survivorsByProcedure: readonly SurvivorGroup[];
  /**
   * Test codeunit name → the project-relative file it was discovered in, for every test that ran
   * at baseline. Acting on a survivor means editing a test file; `coveringTests` carries qualified
   * `Codeunit.method` names, and this is how a consumer turns one into a path without grepping.
   * Indexed once at session level rather than repeated on every mutant.
   */
  readonly testFiles: Readonly<Record<string, string>>;
  /**
   * R272: every discovered test method, one per qualified `Codeunit.method` name, sorted by
   * `compareCodeUnits(name)`: where it is, and how long its baseline took. Absent on a report from
   * before R272. `lethal explain` lists a gap's covering tests from it (`gaps[].coveringTests`).
   */
  readonly testMethods?: readonly TestMethodRecord[];
  /**
   * PR-247: which tests take the mutation test time, from the session's `test-costs` event(s). Absent
   * when the stream has none (an older stream, or a session that ran no mutant test). A rarely-killing
   * test can be a mutant's only killer: this is a cost list, never a list of tests to remove.
   */
  readonly costlyTests?: CostlyTests;
  readonly backend: string;
  readonly authoritative: boolean;
  /**
   * R252: the coverage mode this run was configured with (`BackendCapabilities.coverage`), recorded
   * on purpose so a reader never has to infer it. `"none"` means no coverage was measured: every
   * mutant ran against every green test and no row carries a `coverageAttribution`. `lethal
   * explain` reads that absence as "coverage not measured" ONLY when this field says `"none"`.
   * Optional because reports written before R252 lack it; absent means "not recorded", never a
   * mode.
   */
  readonly coverageMode?: CoverageMode;
  /**
   * R907: the files that made LethAL turn coverage off for this whole run. Present only then, with
   * the `al-runner-v3-coverage-off` caveat; absent when coverage is on or was configured off.
   */
  readonly coverageOffFiles?: readonly string[];
  /**
   * PR-739 (R1354): the `--al-runner-measure` facts value (`none` or `pin:<id>`) when this run measured
   * an al-runner build. Present only then, with the `al-runner-v3-measure-mode` caveat.
   */
  readonly alRunnerMeasure?: string;
  readonly baselineGreen: boolean;
  readonly batches: number;
  readonly counts: {
    killed: number;
    survived: number;
    noCoverage: number;
    timeoutKilled: number;
    knownSurvivors: number;
    unstable: number;
    errors: number;
    deadlineExceeded: number;
  };
  /**
   * Mutation score: (killed + timeoutKilled) / (killed + timeoutKilled + survived).
   * Null when denominator is 0.
   * Both killed and timeout-killed count as observable misbehavior (design.md §6.7:
   * "Timeout counts as killed (mutation caused observable misbehavior, including
   * potential nontermination)").
   */
  readonly mutationScore: number | null;
  readonly mutants: readonly MutantOutcome[];
  /**
   * Baseline test methods (qualified `Codeunit.method`) that did NOT pass at
   * baseline — outcome `fail`/`error` (spec §9). A web-service session cannot
   * open TestPages, and an unsupported test type surfaces exactly this way; a
   * genuinely broken test is indistinguishable by outcome, so the honest label
   * is "did not pass at baseline", not a hard "unsupported" claim. Any mutant
   * covered ONLY by one of these is recorded `error` (score-excluded) with a
   * named note rather than a silent `no-coverage` false-negative. Always
   * present; empty when the whole baseline passed. Deduped, sorted.
   */
  readonly unsupportedTests: readonly string[];
  /**
   * Files never instrumented because no object they declare can carry the selector-var guard
   * (R5 — see `NotInstrumentedFile`). See `CAVEAT_INTERPRETATIONS["uninstrumentable-files"]` for
   * what this means to a reader.
   *
   * Always present; `files` is empty and `fileCount`/`siteCount` are 0 when nothing was skipped.
   * `totalFiles` is every `.al` source file `generateMutationSet` scanned (the denominator for
   * judging how much of the project `files` represents) — it is NOT the same as `batches` or any
   * other count already in this report.
   */
  readonly notInstrumented: {
    readonly totalFiles: number;
    readonly fileCount: number;
    readonly siteCount: number;
    readonly files: readonly NotInstrumentedFile[];
  };
  /**
   * R144: sites an operator matched that are NOT inside executable AL, and which LethAL therefore
   * refuses to mutate — see `DeclarativeSiteFile` and
   * `CAVEAT_INTERPRETATIONS["declarative-sites-dropped"]`.
   *
   * Always present; `files` is empty and both counts are 0 when the project has no such surface.
   * That zero is MEASURED, not defaulted, which is the whole reason the field exists: the count
   * used to live in one `warn(...)` on stderr, where a reader of a report could not tell a project
   * with no declarative surface from one where LethAL silently declined 154 sites, and no gate
   * could pin either. Same shape and same reason as `notInstrumented` (R5).
   *
   * `siteCount` counts SPECS, not source positions — see `DeclarativeSiteFile.sites`.
   */
  readonly declarativeSites: {
    readonly siteCount: number;
    readonly fileCount: number;
    readonly files: readonly DeclarativeSiteFile[];
  };
  /**
   * Every site or file LethAL deliberately did not mutate, in ONE record keyed by reason, the
   * merge of `notInstrumented` and `declarativeSites`, which remain as views derived from it.
   *
   * OPTIONAL, deliberately. R157's rule is that an added optional field is free and an added
   * REQUIRED field is a new shape and bumps `REPORT_SCHEMA_VERSION`; `declarativeSites` and
   * `preprocessorSymbols` were both added as required while this number stayed 2, which is why an
   * archived v2 report is rejected by the published v2 schema. This field becomes required in the
   * same release that DELETES the two views, so the removal costs one bump instead of two.
   */
  readonly excludedSites?: ExcludedSites;
  /**
   * R41: the `--only` narrowing this run was asked for, if any. Absent means the whole project
   * was considered. See `CAVEAT_INTERPRETATIONS.narrowed` for what this means to a reader.
   *
   * Present for the same reason `notInstrumented` is: a report that recorded the score but not
   * the narrowing would be indistinguishable from a full run at the same number — and would stay
   * that way in the `--out` JSON, long after the console line scrolled away.
   *
   * `excludedFileCount` counts FILES, never sites: the sites in an excluded file are never
   * generated, so their number is not something this run measured (see
   * `MutationSetResult.excludedByOnly`).
   */
  readonly only?: {
    readonly patterns: readonly string[];
    readonly excludedFileCount: number;
  };
  /**
   * R221: the `--exclude` narrowing this run was asked for, if any. Absent means nothing was
   * excluded by pattern.
   *
   * Present for the same reason `only` is, and the reasoning is if anything sharper here. A report
   * that recorded the score but not the exclusion would be indistinguishable from a full run at
   * the same number, and an exclusion is the narrowing a reader is LEAST likely to remember: it is
   * the one people set once in a config and stop thinking about.
   *
   * `excludedFileCount` counts FILES and is counted apart from `only.excludedFileCount`, so a run
   * that used both flags says which one dropped what.
   */
  readonly exclude?: {
    readonly patterns: readonly string[];
    readonly excludedFileCount: number;
  };
  /**
   * R127: the `--operator` narrowing this run was asked for, if any. Absent means every registered
   * operator contributed. See `CAVEAT_INTERPRETATIONS["operator-narrowed"]`.
   *
   * `names` are the RESOLVED registered names, so a report never records an abbreviation a later
   * reader would have to guess at. `excludedSiteCount` counts SITES, not files, and unlike
   * `only.excludedFileCount` it is a number this run genuinely measured — every operator still ran
   * over every admitted file and the filter dropped the specs afterwards (see
   * `MutationSetResult.excludedByOperator`).
   */
  readonly operators?: {
    readonly names: readonly string[];
    readonly excludedSiteCount: number;
  };
  /**
   * Issue #19 (R227): the line filter this run was asked for (`--lines`, `--changed-since`), if
   * any. `ranges` are project-relative, 1-based and inclusive; `excludedSiteCount` counts the
   * post-dedup sites on other lines. See `CAVEAT_INTERPRETATIONS["line-narrowed"]`.
   *
   * GH-25: `changedSince` is present exactly when `--changed-since` was given, and names what the
   * diff ran against: the ref as given, the full `git merge-base <ref> HEAD` sha the working tree
   * was diffed from, the untracked `.al` files that counted whole, and (R1525) the changed test files, absent when not checked.
   */
  readonly lines?: {
    readonly ranges: readonly LineRange[];
    readonly excludedSiteCount: number;
    readonly changedSince?: ChangedSinceSource;
  };
  /**
   * PR-171 (R1122): the `--confirm-from` narrowing, if any. The run deployed only the mutants whose
   * identity key is in `selected` (the noted v3 survivors, v3's R609 no-coverage rows, and a seeded
   * sample of unnoted survivors), so its score covers those ONLY. `lethal confirm-merge` joins this
   * report to the v3 one on those keys. Absent on every other run, so an older report validates
   * unchanged. Raises the `narrowed` caveat.
   */
  readonly confirm?: ConfirmRecord;
  /**
   * PR-556 (R1279, `--hybrid-from`, EXPERIMENTAL): the hybrid gate's record. This report holds ONLY what BC measured;
   * a mutant the gate trusted (and the audit did not draw) has no row here, so its score covers the BC rows only.
   * `lethal hybrid-merge` joins it with the v3 report and recomputes every decision. Absent on every other run.
   * Raises the `narrowed` caveat.
   */
  readonly hybrid?: HybridRecord;
  /**
   * `--changed-tests`: which tests changed since an older full run, and what they decide now. `mutants` holds those a
   * changed test killed then, measured with every covering test; `answers` those measured with the changed tests alone,
   * which have no verdict. `mutationScore` is null. Absent on every other run. Raises the `narrowed` caveat.
   */
  readonly changedTests?: ChangedTestsRecord;
  /**
   * PR-671 §9: the bcdev reach prune in `on` mode (EXPERIMENTAL). Absent on every other run, `shadow` and `plan`
   * included, and on an `on` run in which no file was decided (no mutant with covering tests). Each mutant's own part
   * is `MutantResult.prune`.
   */
  readonly bcReachPrune?: BcReachPruneSummary;
  /**
   * R45: the `--tests-only` narrowing, if any. Absent means the whole suite ran at baseline. See
   * `CAVEAT_INTERPRETATIONS["tests-narrowed"]` for what this means to a reader.
   *
   * Carried SEPARATELY from `only` — this field, not that one, is what the `tests-narrowed`
   * caveat flags. A reader comparing two runs must be able to see that one of them could not
   * have killed everything the other did.
   */
  readonly testsOnly?: readonly string[];
  /**
   * R31: tests the source declares that the SERVER returned no result for. Absent when every
   * discovered test produced a result. See `CAVEAT_INTERPRETATIONS["stale-test-app"]` for what
   * this means to a reader.
   *
   * Present because the symptom is badly disguised and has cost two debugging sessions before
   * this field existed.
   */
  readonly staleTestApp?: { readonly missingTests: readonly string[] };
  /**
   * R35: baseline tests BC refused on PERMISSIONS — a strict subset of `unsupportedTests`. See
   * `CAVEAT_INTERPRETATIONS["tests-permission-refused"]` for what this means to a reader and the
   * fix.
   *
   * Measured A/B, 2026-07-26 (see `permission-canary.ts`): two probe codeunits identical except
   * that property, same app, same tables, same server — omitted (AL's Restrictive default) is
   * refused, `Disabled` succeeds, on every path through `Test Runner - Mgt` 130454.
   *
   * KNOWN LIMITATION — the detector matches BC's ENGLISH refusal text, so on a non-English server
   * this field is absent even when refusals occurred, and the affected tests appear only under
   * `unsupportedTests`. That is a silent MISS, never a wrong answer. See ROADMAP R66.
   *
   * Absent when nothing was refused (or when the refusals could not be recognised).
   */
  readonly permissionsRefused?: {
    readonly tests: readonly string[];
    /** The fix, stated once here rather than repeated per mutant. */
    readonly diagnosis: string;
  };
  /**
   * R69: baseline tests refused because they open a `TestPage`, which the fenced session
   * (`GuiAllowed=No`, `ClientType=ODataV4`) cannot create a test service for. R909 added Linux BC's
   * plain-CLR page refusal, and R1135 (PR-215) a report request page ("cannot be used in background
   * or server sessions"); `diagnosis` names whichever kinds are present. Also a strict subset
   * of `unsupportedTests`. See `CAVEAT_INTERPRETATIONS["tests-testpage-unsupported"]` for what
   * this means to a reader.
   *
   * MEASURED 2026-07-31 on Cronus281 (`fixtures/sandbox-probes`, codeunit 79218), and the
   * measurement corrected the original filing: the platform REFUSES in 87 ms rather than hanging.
   * Sized on a real project: 9 of a partner project's 104 test files declare a `TestPage`.
   *
   * Absent when no test hit the refusal.
   */
  readonly testPageUnsupported?: {
    readonly tests: readonly string[];
    /** The explanation, stated once here rather than repeated per mutant. */
    readonly diagnosis: string;
  };
  /**
   * R-236c: tests LethAL did not send because each has a reachable call that may open a TestPage
   * (see `CAVEAT_INTERPRETATIONS["tests-testpage-refused"]`). NOT part of `unsupportedTests` or of
   * `validity.baselineTests.failing`: nothing ran. Absent when no test was refused.
   */
  readonly testPageRefused?: {
    readonly tests: readonly string[];
    readonly diagnosis: string;
  };
  /**
   * R1486 (upstream #11038): on an al-runner run, tests LethAL did not send because each reads a page part after a host
   * field edit (see `CAVEAT_INTERPRETATIONS["tests-stale-part-refused"]` and `stale-part-scan.ts`). NOT part of
   * `unsupportedTests` or of `validity.baselineTests.failing`: nothing ran. Absent when no test was refused.
   */
  readonly stalePartRefused?: {
    readonly tests: readonly string[];
    readonly issue: "#11038";
    readonly diagnosis: string;
  };
  /**
   * PR-36 (R1048, upstream #8160): on an al-runner-v3 run, the tests al-runner passes that BC, as LethAL runs it, would refuse
   * under the Restrictive default (see `CAVEAT_INTERPRETATIONS["tests-restrictive-default-at-risk"]` and
   * `restrictive-default.ts`), and the verdicts resting on them. LABELS ONLY: no verdict, count or `mutationScore` moves.
   * Absent when the session's scan found no such test (or the backend is not al-runner-v3).
   */
  readonly restrictiveDefault?: {
    readonly issue: "#8160";
    /** Each test with its tier: `firm` (first access an Insert or Modify), `uncertain-write` (a DeleteAll, ModifyAll,
     *  Delete or Rename), `uncertain-read` (a read). */
    readonly tests: ReadonlyArray<{
      readonly test: string;
      readonly tier: "firm" | "uncertain-write" | "uncertain-read";
      readonly firstAccess: string;
    }>;
    /** Kills (`killed`, `timeout-killed`) whose killing test is one of `tests`, by mutant ref. A kill with no recorded killing
     *  test, or no covering tests (an older carried row), cannot be resolved and is not listed. */
    readonly kills: readonly string[];
    /** Kills whose killing test's method name matches both an at-risk covering test and a safe one (not counted above). */
    readonly killsAmbiguous: readonly string[];
    /** Survivors whose every covering test is one of `tests`: on BC those tests would be red, leaving the survivor with no
     *  covering test. A survivor with a safe covering test still survives on it, and is not listed. */
    readonly survivors: readonly string[];
    readonly diagnosis: string;
  };
  /**
   * PR-307 (R1168): the tests of the run's final list that can change with the session kind (a client session or a headless
   * one): `handlers` (binds HandlerFunctions), `testpage` (al-runner-v3: the TestPage scan refuses it), `unreadable`
   * (al-runner-v3: the scan could not read it; `scanError` is its text). LABELS ONLY. Absent when no test is sensitive. The
   * caveat `session-kind-mismatch` is present when this run's backend kind differs from the config's `ciSessionKind`.
   */
  readonly sessionKindSensitiveTests?: ReadonlyArray<{
    readonly test: string;
    readonly reasons: ReadonlyArray<"handlers" | "testpage" | "unreadable">;
    readonly scanError?: string;
  }>;
  /**
   * R658: baseline tests that ran past `--baseline-timeout-ms` (`budgetMs`) and that LethAL
   * stopped on the server (see `CAVEAT_INTERPRETATIONS["baseline-test-stopped"]`). They are
   * `timeout` rows, so not in `unsupportedTests`. Absent when no baseline test was stopped. A
   * baseline holding one is never saved for `--resume` reuse, so it always names this run's tests.
   */
  readonly baselineStopped?: {
    readonly tests: readonly string[];
    readonly budgetMs: number;
  };
  /**
   * PR-381 (R1197), PR-387: the baseline tests the backend did not run to a verdict: refused (v3
   * NotRun, or a BC TestPage or permission refusal), timed out or stopped by LethAL, skipped, or a body
   * that never ran. Not a test that ran and failed (those are in `unsupportedTests`). Written on every
   * al-runner-v3 and bcdev report (`[]` when there are none): a report without it predates it, and a
   * reader says "not recorded in this report". Sorted qualified test names.
   */
  readonly notRunAtBaseline?: readonly string[];
  /**
   * R1461: why the `notRunAtBaseline` tests were not run, read from the head of v3's refusal text (the tail is never
   * read). Present on an al-runner-v3 report when `notRunAtBaseline` is non-empty. A group is the tests refused
   * because one earlier test of their codeunit changed one number sequence or isolated storage key; `notRecognised`
   * holds every other test of the list (timeouts, other refusals, a reworded text). `dotnet` (R1585) holds the tests
   * refused because al-runner could not run .NET. Groups add up with `dotnet` and `notRecognised`
   * to `notRunAtBaseline` exactly (the fold throws otherwise). Groups sorted by size descending, then by codeunit,
   * earlier test and name; every test list sorted. A regrouping of names already listed: no verdict moves.
   */
  readonly notRunCauses?: NotRunCauses;
  /**
   * R1590: al-runner v3 did not know the .NET version of `build` and runs .NET calls with `dotnet`, the version of `usedBuild`.
   * `flaggedTests` names the baseline tests that al-runner flagged, whatever their outcome: every one that called .NET is among
   * them, and it flags tests for other reasons too. Absent: not known, because al-runner first said it after a baseline (a .NET
   * call under a mutant, or a baseline of an earlier run). The caveat `nearest-dotnet-version` comes with it unless the list is
   * empty. The whole field is absent when al-runner did not say so. A run that uses results of an earlier one keeps that run's note.
   */
  readonly nearestDotnet?: NearestDotnetNote;
  /**
   * PR-556 (R1279): the baseline tests that PASSED in every baseline batch they ran in, with a known R907 flag state
   * (a pass R949 marks `baselineFlaggedUnknown` is left out). The hybrid gate's v3 red set is every test in scope
   * minus these. Written on al-runner-v3 and bcdev reports; absent on an older report, which the gate refuses.
   * Sorted qualified test names.
   */
  readonly baselinePassed?: readonly string[];
  /**
   * R1583: the baseline tests that ran and did not pass, in at least one batch, and that were run to a verdict in every
   * batch. They judge no mutant, like the ones in `notRunAtBaseline`. Written on every al-runner-v3 and bcdev report (`[]`
   * when none). A report without it is older: a surviving row without `unjudged` then means "not known". On bcdev-client a
   * test here is in `notRunAtBaseline` too. Sorted qualified test names.
   */
  readonly failedAtBaseline?: readonly string[];
  /**
   * PR-381 (R1197), R1583: present when a `survived` or `known-survivor` row stands beside a test that was not run at
   * baseline or failed there (caveat `survivors-beside-unrun-tests`); see `notRunSurvivors`. `unjudged` counts the rows by
   * `MutantOutcome.unjudged`. `sharingACodeunit` is absent when
   * coverage is off, `onlyAloneTests` (R1406) when it is 0. R1530: `markedSurvivors` and its parts count the survivors
   * marked as possibly false; absent means not known, never none.
   */
  readonly survivorsBesideUnrunTests?: NotRunSurvivors;
  /**
   * R1583: what did not fit when `MutantOutcome.unjudged` was worked out (caveat and warning `unjudged-mismatch`): a bug in
   * LethAL. The surviving rows of the named batch, or of the whole run, read `not-known`. Absent: everything fitted.
   */
  readonly unjudgedMismatch?: readonly UnjudgedMismatch[];
  /**
   * R72: KILLED mutants whose site carries a recognised platform kill mechanism, or (R1121) whose
   * killing failure text matches a `PLATFORM_FAILURE_TEXT_MECHANISMS` entry — a SCREEN over the
   * kills, not a classification of them. See `CAVEAT_INTERPRETATIONS["platform-artifact-kills"]`
   * for what this means to a reader, and `platform-artifact-kills.ts` for what it deliberately
   * cannot see. A mutant can be listed under two mechanisms; `killedCount` counts it once.
   *
   * Absent when no killed mutant carries one. That is NOT the statement "every kill was earned by
   * an assertion": only a few operators tag sites, the text table knows one message, and R82's arm
   * E is a live example of a platform-produced kill that nothing here screens.
   *
   * The verdicts do not move and `mutationScore` is unchanged — deliberately, per design §6.7's
   * timeout precedent. Re-scoring on a diagnosis would invalidate every frozen gate figure and
   * every committed campaign baseline.
   */
  readonly platformArtifactKills?: {
    /** Killed mutants screened, across every mechanism below. */
    readonly killedCount: number;
    readonly byMechanism: ReadonlyArray<{
      readonly mechanism: string;
      /** R231 `<batchIndex>/<mutantCode>` ids (`mutantRef`), sorted by batch then code: a
       *  stable list a gate can assert on. */
      readonly mutants: readonly string[];
      /** What this mechanism IS, from `PLATFORM_FAILURE_TEXT_MECHANISMS` or
       *  `PLATFORM_KILL_MECHANISM_EXPLANATIONS`, or a bare marker when
       *  the run's manifest carried a tag this build has no explanation for (an older/newer engine
       *  wrote it). Naming the unknown tag beats dropping the mutant from the screen silently. */
      readonly explanation: string;
    }>;
    /** The hedge and the instruction, stated once rather than per mutant. */
    readonly diagnosis: string;
  };
  /**
   * R121: how many kills were NOT produced by a test assertion — a 100%-recall SCREEN, never a
   * classification. See `assertion-screen.ts` for the corpus it was scored against, the three rules
   * that were refuted with numbers instead of argument, and why nothing here is shippable as a
   * classifier.
   *
   * Present whenever the run produced at least one kill, INCLUDING when nothing was flagged: absence
   * would make "checked, and every kill came from an assertion" indistinguishable from "not
   * checked". The `kills-without-assertion` caveat is pushed only when something WAS flagged.
   *
   * `discrimination` is not decoration. The same `flagged` number means opposite things on a suite
   * using an assertion library and on one raising via bare `Error(...)`, and only that field tells
   * them apart. Read it first.
   *
   * Verdicts do not move and `mutationScore` is unchanged (R72's discipline).
   */
  readonly assertionScreen?: {
    /** Kills considered — `killed` plus `timeout-killed`, which is the population the rule was
     *  scored over. */
    readonly kills: number;
    /** Kills carrying failure text the rule could look at. */
    readonly killsWithText: number;
    /**
     * Kills with NO recorded failure text. The rule says nothing about these, and they are counted
     * separately rather than folded into either side: the corpus the rule was measured on carried
     * text on every kill, so applying it to a textless kill would be using it outside its
     * measurement.
     */
    readonly killsWithoutText: number;
    /** Kills whose failure text carries no `Assert.` prefix. */
    readonly flagged: number;
    /** R231 `<batchIndex>/<mutantCode>` ids of those, sorted by batch then code. */
    readonly flaggedMutants: readonly string[];
    readonly discrimination: AssertionScreenDiscrimination;
    /** What `discrimination` means here, so a reader who has only this block still knows. */
    readonly discriminationNote: string;
    /**
     * R101(f): flagged kills carrying al-runner's own `out-of-scope: ` marker — the runner refusing
     * an API rather than any test noticing anything. A named subset because it is the ONE signal
     * anyone has found for this problem that does not localise (R66): al-runner emits it in a fixed
     * structural form rather than from BC's message table. al-runner-only, so it is a subset and
     * not the answer.
     */
    readonly runnerRefusals: number;
    /** R231 `<batchIndex>/<mutantCode>` ids of those, sorted by batch then code. */
    readonly runnerRefusalMutants: readonly string[];
    /** The hedge and the instruction, stated once rather than per mutant. */
    readonly diagnosis: string;
  };
  /**
   * R59: tests that PASSED on the bc-dev-mcp hub (they are in the green set, or they would not
   * have been covering tests) and then FAILED, unmutated, on the fenced runner that produces
   * every verdict. Present only in a hub coverage mode (`procedure`/`line`); in `fenced`/`none`
   * there is one runner and the field would be meaningless. See
   * `CAVEAT_INTERPRETATIONS["runner-disagreement"]` for what this means to a reader.
   */
  readonly runnerDisagreement?: {
    readonly tests: readonly string[];
    readonly explanation: string;
  };
  /**
   * R47: present when this run was assembled with `--resume`, naming the prior run it drew from and
   * how many verdicts it carried instead of measuring. See `CAVEAT_INTERPRETATIONS.resumed` for
   * what this means to a reader.
   *
   * Recorded because a resumed report is a composite: `carriedMutants` verdicts were measured
   * against a DIFFERENT published artifact, in a different session, possibly against a differently
   * behaving environment. Everything that could drift with the source is pinned — a carried verdict
   * only attaches to a mutant whose `astHash` still matches, and a resume across differing
   * `--only`/`--tests-only` scopes is refused outright — but "the environment was the same" is not
   * something LethAL can check, so it says what it did instead of implying one measurement.
   *
   * `carriedMutants: 0` with a `runId` present is meaningful and not a bug: the prior run had
   * nothing carryable (every verdict was an `error`, or every identity key collided), and the
   * reader should see that the resume bought nothing rather than assume it worked. R1505: a carried
   * survivor that the shaped recheck killed is this run's row and is not counted, so with
   * `shapedRecheck.killed` above 0 the count can also be 0 for that reason. So it can with `carriedThenLost` (R1617).
   */
  readonly resumedFrom?: {
    readonly runId: number;
    readonly carriedMutants: number;
    /**
     * R1617: verdicts that were carried and then became an `error`, because this run lost their batch (a lost lease, for
     * example). They are not in `carriedMutants`. Absent when there are none.
     */
    readonly carriedThenLost?: number;
    /**
     * R53: mutants NOT re-run because a prior run's execution of them stranded the tier. See
     * `STRANDED_SKIP_INTERPRETATION` for what a non-zero value means to a reader.
     */
    readonly skippedStranded: number;
    /**
     * PR-559 (R1280): the BC build (installed Base Application version) and LethAL Control version the RESUMED run
     * was measured on: the build every carried row comes from. A resume across another build or control version is
     * refused, so they equal this report's own `bcBuild`/`controlVersion`; recorded, never inferred. Absent when the
     * prior run recorded none (a session without a lease, or a non-BC backend).
     */
    readonly bcBuild?: string;
    readonly controlVersion?: string;
  };
  /**
   * PR-559 (R1280): the BC build (installed Base Application version, read by app id) and the LethAL Control version
   * this session started on. Absent on a session without a lease, on a non-BC backend, and when the server did not
   * answer (a resume of such a run is refused).
   */
  readonly bcBuild?: string;
  readonly controlVersion?: string;
  /**
   * Wall-clock cost of this run, split into the phases that scale differently — the whole point
   * of recording it. `deploy` scales with PROJECT size (every file compiles, whether or not it
   * was mutated); `mutants` scales with MUTANT count; `baseline` is a fixed per-batch toll. A
   * single total cannot be extrapolated because those three move independently: a `--only` run
   * over 163 mutants pays nearly the same deploy as one over 11,777.
   *
   * `mutantsMs` is the summed per-mutant TEST time (`SessionOutcome.durationMs`), so
   * `totalMs - deployMs - baselineMs - mutantsMs` is the orchestration overhead — activation
   * calls, lease renewals, coverage filtering, store writes. A rise there with the other three
   * flat is the signature of a fencing or lease regression, which no verdict count would show.
   *
   * All values are milliseconds, always present (0, never absent, when a phase did not run —
   * an absent tally and a measured zero must never look alike, the same rule
   * `untargetedTriggerCount` follows).
   */
  readonly timings: {
    readonly totalMs: number;
    readonly generateMutationSetMs: number;
    readonly deployMs: number;
    readonly baselineMs: number;
    readonly mutantsMs: number;
    /** Per-mutant test time across every scored mutant, for extrapolating a larger run.
     *  `count` counts mutants that actually ran (durationMs > 0), not every recorded outcome. */
    readonly perMutant: {
      readonly count: number;
      readonly meanMs: number;
      readonly medianMs: number;
      readonly p95Ms: number;
      readonly maxMs: number;
    };
    /**
     * PR-599 (R1300): every call the mutants scored this session cost, summed by role over the `mutants` that carry
     * `costMs`, with `perMutantMeanMs` the mean of each one's total. `perMutant` above reads only the covering calls,
     * which on bcdev E-Docs half B were 53% of the mutant phase. Absent when no mutant carries a cost.
     */
    readonly costByRoleMs?: MutantCostMs & {
      readonly mutants: number;
      readonly totalMs: number;
      readonly perMutantMeanMs: number;
    };
  };
  /**
   * Table trigger mutants that took `coverageFilter`'s FALLBACK 2 — "coverage places this
   * nowhere at all, so run every green test" (`selection.ts`; summed over every batch). See
   * `CAVEAT_INTERPRETATIONS["untargeted-triggers"]` for what this means to a reader.
   *
   * The only signal distinguishing precise trigger attribution (FALLBACK 1, object-level) from
   * giving up, and it is invisible in the verdicts: on a suite where most tests touch the table,
   * running the right tests and running all of them produce the same kills. Commit `0a463fd`
   * deliberately made this branch rare by feeding member-less coverage observations into
   * `byObject`; a regression that re-emptied `byObject` would silently restore the old behaviour
   * with every aggregate count and every per-mutant verdict unchanged. It reached only a
   * `console.warn` before, which no gate can assert — hence a report field.
   *
   * 0 on a backend declaring `coverage: "none"` (al-runner) — no coverage filtering happens
   * there at all, every mutant runs every green test by construction, and no mutant reaches any
   * fallback. Read it only alongside `backend`.
   */
  /**
   * R101(c): the AL preprocessor symbols this run compiled the target WITH. ALWAYS present, and `[]`
   * is a real answer rather than a missing one — it means every `#else` branch was selected.
   *
   * MEASURED 2026-08-09 (`scripts/r101c-define-probe/`): with a symbol undefined, `alc` does not
   * fail; it compiles the other branch cleanly and emits a different artifact. And the AST layer
   * does not evaluate `#if` at all, so mutants are generated in BOTH branches and the ones in the
   * dropped branch are deployed-but-unreachable, landing as `survived`/`no-coverage` — verdicts that
   * read as statements about the test suite and are not.
   *
   * So this field is the answer to "which program did you score?", and a report without it could not
   * answer it at all.
   */
  readonly preprocessorSymbols: readonly string[];
  /**
   * R381: the target's EFFECTIVE build symbols: the set the BUILD used, the one `evaluateArms`
   * decided `compiled-out` sites with. Sorted and de-duplicated. It is `preprocessorSymbols` (the
   * CONFIG set) plus the target `app.json`'s symbols, plus on al-runner its predefined ones.
   * Written on EVERY new report, `[]` included: `[]` means "built with no symbols", and absent
   * means a report from before R381. (Unlike `testBuildSymbols`, which is written only when
   * non-empty.) It is the same value the store keeps as `runs.build_symbols`.
   */
  readonly buildSymbols?: readonly string[];
  /**
   * R325: the identity scheme (`IDENTITY_SCHEME`, `@lethal/schemata`) every identity key in this
   * report was made under. A key read from another report, a store or a marks file is comparable
   * with these only under the same scheme: an engine change that renumbers ordinals can hand an old
   * key to a different mutant with the source unchanged.
   *
   * Always written. OPTIONAL in the type, and so in the published schema, only because reports
   * archived before R325 do not carry it (R157: an added required field is a new shape). Absent
   * reads as scheme 1.
   */
  readonly identityScheme?: number;
  /**
   * R274: sha256 of the source the report's positions refer to: `hashSourceSnapshot` over the
   * snapshot generation parsed, with the config's `preprocessorSymbols` (baseline-snapshot.ts). A
   * hash, never source. `lethal explain --project <dir>` recomputes it over `<dir>` and refuses to
   * render source on any difference. Absent on a report from before R274.
   */
  readonly sourceSha256?: string;
  /**
   * PR-556 (R1279): `hashSourceSnapshot` over the TEST project's source, the same way on every backend (unlike the
   * published test app's identity), so a hybrid run can refuse a v3 report made from another test source. Absent when
   * the test project could not be read, and on an older report: the hybrid gate refuses either.
   */
  readonly testSourceSha256?: string;
  /**
   * R1567: every file of the app and of the test project that may be built in, besides `.al` and app.json (layouts,
   * translations, resources): project path to sha256. `null`: not known, because they could not be read, or because
   * they, the AL compiler or a DLL it uses changed during the run (for a change, a warning names it). `--confirm-from`
   * and `confirm-merge` refuse a difference, a `null` and an absence. Absent on a report from before R1567.
   */
  readonly otherFiles?: OtherFiles;
  /**
   * R1574: the LethAL that made this report. `--confirm-from`, `confirm-merge`, `--hybrid-from` and `hybrid-merge` refuse
   * another `sourceSha256`, a `null` and an absence. Absent on a report from before R1574.
   */
  readonly lethal?: LethalBuild;
  /**
   * The packages that the test app and the app under test need, directly or through another package, with the version
   * this run used. `confirm-merge` and `hybrid-merge` name the ones that differ between the two runs, and refuse
   * nothing. Microsoft's packages are compared by version only. For the others the AL source files are compared too, when
   * both packages hold them; a change in a layout, a permission file or the manifest alone is not seen. Absent when the
   * run could not prove which test app it ran or could not read a package, when the check after the last test
   * warned `installed-apps-changed-during-run`, and on an older report: "not known".
   */
  readonly dependencyPackages?: DependencyPackages;
  /**
   * al-runner v3 with `LETHAL_V3_FRESH_SERVE_SAMPLES=1`: one entry per baseline that one daemon ran whole codeunits for.
   * LethAL compares a few test codeunits of such a baseline with another run of them. `compiledTwice` names those whose other
   * run compiled the app again, `secondRunOnly` those whose other run may have read a stored compile. `dropped`: that
   * baseline was thrown away before any of it was used (a comparison differed, for one); all of them then compile the app
   * again before a mutant is judged. Absent without the switch, and when this run made no such baseline (it was reused, or every test ran alone).
   */
  readonly baselineCrossChecks?: readonly BaselineCrossCheck[];
  /**
   * PR-558 (N9): `alSourceSetSha256` (published-test-app.ts) over the local test folder's .al files: a CONTENT set,
   * paths ignored, so it compares with `publishedTestAlSetSha256`. Absent when the folder could not be read.
   */
  readonly testAlSetSha256?: string;
  /**
   * PR-558 (N9): the same over the .al entries of the test app the server serves (bcdev: the app BC actually runs).
   * Absent on a backend that fetches nothing (al-runner), and when the package was not read or holds no source
   * (R932). The hybrid gate compares v3's `testAlSetSha256` with BC's `publishedTestAlSetSha256` and refuses either
   * a difference or an absence.
   */
  readonly publishedTestAlSetSha256?: string;
  /**
   * PR-556 (R1279): al-runner-v3 only. Every setting that can move a v3 verdict, under the name resume's session
   * fingerprint gives it (`SessionFingerprintInput`); a key is present only when on, and `v3Environment`,
   * `v3License` (a sha256) and `v3Companies` carry their values. The hybrid gate's proven configuration includes it.
   * Absent on another backend and on an older report (which the gate refuses).
   */
  readonly v3Settings?: Readonly<Record<string, string | boolean>>;
  /**
   * R565: every report the project calls through `Report X` but does not declare, as looked up in
   * the dependency packages for R555's preset-writer rule (`kind` "report"), each reportextension of
   * it read beside it ("extension"), and each package that could not be used ("package"). An
   * outcome other than `ok` was also named in a `dependency-report-source-unavailable` warning, and
   * such a report is checked against what was read, as before R565. Names, paths and hashes, never
   * source. Always written (`[]` when the project calls no outside report); absent on a report from
   * before R565.
   */
  readonly dependencyReportSources?: readonly DependencyReportSourceRecord[];
  /**
   * R565: sha256 over `dependencyReportSources` (`dependencySourceDigest`). History and resume carry
   * a verdict by identity key only when it equals the recorded run's (rule 1 of `carryRecord`).
   * Absent on a report from before R565.
   */
  readonly dependencySourceSha256?: string;
  /**
   * R1131: the start WorkDate (an ISO date) the FIRST batch's baseline ran under, as control app 1.0.0.28
   * returns it. Every later answer on a bcdev run is compared with its batch's baseline date, and a
   * mismatch is an `error` / `workdate-changed` row. Written on every bcdev run outside hub mode; absent on
   * al-runner, in hub mode (`coverageMode: "procedure"`, whose baseline answers carry no date), and on a
   * report from before R1131. In a demo company it is the last G/L posting date; otherwise today.
   */
  readonly baselineWorkDate?: string;
  /**
   * R443: sha256 of this run's identity numbering OUTPUT (`numberingDigestOf`, selection.ts): every
   * numbered site with its ordinal. Two runs with equal digests give every key to the same mutant.
   * An equivalence mark copies it (`lethal explain` prints the mark), and a later run matches the
   * mark by key only when its own digest is equal. Written together with `twinSites` and
   * `carryHidden`; absent on a report from before R443.
   */
  readonly numberingDigest?: string;
  /**
   * R443: R-391's twin sites (`twinSitesOf`, the value `runs.twin_tuples` records): each
   * `<file>\u0000<tuple>` pair whose tuple occurs more than once in that file, over every numbered
   * site, reserved ones included. Recorded at generation, never recounted from `mutants`, which a
   * line filter or an interrupted run leaves short.
   */
  readonly twinSites?: readonly string[];
  /**
   * R443: R442's record of what this run numbered no ordinal for (`runs.carry_hidden`): coarse
   * tuples of sites it generated but did not number (a line filter, a header refusal) and files it
   * hid whole (`--only`, `--exclude`, a refusal). A mutant matching either may have a twin the
   * numbering never saw, so `lethal explain` does not call it a singleton.
   */
  readonly carryHidden?: {
    readonly tuples: readonly string[];
    readonly files: readonly string[];
  };
  /**
   * R403 phase C: the TEST app's preprocessor symbols as LethAL DERIVED them (the config's, the
   * test `app.json`'s, and on al-runner its predefined ones). DERIVED, NOT OBSERVED: on bcdev only
   * a compiled package check (`tests-compiled-out` present, no refusal) says the built app agrees.
   * Present only when non-empty; absent reads as none.
   */
  readonly testBuildSymbols?: readonly string[];
  /**
   * R403 phase C: tests the arm filter excluded (`compiled-out`) or kept because their `#if` could
   * not be evaluated exactly as alc does (`preproc-undecided-kept`). Present only when non-empty.
   * Only `compiled-out` raises the `tests-compiled-out` caveat. R745: `exclude-test` lists a test
   * `--exclude-test` left out (never run) and raises `tests-narrowed` instead.
   */
  readonly excludedTests?: readonly ExcludedTestRecord[];
  /**
   * PR-583 (R1292): each `--bcdev-warm-up` throwaway, in order: one per baseline that ran live, before its first test.
   * Not a baseline row; no verdict, caveat or count reads it. Present only when a warm-up ran.
   */
  readonly baselineWarmUps?: readonly BaselineWarmUpRecord[];
  /**
   * PR-595 (R1298): on a resume, the baseline tests graded differently from an earlier run whose verdicts this report
   * carries, and the mutants that may rest on the other grade (caveat `resume-baseline-drift`); also any earlier run
   * that could not be compared. Absent when the run was not resumed or every comparison matched.
   */
  readonly resumeBaselineDrift?: ResumeBaselineDrift;
  /**
   * PR-589 (R1293): the server1 suspend log's verdict on this run, from PR-584's warnings: `clean` (`run-suspend-log`:
   * the log vouches, and LethAL's clock saw no suspend) or `void` (`run-timings-void`: a suspend, an unvouched window,
   * or a clock suspend; the caveat of that name is raised). Absent when the host has no log, and on older reports. A
   * reader that compares timings (`scripts/bench-record.ts`) uses this, never a window it reconstructs.
   */
  readonly suspendLog?: "clean" | "void";
  /**
   * R403 phase C: the test files with a `#if` around a `[Test]` that bcdev could not check against
   * a compiled package (the `test-symbols-unverified` caveat). Present only when non-empty.
   */
  readonly testSymbolsUnverifiedFiles?: readonly string[];
  readonly untargetedTriggerCount: number;
  /**
   * R175. How many `no-coverage` verdicts in this run are LethAL's limitation rather than a
   * statement about the suite.
   *
   * A `no-coverage` mutant has one of two very different histories, and until this field they were
   * indistinguishable in every report:
   *
   *   - coverage named members of the object and none was ours, or saw nothing in it at all. "Your
   *     tests do not reach this code" is then a fair reading.
   *   - coverage saw the object execute a member it could NOT NAME, and LethAL declined to guess
   *     whether that member was this one. Nothing here is known about the user's tests.
   *
   * This counts the second kind. They remain excluded from `mutationScore` exactly as before,
   * because "we do not know" is still the honest verdict; what changes is that a reader can see how
   * much of their no-coverage total is ours.
   *
   * MEASURED downstream before the field existed: 223 of 2058 mutants across 17 reports (10.8%)
   * were reported `no-coverage` without ever executing. The proof was a contradiction inside one
   * report, a callee killed by a test whose only caller was `no-coverage` with zero covering tests,
   * and it took a human reading two facts side by side because nothing in the report connected
   * them. See docs/roadmap/R175.md.
   *
   * A non-zero value here is not a defect in the project under test and must never be presented as
   * one. `coverageMode: "none"` scores these properly: it runs every mutant against every green
   * test and uses no attribution at all.
   */
  readonly unplaceableCount: number;
  /**
   * R198. How many `RunMutantMany` calls this run made: one per mutant that reached the covering
   * loop on a backend with the call, more when a mutant's covering set was chunked, zero on a
   * backend without it (al-runner) or a session that scored nothing.
   *
   * OPTIONAL in the schema so archived reports stay valid (R157's rule: an added optional field is
   * free), but ALWAYS written by this build, zero included. The gates pin it to a NUMBER derived
   * from their frozen baselines (bcdev 15, tables 362): a counter that was never wired reports 0,
   * which is why al-runner's 0 pins nothing and the container gates carry the anti-inertness.
   */
  readonly groupedCalls?: number;
  /**
   * C02-02. One entry per batch THIS run published an artifact for, sorted by `batchIndex`. See
   * `BatchArtifact` (re-exported from store.ts).
   *
   * OPTIONAL in the schema so archived reports stay valid (R157's rule), but ALWAYS written by
   * this build, `[]` included, the same as `groupedCalls`. Empty on a `deploy: "none"` backend,
   * which never publishes anything. A batch `--resume` skipped whole, because every mutant in it
   * stranded the tier in a prior run (R53, R-646c), has no entry here either: nothing was
   * published for it in THIS run.
   *
   * `runs.artifact_id`/`runs.artifact_sha256` in the store still hold only the LAST batch's
   * values (each publish overwrote the row); this is the field that names every batch's own
   * identity, for a run that published more than one.
   *
   * An entry stays here even if its batch was later invalidated (for example, a lost lease), since
   * it still records that a publish happened; by the time this report is read, another session may
   * have since replaced that same artifact on the server with its own build.
   */
  readonly artifacts?: readonly BatchArtifact[];
  /**
   * R206. How many of this run's `killed`/`timeout-killed` verdicts carry `killPosition > 1`:
   * kills measured WARM, in a session earlier covering tests had already run in, and confirmed by
   * replaying that prefix unmutated. Counted from the final rows (R1507), never from a
   * defaulted position: a kill without `killPosition` (recorded before the field existed) is not
   * counted. Optional in the schema for archived reports; always written by this build. The
   * gates pin it (bcdev 0, tables 13) and pin `groupedCalls` as `scored + warmKills`.
   */
  readonly warmKills?: number;
  /**
   * R175. WHICH mutants those are, as R231 `<batchIndex>/<mutantCode>` ids, sorted by batch then
   * code. Before v3 these were bare codes collected in a Set, so two batches' `M0001` collapsed
   * into one entry while `unplaceableCount` counted both.
   *
   * The count alone says a report is partly ours rather than the project's; only these say which
   * rows to re-run under `coverageMode: "none"`. Without them a reader who wants to act has to
   * re-run the WHOLE project attribution-free, which on a real app is a full cross-product.
   */
  readonly unplaceableMutants: readonly string[];
  /**
   * R172. Survivors whose SITE carries an elevated equivalence risk, grouped by that risk.
   *
   * A harmless survivor is reported exactly like one that IS a lead, so a reader chases it and loses
   * the time this tool exists to save. Deciding equivalence is undecidable in general, so this
   * claims nothing about any particular mutant: it says which survivors are worth reading with that
   * possibility in mind, the way `platformArtifactKills` hints at a kill's mechanism without moving
   * the verdict.
   *
   * Absent when no survivor's site carries one. Nothing here is subtracted from `mutationScore` and
   * no verdict moves. Reports written before the classes set by operator were dropped may also name
   * `value-rewrite` and `loop-truncation`.
   */
  readonly likelyEquivalentSurvivors?: {
    readonly count: number;
    readonly byRisk: ReadonlyArray<{
      readonly risk: string;
      /** R231 `<batchIndex>/<mutantCode>` ids (`mutantRef`), sorted by batch then code: a
       *  stable list a gate can assert on. */
      readonly mutants: readonly string[];
      readonly meaning: string;
    }>;
  };
  /**
   * R172 proposal 3 — the reader's own equivalence rulings, matched against this run.
   *
   * Where `likelyEquivalentSurvivors` hints at a CLASS of mutation, this records a human's judgement
   * about ONE mutant, keyed on [[R166]]'s stable identity so it survives across runs. Absent when the
   * run was given no marks file.
   *
   * **Nothing here moves a verdict or `mutationScore`.** A marked mutant is still `survived` and
   * still scored: the mark is a note a reader left, and LethAL cannot verify it. What it buys is
   * that nobody re-investigates the same survivor twice.
   *
   * `contradicted` is the half worth reading first, and the only part of this feature that PROVES
   * anything: the mark says no test can distinguish the mutant, and this run reports a verdict that
   * is not a survival. The measurement wins and the mark is wrong.
   */
  readonly readerMarkedEquivalent?: {
    /** Marks that matched a surviving mutant in this run. */
    readonly matched: ReadonlyArray<{
      /** R231: the batch `mutantCode` belongs to, since ids restart per batch. Sorted by
       *  `(batchIndex, mutantCode)`. */
      readonly batchIndex: number;
      readonly mutantCode: string;
      /** R443: the matched row's CURRENT key. A mark matched on its file (rule 2) may hold an
       *  older one. */
      readonly key: string;
      readonly reason: string;
    }>;
    /** Marks that matched NO mutant here: editing the marked code changes its identity, so the
     *  mark names nothing any more. Safe, but the ruling is lost and saying so is the point. */
    readonly stale: readonly string[];
    /**
     * R443: marks that could not prove their key still names the mutant they were written for, by
     * the mark's key, with why. A key holds no file, and an edit, `--only`, `--lines` or a repaired
     * header can hand it to another twin, so such a mark is never applied. Optional only because a
     * report from before R443 has none.
     */
    readonly refused?: ReadonlyArray<{
      readonly key: string;
      readonly reason:
        | "no-proof"
        | "no-run-facts"
        | "renumbered"
        | "twin-in-file"
        | "no-member-hash"
        | "member-changed";
      readonly file?: string;
      /** R1543: the line the mark names, and the reason its reader wrote. */
      readonly line?: number;
      readonly markReason?: string;
    }>;
    /**
     * R1617: marks on a mutant that ended as an `error`. Nothing was measured, so the run says nothing for or against the
     * mark. `why` is the row's `cause` and `failureNote`. Always written by this build; a report from before R1617 has no
     * such list, and holds these marks in `contradicted`.
     */
    readonly notJudged?: ReadonlyArray<{
      readonly batchIndex: number;
      readonly mutantCode: string;
      readonly key: string;
      readonly reason: string;
      readonly why: string;
    }>;
    /** Marks this run REFUTED: the mutant was killed, or no test reached it (`no-coverage`, R172). */
    readonly contradicted: ReadonlyArray<{
      /** R231: as in `matched`. */
      readonly batchIndex: number;
      readonly mutantCode: string;
      readonly key: string;
      readonly reason: string;
      readonly verdict: string;
    }>;
    /** R1568: every mark of `lethal.equivalent.json`, by the version of the app it was made on. Absent before R1568. */
    readonly judgedOn?: JudgedOn;
  };
  /**
   * R1568: about `lethal.accepted.json`, only how many of its entries were made on another version of the app. The CLI adds
   * it after the session, on a run on changed lines whose file has entries; which survivors it accepts is not recorded.
   */
  readonly acceptList?: { readonly judgedOn: JudgedOn };
  /**
   * Set only when the session latched unsafe (spec §8/§12) — see `QUARANTINE_INTERPRETATION` for
   * what its presence means to a reader and how to recover. `reason` is `SessionSafety.reason`
   * verbatim: it names the stranded op (method + mutant id) that tripped the latch.
   *
   * Absent on every ordinary session, including one with plain (non-in-flight-unknown)
   * `deadline-exceeded` errors — those stay `counts.errors`/`counts.deadlineExceeded` only, no
   * quarantine.
   */
  readonly quarantined?: {
    readonly reason: string;
  };
  /**
   * R912: present only when `--time-budget` ran out. The mutants not reached are left out of
   * `mutants` and the counts (as quarantine does); `unscheduledCount` is those of the batch it
   * stopped in. Optional, so reports from before R912 stay valid. See
   * `CAVEAT_INTERPRETATIONS["time-budget-reached"]`.
   */
  readonly timeBudget?: {
    readonly budgetSeconds: number;
    readonly unscheduledCount: number;
    /** Batches after the one it stopped in, which never started; their mutants are not counted. */
    readonly batchesNotStarted: number;
    /**
     * R955: present when the budget ran out INSIDE a baseline: how many of its tests ran, of how
     * many. No mutant of that batch was scored.
     */
    readonly baselineStopped?: {
      readonly testsRun: number;
      readonly testsTotal: number;
      /** R955: the budget ran out in the auto isolation's per-test re-baseline, after every test ran once. */
      readonly inAutoRebaseline?: true;
    };
    /** R955: `true` when a SIGTERM, SIGINT or SIGHUP spent the budget (`budgetSeconds` is 0 when none was given). */
    readonly stoppedBySignal?: true;
    /** R948: the memory guard stopped the run: the container's bytes in use, the bound (its cgroup limit less the headroom), and the cgroup file the limit came from. */
    readonly stoppedByMemory?: {
      readonly usedBytes: number;
      readonly boundBytes: number;
      readonly source: string;
    };
    /** PR-250: the daemon-churn guard stopped the run: the lane whose al-runner-v3 serve daemon closed, how many times in a row, and the mutants. R1566: with `cappedMutants` that many mutants in a row reached their own limit. */
    readonly stoppedByDaemonChurn?: DaemonChurnStop;
    /**
     * PR-466 (R1228, r5): `--tier-slowdown-stop` stopped the run: the window's median ratio (a passing mutant row's own
     * duration over its baseline own duration), its row count and span, the host's CPU pressure (percent), and where
     * the dropped window starts (mutant row id, event seq). The run is not finished: `--resume` re-runs the window.
     */
    readonly stoppedByTierSlowdown?: {
      readonly median: number;
      readonly rows: number;
      readonly spanMs: number;
      readonly psi: number;
      readonly afterMutantId: number;
      readonly afterSeq: number;
      /** PR-589 (R1293): readings the suspend log left out before the stop (suspended / unvouched), each when > 0. */
      readonly droppedSuspended?: number;
      readonly droppedSleepUnknown?: number;
      /**
       * R1365: the rows inside the window (scored after `afterSeq`) that read `error`, whatever their note: a lost
       * batch's, a cause-less error's own, or the window's. The fold counts them by the same rule that rewrites them
       * (`inDegradedWindow` in report-fold.ts). The banner's "N row(s) in the window" and NOTHING SCORED read it.
       * Optional only so a v3 report written before it still validates (v3 is edited in place); the fold always
       * sets it (its own type requires it).
       */
      readonly rowsInWindow?: number;
    };
    /**
     * PR-277: the stop came after the main pass had scored every mutant (during the withheld-kill recheck, or just
     * before it). Nothing was left out. With `recheckUnfinished` beside it the recheck was cut short, and `--resume`
     * repeats it (R1587); without it the run is finished and there is nothing to resume.
     */
    readonly afterMainPass?: true;
  };
  /**
   * R939: al-runner-v3 serve daemons closed before the session's end, by reason (`refusal`,
   * `timeout`, `request-failed`, ...; `V3DaemonCloseReason`), counted from the session's
   * `serve-daemon-closed` events. Each such close costs a new daemon and its
   * warm-up. Present only when there was one; the routine closes (a redeploy, the session's end) are
   * not counted here. Optional, so reports from before R939 stay valid.
   */
  readonly v3DaemonCloses?: Readonly<Record<string, number>>;
  /**
   * R26: set on every session that ran the permission canary — an authoritative (bcdev) session,
   * where the fenced `RunMutant` path is the thing being characterised. Absent on al-runner and on
   * every in-memory-backend unit test, which have no fenced path and so nothing to measure.
   *
   * Persisting it here (not just a `console.warn` after the lease is acquired) is what makes the
   * verdict survive into a `--out` JSON report or reach a CI that discards stderr — and it is what
   * lets two runs of the same project on two different servers be compared honestly, since
   * `"mocked"` and `"not-mocked"` produce legitimately different scores for the same code.
   * `renderConsole` also repeats it AFTER the score: a warning printed before a
   * single mutant ran has scrolled well off screen by the time a reader reaches the number it
   * qualifies.
   *
   * `"inconclusive"` is a first-class value here, never collapsed into `"not-mocked"` — an older
   * control app with no such action, a transport failure, or an unparseable response must stay
   * visibly distinct from a measured clean result.
   */
  readonly permissionCanary?: PermissionCanaryResult;
  /**
   * PR-466 (R1228, r5): present only when the tier-slowdown monitor, in its default SHADOW mode, triggered: the figures
   * at the check (monotonic ms since the first fed row, the window's median ratio, row count and span, the host's CPU
   * pressure in percent, load1 or `null`) and the onset's mutant row id and event seq. NOTHING else changed: no stop, no
   * dropped window, no verdict, no exit code. Absent on every run that did not trigger, and on reports from before r5.
   */
  readonly tierSlowdownWouldStop?: {
    readonly atMs: number;
    readonly median: number;
    readonly rows: number;
    readonly spanMs: number;
    readonly psi: number;
    readonly load1: number | null;
    readonly onsetMutantId: number;
    readonly onsetSeq: number;
    /** PR-589 (R1293): readings the suspend log left out before the trigger (suspended / unvouched), each when > 0. */
    readonly droppedSuspended?: number;
    readonly droppedSleepUnknown?: number;
  };
  /**
   * R896: al-runner v3 under `alRunnerV3.isolation: "auto"` only (absent on every other run, and on
   * reports from before R896). One row per CANDIDATE test codeunit (one with a test red at the
   * `test` baseline for a reason `method` could change): switched to `method` (it passed strictly
   * more tests so) or stayed on `test`, with both counts, and what `method` observed for each test it
   * lost. A codeunit that was no candidate has no row.
   */
  readonly isolation?: {
    readonly mode: "auto";
    readonly codeunits: readonly IsolationChoiceRow[];
  };
  /**
   * PR-537 (R1269 (b)): al-runner v3 only, present when the test app holds a shaped test codeunit (or an explicit
   * isolation skipped the recheck: `skipped`). Absent on every other run and on reports from before PR-537.
   */
  readonly shapedRecheck?: ShapedRecheckSummary;
}

/**
 * What the PRESENCE of `SessionReport.quarantined` means to a reader, and the operator procedure
 * that clears it (design §8). Keyed on a field that is either there or not, so — unlike the
 * `Record<>`s above — it is a single value rather than a map.
 *
 * Prescriptive, and admissibly so: every step below is a LethAL command acting on LethAL's own
 * lease/quarantine state, which is deterministic and this tool's own domain.
 */
export const QUARANTINE_INTERPRETATION: Interpretation = {
  meaning:
    "The session latched UNSAFE: a test run came back in-flight-unknown (the server may still be " +
    "executing it), so LethAL recorded a durable tier quarantine and STOPPED scheduling further " +
    "mutants. Recovery, in order: restart the NST/container, `lethal force-reset-lease --server " +
    "<url> --instance <name> --config <path>`, a clean-state probe, then `lethal clear-quarantine " +
    "--server <url> --instance <name>` — after which `--resume` keeps every verdict this run had " +
    "already measured.",
  entailedNegative:
    "The mutants after the latch were never scheduled: they are ABSENT from this report, not " +
    "`survived`. The counts below describe a run that stopped early, not a project that was " +
    "measured through.",
  basis: "R53",
};

/** R1227: a quarantine reason that begins like this was the renew stop (`LeaseSession`). */
export const RENEW_UNANSWERED_REASON_PREFIX = "lease-renew-unanswered:";

/** R1227: what a quarantine caused by the renew stop means, in place of `QUARANTINE_INTERPRETATION`. */
export const RENEW_UNANSWERED_INTERPRETATION: Interpretation = {
  meaning:
    "The session stopped because the BC tier stopped answering lease renews: two unanswered " +
    "warnings in a row, and 100 s or more since the last answer. Verdicts recorded from the first failed renew on were measured while the tier was " +
    "degraded: they are dropped from this report (read as `error`) and from `--resume`, which " +
    "re-runs them. Recovery: restart the service tier, then `--resume`.",
  entailedNegative:
    "The mutants after the stop were never scheduled: they are ABSENT from this report, not " +
    "`survived`. Verdicts before the failed renews stand; this item makes no claim about the tier's " +
    "health before them.",
  basis: "R1227",
};

/** R1432: a quarantine reason that begins like this was a late al-runner v3 error (`lateErrorReason`). */
export const LATE_V3_ERROR_REASON_PREFIX = "al-runner-v3-late-error:";

/** R1432: what that quarantine means. No server is involved, so none of the recovery above applies. */
export const LATE_V3_ERROR_INTERPRETATION: Interpretation = {
  meaning:
    "An error ended this al-runner v3 run after its first verdict. No server and no lease is " +
    "involved, so there is nothing to restart or clear. The reason names the error and says whether " +
    "the verdicts recorded before it stand, were taken back, or cannot be judged. Recovery: fix " +
    "what the reason names, then `--resume`; when every verdict was taken back, run from scratch.",
  entailedNegative:
    "The mutants after the error were never scored: they are ABSENT from this report, not " +
    "`survived`. Where the reason says LethAL cannot say whether the last verdicts are sound, this " +
    "report does not vouch for them.",
  basis: "R1432",
};

/**
 * R1227: `QUARANTINE_INTERPRETATION`, or the renew stop's or (R1432) the late v3 error's when that was the reason.
 *
 * LIMIT (owner ruling, N10): the choice reads the quarantine reason, the only signal the report
 * holds (no new `SessionReport` field). `SessionSafety` keeps the FIRST latch reason, so when another
 * latch came before the renew stop, the generic interpretation is shown even though the stop's
 * window was still dropped and its rows corrected in the store.
 */
export function quarantineInterpretationFor(reason: string): Interpretation {
  if (reason.startsWith(LATE_V3_ERROR_REASON_PREFIX)) return LATE_V3_ERROR_INTERPRETATION;
  return reason.startsWith(RENEW_UNANSWERED_REASON_PREFIX)
    ? RENEW_UNANSWERED_INTERPRETATION
    : QUARANTINE_INTERPRETATION;
}

/**
 * What a non-zero `SessionReport.resumedFrom.skippedStranded` means to a reader (R53), and the
 * flag that changes it. Same shape and same reasoning as `QUARANTINE_INTERPRETATION` above.
 */
export const STRANDED_SKIP_INTERPRETATION: Interpretation = {
  meaning:
    "These mutants were NOT re-run on resume: a prior run's execution of them could not be " +
    "confirmed complete and stranded the tier — which is what a mutant that never terminates does " +
    "every time, and it would block every mutant behind it. Pass `--retry-stranded` to attempt " +
    "them anyway.",
  entailedNegative:
    "They are recorded `error` (score-excluded), never `survived`: the honest statement is `not " +
    "measured`, by either run.",
  basis: "R53",
};

/**
 * PR-381 (R1197), PR-387: an al-runner-v3 or bcdev report with survivors that has no `notRunAtBaseline`:
 * written before the field existed. Nothing is known about which baseline tests the backend did not run.
 */
export const NOT_RUN_NOT_RECORDED_INTERPRETATION: Interpretation = {
  meaning:
    "This report was written before it recorded which baseline tests its backend did not run " +
    "(refused, timed out or stopped), so the `survivors-beside-unrun-tests` question is not answered " +
    "for its survivors: tests not run at baseline are not recorded in this report. The count is the " +
    "report's survivors.",
  entailedNegative:
    "Not a statement that no test was left unrun, and not a caveat: a re-run of the project records the field.",
  basis: "R1197",
};

export interface MutantOutcome {
  readonly mutantCode: string;
  readonly file: string;
  readonly line: number;
  readonly operatorName: string;
  readonly verdict: MutantVerdict;
  readonly batchIndex: number;
  readonly killingTest?: string;
  /**
   * Carried through verbatim from `SessionOutcome.failureNote` — for a
   * bisected compile failure (Task 6, design spec §6) this is the culprit's
   * own identity ("bisected to mutant M000x (file:line operator)"); for other
   * `error` verdicts it's whatever diagnostic `record()` was given (deadline/
   * unstable text, the raw backend error). Without this field the note was
   * computed but reached nothing outside `orchestrator.ts` — every mutant in
   * a failed batch read as a bare, indistinguishable "error".
   */
  readonly failureNote?: string;
  /**
   * R86: the failure text of the run that KILLED this mutant — the target's own words for why the
   * test went red, verbatim from the backend and never rewritten here.
   *
   * A kill BC produced by REJECTING the mutated data — a string overflow, a division by zero, a
   * failed field load — used to be stored byte-identically to a kill an assertion earned. Measured
   * on the R82 gate run: `failure_note` was NULL for all 109 killed mutants, and the fixture's arm
   * E (a swap killed by "The length of the string is 18, but it must be less than or equal to 10
   * characters", under a test that asserts NOTHING) was indistinguishable from arm A. The direction
   * of that error is the bad one: it flatters the suite, telling the reader their tests caught
   * something the platform caught.
   *
   * LethAL records the evidence and does NOT classify it. The discriminator R86 first proposed —
   * "a top callstack frame in the target app means a platform artifact" — was measured WRONG on the
   * only run it has been checked against: 4 rows matched and 3 of those were ordinary kills where
   * the target's own `TestField`/`Get` raised, which R82 §4 insists must read as real kills. A 75%
   * false-positive rule shipped as a `cause` would be worse than the silence it replaced. The text
   * is also prose, and prose localises (R66), so any text rule is English-only. R121 holds the
   * unmeasured candidate.
   *
   * NOT a verdict input, per R72: a killed mutant stays killed. This annotates.
   *
   * Absent when the mutant was not killed, and when the backend reported a failure with no text —
   * which is the honest statement that none was reported, not a claim that the kill was clean.
   */
  readonly killingTestFailure?: string;
  /**
   * R206 §2.4: on a `killed`/`timeout-killed`, one plus the number of test methods that ran before
   * the killer in the SESSION that ran it, i.e. its 1-based position within its call. 1 on the
   * sequential path by definition. Greater than 1 means the kill was measured WARM: the session
   * already held whatever state the earlier methods left (a `SingleInstance` cache, say), and the
   * kill was confirmed by replaying that prefix unmutated in another fresh session. It equals the
   * killer's position in the ledger's order only when the mutant's covering tests fitted one call.
   * Absent on a kill recorded before the field existed (a resumed run can carry one).
   */
  readonly killPosition?: number;
  /**
   * GitHub #49: on a `timeout-killed` that LethAL's own stop ended, which answer ended the held
   * request: `bc-named-stop` (BC's 408 naming the AL `StopSession` call) or
   * `begin-transaction-world` (BC 29's exact 400, which does not name the stop; see the caveat
   * `stop-answer-400`). A kill that ran twice (kill, then reproduction) shows the weaker of the
   * two. Absent on every other verdict, and on a `timeout-killed` carried from a store written
   * before the field: absent means unknown there, never `bc-named-stop`.
   * PR-43: `v3-cpu-stop` marks an al-runner v3 timeout kill with a provable CPU-time stop and a
   * quick passing unmutated confirm, deliberately NOT reproduced; count them by this field.
   */
  readonly stopEvidence?: StopEvidence;
  /**
   * R577: on a `killed`/`timeout-killed`, `true` when the kill REPRODUCED: after the unmutated
   * confirmation passed, LethAL re-ran the killer under the mutant, in the same context (the same
   * prefix replay when `killPosition` > 1), and it failed again (any text), or timed out again at
   * the same budget for a timeout kill. A marker rather than text, so a reproduced kill whose run
   * carried no message still says so. Set only on a backend with the rule on
   * (`ExecutionBackend.killsMustReproduce`: al-runner, al-runner-v3 and bcdev); absent elsewhere and on a kill
   * recorded before the rule existed. PR-43: also absent, by design, on a `timeout-killed` with
   * `stopEvidence` `v3-cpu-stop`, which was deliberately not reproduced.
   */
  readonly killReproduced?: true;
  /**
   * R577: the reproduction's own failure text, beside `killingTestFailure` (the FIRST run's). Taken
   * from the reproduction's verdict, never from the confirm (R86's hazard). Absent when the
   * reproduction reported no text; `killReproduced` is the proof that it ran.
   */
  readonly reproducedFailure?: string;
  /**
   * Structural reason for an "error" verdict — mirrors `SessionOutcome.cause`, and see
   * `ERROR_CAUSE_INTERPRETATIONS` for what each value means to a reader. Present only for the two
   * call sites that actually know it (deadline/unstable); other `error` verdicts (e.g. a bisected
   * compile failure, or a stranded operation) leave this undefined, and NOTHING interprets those —
   * `failureNote` is their only account, and it is free text.
   */
  readonly cause?: MutantErrorCause;
  /**
   * R1108: on an `error` row, the covering test FAILED under the mutant but al-runner v3 did not
   * trust the failure (see `withheldKillOf`). Derived from `cause` and `failureNote`; absent on
   * every other row and on older reports. Not a kill, and outside `mutationScore`.
   */
  readonly withheldKill?: { readonly failure: string; readonly afterTest?: string };
  /**
   * PR-144: present on a `killed` row the recheck recovered from a withheld kill (caveat
   * `isolated-recheck-kills`). Not measured against BC. Absent on every other row.
   */
  readonly isolatedRecheck?: IsolatedRecheck;
  /**
   * PR-537: present on a `killed` row that the shaped-survivor recheck turned from `survived` (caveat
   * `shaped-recheck-kills`). Absent on every other row.
   */
  readonly shapedRecheck?: ShapedRecheckMark;
  /**
   * PR-538: present on a row whose walk re-ran a batch-only failure alone (caveat `alone-recheck-verdicts`), on any
   * verdict the walk then reached. Absent on every other row, and not carried by `--resume`. A batch invalidation or a
   * degraded window that rewrites the row drops it, since the walk's verdict no longer stands.
   */
  readonly aloneRecheck?: AloneRecheckMark;
  /**
   * R72: a syntactic property of this mutant's SITE (or, for `linux-report-save`, R1359, of its
   * procedure) saying the platform can refuse or silently fail the mutated program here, so a kill
   * can be BC rather than an assertion. Carried verbatim from
   * `MutantManifestEntry.platformKillMechanism`; see `PLATFORM_KILL_MECHANISM_EXPLANATIONS`
   * (platform-artifact-kills.ts) for what each value means and `SessionReport.platformArtifactKills`
   * for the session-level screen built over it.
   *
   * Present on the mutant whatever its verdict — the site property is true of a survivor too — and
   * the screen counts only the KILLED ones, because a survivor at such a site is just a survivor.
   *
   * NEVER a verdict input. A killed mutant carrying this stays killed.
   */
  readonly platformKillMechanism?: string;
  /**
   * R196: a syntactic property of this mutant's SITE saying an enclosing loop's condition reads
   * the variable this site writes, so a timeout here is expected rather than surprising. Carried
   * verbatim from `MutantManifestEntry.hangCapable`; see `HANG_CAPABLE_EXPLANATIONS`
   * (hang-capable.ts) for what each value means.
   *
   * Present on the mutant whatever its verdict, the same as `platformKillMechanism`. It does NOT
   * claim the mutation prevents progress, and its absence does NOT mean the site is safe.
   */
  readonly hangCapable?: string;
  /**
   * Summed test time this mutant was scored by, in ms. 0 when nothing ran against it
   * (`no-coverage`, known-survivor skip, or a batch-wide failure recorded without execution) —
   * always present, so "cost nothing because it did not run" and "field not recorded" cannot be
   * confused. See `SessionReport.timings` for why per-mutant cost is worth carrying.
   */
  readonly durationMs: number;
  /**
   * PR-599 (R1300): every call this mutant cost this session, by role, in ms of monotonic wall time. `covering` is
   * `durationMs`; the rest is what `durationMs` leaves out: bcdev's warm replay and reproduction of a kill and its
   * unmutated confirms, and al-runner-v3's prefetch share. Absent on a carried row and a verdict no call decided.
   */
  readonly costMs?: MutantCostMs;
  /**
   * PR-671 §9 (`on` mode): the decided drop, whether the walk stopped, what it did not run, the check that kept it
   * going, and its audit. Absent on every other run, and for a mutant with no decided drop and no audit.
   */
  readonly prune?: MutantPrune;
  /**
   * The mutation itself and where it lives — added so a consumer (a human reading a diff, or an
   * agent asked to strengthen a suite) can act on a survivor without re-deriving anything.
   *
   * Before this, a survivor read `lethal.empty-block at line 6` and nothing more: which span the
   * operator chose, what it became, which procedure it sits in, and which tests ran past it were
   * all absent, so the only way to judge a survivor was to re-open the source at exactly the
   * mutated revision and guess.
   *
   * `mutatedText` is `""` for a deletion operator — the mutation IS the empty string, not a
   * missing field. `coveringTests` is empty when nothing ran (`no-coverage`), which is itself the
   * finding: a survivor with no covering tests wants a NEW test, one with covering tests wants a
   * stronger assertion in an existing one.
   */
  readonly procedureName: string;
  readonly triggerName?: string;
  /**
   * R351: the arm names of a renamed split member (R318), whose `procedureName` stays `""` so no
   * identity key moves. A SITE property, carried verbatim from `MutantManifestEntry.
   * coverageArmNames` like `hangCapable`; absent on every ordinary member.
   */
  readonly coverageArmNames?: readonly string[];
  /**
   * C02-01: the 1-based first and last line of the member enclosing this mutant: its `procedure`,
   * or its `trigger` when there is no procedure. A SITE property, carried verbatim from
   * `MutantManifestEntry.procedureStartLine`/`procedureEndLine` like `hangCapable`, and computed
   * there with the same line numbering as `line`. Absent when neither member encloses the site,
   * and on reports written before this field existed. Line numbers only, never source text.
   */
  readonly procedureStartLine?: number;
  readonly procedureEndLine?: number;
  /**
   * C02-09: a SITE property, carried verbatim from `MutantManifestEntry.gapId` like
   * `procedureStartLine`: the id of the innermost branch body (`if`/`else`, a loop body, a `case`
   * arm, or else the enclosing member) that contains this mutant. Absent when the manifest entry
   * has no gap id (a report written before this field existed).
   */
  readonly gapId?: string;
  /**
   * C02-09: the gap block's 1-based first and last line, carried verbatim from
   * `MutantManifestEntry.blockStartLine`/`blockEndLine` like `procedureStartLine`. Absent for the
   * same reason as `gapId`. Line numbers only, never source text.
   */
  readonly blockStartLine?: number;
  readonly blockEndLine?: number;
  /** C02-01. The equivalence risk of this row's SITE, from the manifest entry (R983), on a
   *  `survived` row only: the value
   *  `likelyEquivalentSurvivors` is grouped by, but per row, because
   *  mutant ids restart per batch and that list held bare `mutantCode`s until R231 (v3).
   *  Absent: not recorded, which never means "not equivalent". */
  readonly equivalenceRisk?: string;
  /** C02-01. The reader's mark whose key equals this row's R166 identity, on a `survived` or
   *  `known-survivor` row (the rule `readerMarkedEquivalent.matched` uses). Absent: no mark
   *  matched, or the run had no marks file. A mark on any other verdict is in `contradicted`, or in
   *  `notJudged` for an `error` (R1617), and never appears here. `reason` is the reader's own words. */
  readonly readerMark?: { readonly key: string; readonly reason: string };
  readonly startIndex: number;
  readonly endIndex: number;
  readonly originalText: string;
  readonly mutatedText: string;
  readonly coveringTests: readonly string[];
  /**
   * How `coverageFilter` placed `coveringTests`, and therefore how much that list is worth.
   *
   * `exact` — a member-level match: these tests executed THIS procedure. "Covered but survived"
   * is a real assertion gap and the covering tests are where to fix it.
   * `object` — object-level fallback: the tests executed something in this object, but whether
   * they reached the mutated member is unknown. Acting on one of these can mean strengthening a
   * test that never ran the code.
   * `all-green` — coverage placed it nowhere, so every green test ran. Least informative.
   * `line` (R975) — a trigger mutant placed by LINE coverage: these tests' baselines ran its own
   * statement's line. As trustworthy as `exact`.
   * Absent when nothing ran (`no-coverage`).
   *
   * Reporting all three as one undifferentiated list is approximate attribution wearing the
   * costume of an exact one — the shape that produced 10 false survivors out of 20 in R29.
   *
   * NAME: this is `CoverageSplit.attribution` (selection.ts) under a qualified name, and
   * `lethal explain` emits it back as plain `attribution`. The same value carries two spellings
   * on purpose — `MutantOutcome` is a wide, flat record where a bare `attribution` says nothing
   * about what was attributed, while `CoverageSplit` and `ExplainSurvivor` are already
   * coverage-scoped, so the qualifier there would be noise. Aligning them would cost a
   * `REPORT_SCHEMA_VERSION` bump that invalidates every committed campaign baseline for a
   * cosmetic win, so it is deliberately not done; this comment is the mapping instead.
   */
  readonly coverageAttribution?: CoverageAttribution;
  /**
   * R1431: the `coveringTests` that did not hit this mutant themselves. al-runner reports code that ran before a test
   * codeunit's first test (the login, the codeunit's `OnRun`) under that first test, and does not say which lines those
   * are. So where the first test hit the mutant, the codeunit's other green tests run against it too, and are named here.
   * Absent: every covering test was chosen by its own lines (always so on a BC backend).
   */
  readonly coveredByStart?: readonly string[];
  /**
   * R1520: only on a `survived` row of an al-runner v3 run with `LETHAL_V3_REACH_PRUNE=on`. No test was run against this
   * mutant, because without it no passing test of its covering codeunits gets to the changed statement. `coveringTests`
   * then names the tests that run its procedure and were left out. It counts as a survivor everywhere.
   */
  readonly ranNothing?: true;
  /**
   * Whether ANY instrumented guard executed during this mutant's runs (`RunMutant`'s per-run
   * `observedAny` attestation, OR-ed across the covering tests). See
   * `GUARD_EVIDENCE_INTERPRETATIONS` for what each of its three states means to a reader — the
   * asymmetry between `true` and `false` is the whole value, and it must not be read as "this
   * mutant activated".
   *
   * This exists because `LC Control State.IsActive` is a bare string compare: an unactivated
   * mutant behaves byte-identically to baseline, so "the test ran and passed" proves nothing about
   * whether the mutation was ever in play. R32 had to establish that by hand, one mutant at a
   * time, after R29 had already produced 10 false survivors out of 20.
   *
   * Absent when nothing ran the mutant, and on backends that cannot attest (al-runner has no such
   * mechanism).
   */
  readonly guardObserved?: boolean;
  /**
   * GH-24: the compile-time grain of this mutant's reach marker, carried verbatim from
   * `MutantManifestEntry.reachGrain` (a SITE property, like `hangCapable`). Only `"statement"`
   * mutants carry a `MutationSelector.Reached` marker, so only they can ever have `guardReached`.
   * Absent for a manifest written before GH-24, which is "not recorded", never a grain.
   */
  readonly reachGrain?: ReachGrain;
  /**
   * GH-24: whether this mutant's OWN statement began executing during its runs, for a
   * `"statement"`-grain mutant only. `true` if ANY run reported the marker reached; `false` only if
   * at least one run happened and EVERY run answered and none reached. A run that ended without an
   * answer (a timeout, a stopped or 408 run, a transport error, an operation in flight, al-runner)
   * is UNMEASURED, never `false`, so a mixture of "not reached" and "no answer" leaves this absent.
   *
   * What `true` proves: the running binary executed a `Reached` marker carrying exactly this
   * session's target app, the artifact the selector bakes and this mutant, while that mutant was
   * active. For an expression or argument mutant that is the enclosing STATEMENT starting, not
   * proof the mutated sub-expression was evaluated. `false` is NOT proof of absence.
   *
   * Absent for `"enclosing"` and `"unplaced"` grain whatever the server said, for a manifest with
   * no grain, when nothing ran the mutant, and on a backend that cannot attest.
   *
   * R1317: on a `carried` survivor, the session and artifact are those of run `reachMeasuredInRun`, and
   * the answer is over THIS run's covering tests (`reachedBy` keeps only those). Absent on a carried kill.
   */
  readonly guardReached?: boolean;
  /**
   * GH-24: qualified names of the tests whose run reached this mutant's marker, in run order.
   * Present exactly when `guardReached` is (so `[]` with `false`). PARTIAL on a kill, which stops
   * at the first failing test; complete on a survivor, which every covering test ran against.
   */
  readonly reachedBy?: readonly string[];
  /**
   * R1317: on a `carried` row, the run that MEASURED its `guardReached` and `reachedBy` (the first run
   * of a chain of resumes that scored it, so possibly earlier than the resumed one). Present exactly
   * on a carried survivor with `guardReached`; never on a row measured in this run. The verdict and the
   * reach come from the same row, and a resume on another build carries neither: R1280 (BC build and
   * LethAL Control) on BC, the runner-build match on al-runner-v3.
   */
  readonly reachMeasuredInRun?: number;
  /**
   * R1550: on a REUSED row, the run that measured this verdict and when that run started. A reused row is a `carried` one
   * (`--resume`) or an older LethAL's `known-survivor` (R1565). It is the first run of a chain of reuse, so possibly
   * earlier than the run this session read it from. Never on a row measured in this run. Absent on a reused row when it
   * is not known: the row was reused before LethAL recorded this, or two rows of different runs matched.
   */
  readonly measuredIn?: MeasuredIn;
  /**
   * R54: this verdict was CARRIED from a prior run by `--resume` rather than measured here.
   *
   * Provenance a consumer needs and cannot derive: the mutant is real and its verdict is real, but
   * it was produced by a DIFFERENT published artifact in an earlier session. Its `durationMs` is
   * therefore excluded from `timings.mutantsMs` and the per-mutant distribution, which describe
   * what THIS run cost.
   */
  readonly carried?: boolean;
  /**
   * R69 Phase 2 Task 5 — which execution path produced this verdict (see `RunnerKind`, store.ts).
   * Unlike `SessionOutcome.runner`, this is NOT optional: every mutant row states it plainly,
   * defaulting an absent input to `"fenced"` here in `buildReport` so a report consumer never has
   * to repeat that translation. A carried verdict keeps the runner IT was produced under, which may
   * differ from what this run itself measured elsewhere — see `ReportValidity.executionContexts`.
   */
  readonly runner: RunnerKind;
  /**
   * Semantic mutant identity components (Layer 5A, `itest/mutant-equality.ts`) — the SAME
   * astHash/codeunitName/operatorMajor triple `identityKeyOf`/`serializeKey` (selection.ts)
   * already use for known-survivor persistence. Unlike `killingTest`/`failureNote`, these are
   * always known at `record()` time, so they're not optional: a mutant-code- or
   * file:line-keyed identity would break the moment a mutant is renumbered or a source line
   * shifts, which is exactly the fragility the per-mutant regression gate (design spec §11)
   * exists to survive.
   */
  readonly astHash: string;
  readonly codeunitName: string;
  readonly operatorMajor: number;
  /**
   * R193: the sixth identity component, this mutant's position among its twins in source order
   * (`MutantManifestEntry.identityOrdinal`). Present only when non-zero, so a report of a project
   * with no twins is byte-identical to one written before R193, and the JSON schema gained an
   * optional field rather than a bump.
   */
  readonly identityOrdinal?: number;
  /**
   * R1543: `MutantManifestEntry.memberHash`, on a `survived` or `known-survivor` row only: `lethal explain` puts it in the
   * row's ready-to-paste mark. Absent on such a row: the report is older, or no procedure or trigger could be read.
   */
  readonly memberHash?: string;
  /**
   * R1583: on a `survived` or `known-survivor` row, whether a baseline test of its batch that was not run or did not pass
   * could have killed it. Absent on such a row: every test of its batch passed. In a report without `failedAtBaseline`
   * (an older one) absent means "not known".
   */
  readonly unjudged?: Unjudged;
}

/**
 * The three states of `MutantOutcome.guardObserved`, as a closed set.
 *
 * `boolean | undefined` cannot key a `Record<>`, and the absent case carries a THIRD meaning ("not
 * measured") that is not a synonym for `false` — collapsing the two is precisely the confusion the
 * interpretations below exist to prevent. Naming the tri-state is what lets the `Record<>` force an
 * interpretation to exist for each.
 */
export type GuardEvidence = "observed" | "not-observed" | "not-measured";

/**
 * The single translation point from `MutantOutcome.guardObserved` to `GuardEvidence`. Exported so
 * a projection (`explain.ts`) reads the tri-state through the same function rather than
 * re-deriving `undefined` handling of its own, which is where the two states would drift back into
 * one.
 */
export function guardEvidenceOf(guardObserved: boolean | undefined): GuardEvidence {
  if (guardObserved === undefined) return "not-measured";
  return guardObserved ? "observed" : "not-observed";
}

/**
 * What each `GuardEvidence` state MEANS for a reader — promoted from `MutantOutcome.guardObserved`'s
 * own doc comment, which now points here, so there is one copy. Co-located with the field for the
 * same reason `CAVEAT_INTERPRETATIONS` sits next to `Caveat`.
 *
 * Every one of these states what is PROVEN about the target and what is not. None of them says what
 * to do about the target's tests: `not-observed` is a statement that the mutated code did not run,
 * which is a fact this report measured; "so write a test for it" would be a claim about the value of
 * a test LethAL has never seen.
 */
export const GUARD_EVIDENCE_INTERPRETATIONS: Record<GuardEvidence, Interpretation> = {
  observed: {
    meaning:
      "WEAK. Some instrumented selector fired somewhere in the artifact during that run — nothing " +
      "more.",
    entailedNegative:
      "Does NOT say that THIS mutant's guard fired, so a survivor carrying it is still unverified: " +
      "the mutation may never have been in play. The per-mutant answer, where the report has one, " +
      "is `guardReached` (GH-24), which `reach` reads first.",
    basis: "R32",
  },
  "not-observed": {
    meaning:
      "DECISIVE. No guarded site executed at all, so the mutated code was never reached and the " +
      "mutant cannot have been given a chance to fail. See `reach` for where it belongs, which " +
      "depends on whether coverage placed a test in the procedure.",
    entailedNegative:
      "Reporting such a mutant `survived` overstates the suite — this is not a finding about the " +
      "tests, and treating it as one attributes to the test suite something the execution path did.",
    basis: "R32",
  },
  "not-measured": {
    meaning:
      "No attestation exists: either nothing ran the mutant, or the backend cannot attest " +
      "(al-runner has no such mechanism).",
    entailedNegative:
      'Absent means "not measured", never "not observed" — it is not evidence in either direction.',
    basis: "R32",
  },
};

/**
 * R116: what the PAIR of `coverageAttribution` and `guardObserved` says about whether the mutated
 * statement was reached — which neither field can say alone.
 *
 * The two signals look contradictory and are not. `executionProven` (i.e. `attribution === "exact"`)
 * is a MEMBER-level coverage match collected on the BASELINE run: a test executed the mutated
 * PROCEDURE. `guardEvidence: "not-observed"` comes from the MUTANT run's own attestation, and
 * `ObservedAny` is set inside `IsActive` — the guard predicate the instrumented target calls at
 * each mutation SITE — so it means no guarded STATEMENT executed anywhere in the target during that
 * mutant's covering runs. Different granularity, different runs. A test can enter a procedure and
 * never reach one statement inside it (an untaken branch), and then BOTH readings are correct.
 *
 * That pair is more actionable than either half: *this test enters the procedure but never reaches
 * this line*. It calls for a new case covering the branch, not a stronger assertion in an existing
 * one — different pieces of work. Collapsing the two upstream, which R116 considered and rejected,
 * would have destroyed exactly that.
 *
 * This exists as its own field because `explain.ts`'s admissibility rule requires an interpretation
 * to be keyed to a machine value the report carries AND co-located with it, and a claim about a
 * CONJUNCTION has no single value to sit beside. That rule's own remedy is stated in `explain.ts`:
 * "if a useful thing to say has no field to hang on, the fix is to add the FIELD". This is that
 * field.
 */
export type SurvivorReach =
  | "reached-unnoticed"
  | "covered-but-unreached"
  | "unreached-and-uncovered"
  | "not-decided";

/**
 * The single derivation of `SurvivorReach`, so a projection reads the pair through one function
 * rather than re-deriving the combination — which is where two accounts of one fact would start.
 *
 * GH-24: the mutant's own `guardReached` decides first, where the report has it. Without it, a row
 * this build wrote (it carries `reachGrain`) is `not-decided`: for `enclosing`/`unplaced` grain, a
 * `--resume`-carried row, or a statement run that ended without an answer, the batch-wide guard
 * signal must not decide it either, which is the false "unreached" GH-24 exists to stop. Only an
 * archived row (no grain, not carried) keeps the R116 derivation. A carried row is decided only by
 * the `guardReached` it carried with the run that measured it (R1317, `reachMeasuredInRun`), and is
 * otherwise `not-decided`, never by the batch-wide signal (GH-24b).
 */
export function survivorReachOf(
  attribution: CoverageAttribution,
  guardEvidence: GuardEvidence,
  guardReached: boolean | undefined,
  reachGrain: ReachGrain | undefined,
  carried: boolean,
): SurvivorReach {
  // R1317: a carried row has `guardReached` only with the run that measured it (`reachMeasuredInRun`).
  if (guardReached === true) return "reached-unnoticed";
  // R975 review: `line` is execution evidence like `exact` (the baseline ran the statement's line).
  const proven = attribution === "exact" || attribution === "line";
  if (guardReached === false) return proven ? "covered-but-unreached" : "unreached-and-uncovered";
  // GH-24b: a `--resume`-carried row's reach was not measured in this run, grain or no grain. Without
  // this arm a carried row with no grain looks archived and the batch-wide signal decides it.
  if (carried) return "not-decided";
  if (reachGrain !== undefined) return "not-decided";
  if (guardEvidence === "not-observed")
    return proven ? "covered-but-unreached" : "unreached-and-uncovered";
  return "not-decided";
}

/** R1520: `MutantOutcome.ranNothing` in words, wherever such a survivor is shown. */
export const RAN_NOTHING_TEXT = "no passing test gets there, so no test was run";

/**
 * PR-861: one survivor row's reach. `lethal explain` and the console summary both read it, so the two cannot disagree.
 *
 * R252: with coverage not measured, the reach states that name coverage ("covered-but-unreached",
 * "unreached-and-uncovered") would state a coverage fact no one collected. Only the mutant's own
 * measured reach is kept; everything else is not decided.
 */
export function survivorReachOfRow(
  m: Pick<
    MutantOutcome,
    "coverageAttribution" | "guardObserved" | "guardReached" | "reachGrain" | "carried"
  >,
): SurvivorReach {
  if (m.coverageAttribution === undefined)
    // R1317: a carried row has `guardReached` only with the run that measured it.
    return m.guardReached === true ? "reached-unnoticed" : "not-decided";
  return survivorReachOf(
    m.coverageAttribution,
    guardEvidenceOf(m.guardObserved),
    m.guardReached,
    m.reachGrain,
    m.carried === true,
  );
}

/** R1520: what the reach of a `ranNothing` row means. `REACH_INTERPRETATIONS` speaks of the mutant's own runs; it had none. */
export const RAN_NOTHING_REACH: Interpretation = {
  meaning:
    "No test was run against this mutant. Tests run the mutated procedure, but in the baseline, without the " +
    "mutant, no passing test of their codeunits gets to the changed statement, so none can notice the change.",
  entailedNegative:
    "NOT evidence about assertion strength: no assertion was given the chance to see this mutation.",
  basis: "R1520",
};

/** What each `SurvivorReach` state means. Co-located with the type, as every registry here is. */
export const REACH_INTERPRETATIONS: Record<SurvivorReach, Interpretation> = {
  "reached-unnoticed": {
    meaning:
      "The mutant's own statement began executing in at least one covering test (`reachedBy`), " +
      "and every covering test still passed.",
    entailedNegative:
      "The grain is the statement: an expression mutant's statement began, which does not prove " +
      "the sub-expression was evaluated. Not proof the mutant is killable: an equivalent mutant " +
      "reads the same.",
    basis: "R245",
  },
  "covered-but-unreached": {
    meaning:
      "A test executed the mutated PROCEDURE (member-level coverage, baseline run) and yet the " +
      "mutated statement did not run during the mutant's own runs: either its own marker answered " +
      "not reached in every run (`guardReached: false`), or, in a report without it, NO guarded " +
      "statement ran at all. Both are correct at once: the test enters the procedure and never " +
      "reaches this statement.",
    entailedNegative:
      "NOT the same as uncovered, so filing it with `no-coverage` throws away the one thing that " +
      "makes it actionable. It is also not evidence about assertion strength: no assertion was " +
      "ever given the chance to see this mutation.",
    basis: "R116",
  },
  "unreached-and-uncovered": {
    meaning:
      "The mutated statement did not run (`guardReached: false`, or in a report without it no " +
      "guarded statement ran), and coverage did not place a test in the mutated procedure " +
      "either. Nothing exercised this code. It belongs with `no-coverage`.",
    entailedNegative:
      "Says nothing about the tests that DO exist — this is a statement about the execution path, " +
      "not about assertion strength.",
    basis: "R116",
  },
  "not-decided": {
    meaning:
      "Nothing measured decides whether the mutated statement was reached. Either the mutant has " +
      "no own-statement marker (`reachGrain` is `enclosing` or `unplaced`), or the backend cannot " +
      "attest (al-runner), or its runs ended without an answer (a timeout, a stopped run, a " +
      "`--resume`-carried row whose reach was not carried). In a report without `reachGrain`, the guard attestation was not " +
      "decisive (`observed` says only that SOME guarded site fired somewhere; `not-measured` says " +
      "no attestation exists).",
    entailedNegative:
      'Not evidence that the statement WAS reached. "Not decided" is a statement about this ' +
      "report's evidence, never about the target.",
    basis: "R116",
  },
};

/**
 * Nearest-rank percentile over an ASCENDING-sorted array, 0 for an empty one.
 *
 * Nearest-rank rather than interpolated on purpose: these are observed durations, and reporting a
 * p95 of a value no mutant actually took invites reading it as a measurement when it is an
 * average of two. `Math.min` clamps the index so `q = 1` cannot walk off the end.
 */
function percentile(sortedAsc: readonly number[], q: number): number {
  if (sortedAsc.length === 0) return 0;
  const rank = Math.min(sortedAsc.length - 1, Math.ceil(q * sortedAsc.length) - 1);
  return sortedAsc[Math.max(0, rank)] ?? 0;
}

/**
 * `guiAllowed`/`clientType`/`basis` for a runner that was MEASURED in this run — i.e. every
 * verdict `buildReport` is grouping here reflects THIS run actually executing on that path.
 * Carried verdicts (`--resume`) never call this directly for their own `basis` — see the caller,
 * which overrides `basis` for those with one naming the prior run instead.
 */
function measuredExecutionContext(
  runner: RunnerKind,
  caps: BackendCapabilities,
  noClient = false, // R907: al-runner v3 ran with --no-client
): { guiAllowed: boolean; clientType: string; basis: string } {
  if (runner === "client-services") {
    return {
      guiAllowed: true,
      clientType: "Web",
      basis:
        "measured on the client-services batch-runner path (R69 Phase 2): GuiAllowed=Yes, " +
        "ClientType=Web — under this path an unhandled Confirm RAISES rather than returning its " +
        "default, so a mutant inside a Confirm branch can genuinely reach a different verdict " +
        "here than it would on the fenced path",
    };
  }
  // R60. Split by backend rather than asserted once: R57 measured the fenced `RunMutant` path
  // (`GuiAllowed=No`, `ClientType=ODataV4`). R895/R-901 measured al-runner v3: a test there answers
  // `GuiAllowed()` Yes and a Confirm is raised, the CLIENT branch, the opposite of the fenced path;
  // running without a client is the opt-in `alRunnerV3.noClient` (R-907, upstream aldevtools #7564).
  if (caps.kind === "al-runner-v3") {
    if (noClient) {
      return {
        guiAllowed: false,
        clientType: "al-runner v3 CLI, no client",
        basis:
          "measured on al-runner v3 with --no-client (R907, R-907): GuiAllowed() answers false and " +
          "Confirm, StrMenu and a page run raise CallbackNotAllowed as on BC's fenced path; a test " +
          "that passes through them is a flagged pass",
      };
    }
    return {
      guiAllowed: true,
      clientType: "al-runner v3 CLI",
      basis:
        "measured on al-runner v3 (R895, R-901): a test's GuiAllowed() answers Yes and a Confirm is " +
        "raised to the test's handler, so code behind GuiAllowed runs its client branch, unlike " +
        "BC's fenced path (GuiAllowed=No); to run without a client set alRunnerV3.noClient (R-907), " +
        "which cannot be used where al-runner refuses the tests without a client because the login " +
        "events are not pinned (upstream #10683, R1411)",
    };
  }
  // PR-479: bcdev-client runs a codeunit in a `/cs` web client session. Its GuiAllowed and ClientType are not measured
  // in 479a: the text says so rather than claim a measurement.
  if (isBcdevClient(caps.kind)) {
    return {
      guiAllowed: true,
      clientType: "Web (/cs client session)",
      basis:
        "NOT measured on this backend yet (PR-479 479a does not measure them): a /cs session is a web client " +
        "session, so GuiAllowed=Yes and ClientType=Web are assumed from the client-services path (R69 Phase 2)",
    };
  }
  // R654: bcdev is the only other backend (the .NET al-runner's "al-runner CLI" arm is gone).
  return {
    guiAllowed: false,
    clientType: "ODataV4",
    basis:
      "measured on the fenced RunMutant path (R57): every mutant executes in a " +
      "GuiAllowed=No, ClientType=ODataV4 session",
  };
}

/**
 * Groups this run's outcomes into `ReportValidity.executionContexts` — one entry per (runner,
 * carried) combination ACTUALLY present, in first-seen order.
 *
 * `carried` is part of the grouping key, not folded into `runner` alone: a carried verdict was NOT
 * measured by this run even when its runner is "fenced" too (this run may ALSO have measured
 * fenced verdicts directly), so conflating the two would let a resumed report understate itself as
 * a single, uniform measurement rather than the composite it actually is — see
 * `ReportValidity.executionContexts` for the full rationale, and the resume-hole note on
 * `CarriedVerdict.runner` (resume.ts) for why this specifically must not regress.
 *
 * Falls back to one zero-count "fenced" entry when there are no outcomes at all, so the field
 * stays non-empty on a run that quarantined before scoring anything — see
 * `ReportValidity.executionContexts`.
 */
function buildExecutionContexts(
  outcomes: readonly SessionOutcome[],
  caps: BackendCapabilities,
  resumedFrom: { readonly runId: number } | undefined,
  // R586 — see `ExecutionContext.runnerBuild`. On a v3 backend only, directly measured entries.
  runnerBuild?: {
    readonly version: string;
    readonly binarySha256: string;
    readonly runSeed?: number;
    readonly isolateTests?: true;
    readonly noClient?: true;
    readonly environment?: ExecutionContext["environment"];
    readonly license?: ExecutionContext["license"];
    readonly companies?: string;
    readonly refusedCutTail?: true;
    readonly stopGroups?: true;
  },
): ExecutionContext[] {
  const groups = new Map<string, { runner: RunnerKind; carried: boolean; verdictCount: number }>();
  for (const o of outcomes) {
    const runner: RunnerKind = o.runner ?? "fenced";
    const carried = o.carried === true;
    const key = `${runner}|${carried}`;
    const existing = groups.get(key);
    if (existing === undefined) groups.set(key, { runner, carried, verdictCount: 1 });
    else existing.verdictCount += 1;
  }
  if (groups.size === 0) {
    return [{ runner: "fenced", ...measuredExecutionContext("fenced", caps), verdictCount: 0 }];
  }
  // R129: only a directly-measured entry gets the build. A carried verdict was produced by a
  // DIFFERENT run, and stamping this run's observation onto it would be a provenance claim about a
  // session this one never made.
  const bcFields = {
    ...(runnerBuild !== undefined && caps.kind === "al-runner-v3"
      ? {
          runnerBuild: runnerBuild.version,
          binarySha256: runnerBuild.binarySha256,
          ...(runnerBuild.runSeed !== undefined ? { runSeed: runnerBuild.runSeed } : {}),
          ...(runnerBuild.isolateTests === true ? { isolateTests: true as const } : {}),
          ...(runnerBuild.noClient === true ? { noClient: true as const } : {}),
          ...(runnerBuild.environment !== undefined
            ? { environment: runnerBuild.environment }
            : {}),
          ...(runnerBuild.license !== undefined ? { license: runnerBuild.license } : {}),
          ...(runnerBuild.companies !== undefined ? { companies: runnerBuild.companies } : {}), // PR-282
          ...(runnerBuild.refusedCutTail === true ? { refusedCutTail: true as const } : {}), // PR-297
          ...(runnerBuild.stopGroups === true ? { stopGroups: true as const } : {}), // PR-256
        }
      : {}),
  };
  return [...groups.values()].map((g) => {
    const measured = measuredExecutionContext(g.runner, caps, runnerBuild?.noClient === true);
    if (!g.carried) {
      return { runner: g.runner, ...measured, ...bcFields, verdictCount: g.verdictCount };
    }
    // A carried verdict's basis names the run it actually came from, never this run's own
    // measurement claim — see the resume-hole rationale above.
    const basis =
      resumedFrom !== undefined
        ? `carried from run ${resumedFrom.runId} by --resume: not measured in this run — the prior run's own report is the authority on how it was produced`
        : "carried from a prior run by --resume: not measured in this run";
    return {
      runner: g.runner,
      guiAllowed: measured.guiAllowed,
      clientType: measured.clientType,
      basis,
      verdictCount: g.verdictCount,
    };
  });
}

/**
 * Builds the report from the run's event stream (spec 2026-08-05 §A). Exactly two parameters —
 * the closed statics set the run was GIVEN (`FoldStatics`: `caps`, `only`, `testsOnly`,
 * `stopHungSessions`) and the events it EMITTED — never a third. `BuildReportInput`, the ~19-field
 * hand-assembled bag this replaces, is deleted: everything beyond the four statics above is now
 * folded from `events` by `foldEvents` (report-fold.ts), which throws rather than defaulting when a
 * mandatory event is missing. See that file's doc comment for the full rationale.
 */
/**
 * R172: what each `EquivalenceRisk` means to a reader. Prose lives HERE and only here.
 */
export const EQUIVALENCE_RISK_EXPLANATIONS: Readonly<Record<string, string>> = {
  "load-fields":
    "This mutant deletes a `SetLoadFields` or `AddLoadFields` call. Business Central loads a missing " +
    "field when the code reads it, so the result is normally the same and only the speed differs. An " +
    "ordinary test rarely shows this. A test can: with the call, the later load fails if the row was " +
    "deleted in between, and can fail if it was changed; without the call there is no later load. So " +
    "a test that expects that error tells the two apart.",
  "lock-table":
    "This mutant deletes a `LockTable` call. The lock matters when two users work at the same time, " +
    "so an ordinary test in one session rarely shows this. The mutant may still do harm in " +
    "production: check that the lock is meant, and do not read a survivor here as proof that it is " +
    "not needed. One effect shows in a single session: with the lock, a later " +
    "`if Codeunit.Run(...)` in the same transaction stops with an error, and without it that call " +
    "runs. This was measured in a test's own code only.",
  "sort-key":
    "This mutant deletes a `SetCurrentKey` call. It matters mainly where the order of the rows decides " +
    "something: `FindFirst`, `FindLast`, a loop that depends on the order, a list that is shown. An " +
    "ordinary test rarely shows this unless it inserts rows whose order differs between the two " +
    "keys. Check whether the code after the call depends on the order.",
  "compared-value":
    "This mutant changes a literal on one side of a COMPARISON (`X = ''`, `X <> 0D`, `N = 5`), so " +
    "the comparison itself reads the value. For `=` and `<>` the branch changes only where the " +
    "other side equals the original literal or its substitute; for `<`, `>`, `<=` and `>=`, " +
    "for any value between the two. The mutant is equivalent only if no such value can reach this " +
    "comparison. Check whether a test drives the other side to one of those values before reading " +
    "a survivor here as equivalent.",
} satisfies Record<EquivalenceRisk, string>;

/**
 * The R166 identity a reader's mark is matched against. ONE definition, used by the per-row
 * `readerMark`, by the run-level `readerMarkedEquivalent`, and by `lethal explain`'s
 * `survivors[].markKey` (R265), so the key a reader copies is the key the join matches.
 *
 * The member is `identityKeyOf`'s rule (selection.ts), `||` and not `??`: a trigger row's
 * `procedureName` is "", not absent, so `??` never reached `triggerName` and every mark on a
 * trigger mutant was reported stale (R229).
 */
export function markIdentityOf(m: MutantOutcome): string {
  return serializeKey({
    astHash: m.astHash,
    codeunitName: m.codeunitName,
    procedureName: m.procedureName || m.triggerName || "",
    operatorName: m.operatorName,
    operatorMajor: m.operatorMajor,
    ordinal: m.identityOrdinal ?? 0,
  });
}

const memberHashOf = (m: { readonly memberHash?: string } | undefined) =>
  m?.memberHash !== undefined ? { memberHash: m.memberHash } : {};

/** R443: a row's identity tuple (`identityTupleOf`): `markIdentityOf` without the twin ordinal. */
export function markTupleOfRow(m: MutantOutcome): string {
  return markIdentityOf({ ...m, identityOrdinal: 0 });
}

/**
 * R265: what `lethal explain`'s `markKeysStale` means. Emitted exactly when the report's identity
 * scheme differs from this build's `IDENTITY_SCHEME`. It is R325's rule applied one step early:
 * `applyEquivalenceMarks` reports a mark stale when its scheme is not the run's, and the next run
 * under this build keys under `IDENTITY_SCHEME`, so a mark written from these keys at the report's
 * scheme would be stale there.
 */
export const MARK_KEYS_STALE_INTERPRETATION: Interpretation = {
  meaning:
    "These mark keys were made under the report's identity scheme (`reportScheme`), and this " +
    "build keys mutants under another (`buildScheme`). A mark written from them would be " +
    "reported stale on the next run under this build and never applied, because a key can name " +
    "a different mutant across schemes when an engine change renumbers twins. Re-run under this " +
    "build first, then take the keys from that report's explain.",
  entailedNegative:
    "It does not mean this report's verdicts are wrong. Only the keys are tied to the older scheme.",
  basis: "R325",
};

/**
 * R252: what a survivor with no `coverageAttribution` means in a report whose `coverageMode` is
 * `"none"`. Keyed to that field, which is why it lives beside `buildReport` rather than in
 * `ATTRIBUTION_INTERPRETATIONS`: there is no attribution to key it to.
 */
export const COVERAGE_NOT_MEASURED_INTERPRETATION: Interpretation = {
  meaning:
    'Coverage not measured. This report\'s `coverageMode` is "none", so this mutant ran ' +
    "against every green test and nothing recorded which of them executed the mutated code.",
  entailedNegative:
    "Neither covered nor uncovered: no coverage was collected to say which. Not evidence that a " +
    "test executed this code.",
  basis: "R252",
};

/** R939: the session's unexpected serve daemon closes by reason, from their events; undefined if none. */
function daemonClosesOf(events: readonly RunEvent[]): Record<string, number> | undefined {
  const out: Record<string, number> = {};
  for (const e of events) {
    if (e.type !== "serve-daemon-closed") continue;
    out[e.reason] = (out[e.reason] ?? 0) + 1;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** PR-671 §9: the run's prune summary, from the fold's prune events and each mutant's `prune`; absent outside `on`. */
export function bcReachPruneSummaryOf(
  folded: FoldedReport["prune"],
  mutants: readonly MutantOutcome[],
): BcReachPruneSummary | undefined {
  const pruned = mutants.filter((m) => m.prune !== undefined);
  if (folded === undefined && pruned.length === 0) return undefined;
  const bump = (r: Record<string, number>, k: string) => {
    r[k] = (r[k] ?? 0) + 1;
  };
  const notStoppedByCheck: Record<string, number> = {};
  const e0UnattestedByBatch: Record<string, number> = {};
  let prunedMs = 0;
  for (const m of pruned) {
    const p = m.prune;
    if (p === undefined) continue;
    prunedMs += p.prunedMs ?? 0;
    if (p.notStopped !== undefined) bump(notStoppedByCheck, p.notStopped);
    if (p.notStopped === "e0-unattested") bump(e0UnattestedByBatch, String(m.batchIndex));
  }
  const audits = folded?.audits ?? [];
  const uncheckedByFile: Record<string, number> = {};
  for (const m of mutants) if (m.cause === "prune-unchecked") bump(uncheckedByFile, m.file);
  return {
    qualification: folded?.qualification ?? [],
    counts: {
      e0: pruned.filter((m) => m.prune?.decision === "E0").length,
      suffixC: pruned.filter((m) => m.prune?.decision === "SUFFIX-C").length,
      stopped: pruned.filter((m) => m.prune?.stopped === true).length,
      rewalked: pruned.filter((m) => m.prune?.rewalked === true).length,
      notStoppedByCheck,
    },
    prunedMs,
    e0UnattestedByBatch,
    audits: {
      walk: audits.filter((a) => a.kind === "walk").length,
      batchEnd: audits.filter((a) => a.kind === "batch-end").length,
      match: audits.filter((a) => a.result === "match").length,
      mismatch: audits.filter((a) => a.result === "mismatch").length,
      unconfirmedMismatch: audits.filter((a) => a.result === "mismatch" && a.unconfirmed === true)
        .length,
      inconclusive: audits.filter((a) => a.result === "inconclusive").length,
    },
    ...(Object.keys(uncheckedByFile).length > 0 ? { pruneUncheckedByFile: uncheckedByFile } : {}),
  };
}

export function buildReport(statics: FoldStatics, events: readonly RunEvent[]): SessionReport {
  const input = foldEvents(statics, events);
  const daemonCloses = daemonClosesOf(events);
  // The two legacy fields are VIEWS over `input.excludedSites`, not a parallel computation — see
  // `FoldedReport.excludedSites`'s doc comment (report-fold.ts). Computed once here and reused
  // below, both in the caveats/scope-text derivations and in the final returned object.
  const notInstrumented = notInstrumentedView(input.excludedSites);
  const declarativeSites = declarativeSitesView(input.excludedSites);
  const counts = {
    killed: 0,
    survived: 0,
    noCoverage: 0,
    timeoutKilled: 0,
    knownSurvivors: 0,
    unstable: 0,
    errors: 0,
    deadlineExceeded: 0,
  };
  const mutants: MutantOutcome[] = [];

  for (const o of input.outcomes) {
    switch (o.verdict) {
      case "killed":
        counts.killed++;
        break;
      case "survived":
        counts.survived++;
        break;
      case "no-coverage":
        counts.noCoverage++;
        break;
      case "timeout-killed":
        counts.timeoutKilled++;
        break;
      case "known-survivor":
        counts.knownSurvivors++;
        break;
      case "error":
        counts.errors++;
        if (o.cause === "unstable") counts.unstable++;
        if (o.cause === "deadline-exceeded") counts.deadlineExceeded++;
        break;
    }
    const identity = identityKeyOf(o.mutant);
    const wk = withheldKillOf(o.verdict, o.cause, o.failureNote);
    const row: MutantOutcome = {
      mutantCode: o.mutant.mutantId,
      file: o.mutant.file,
      line: o.mutant.startLine,
      operatorName: o.mutant.operatorName,
      verdict: o.verdict,
      batchIndex: o.batchIndex,
      astHash: identity.astHash,
      codeunitName: identity.codeunitName,
      operatorMajor: identity.operatorMajor,
      ...(identity.ordinal > 0 ? { identityOrdinal: identity.ordinal } : {}),
      ...(SURVIVING_VERDICTS.has(o.verdict) ? memberHashOf(o.mutant) : {}),
      ...(o.unjudged !== undefined ? { unjudged: o.unjudged } : {}),
      // R69 Phase 2 Task 5: the one place an absent input `runner` is read as "fenced" — see
      // `MutantOutcome.runner`.
      runner: o.runner ?? "fenced",
      // R54, event-stream refactor: a carried outcome has NO `durationMs` (see
      // `SessionOutcome.priorDurationMs`'s doc comment) — its ORIGINAL cost is shown here from
      // `priorDurationMs` instead, deliberately never from `durationMs`, which is what keeps the
      // aggregate cost computation below correct without a filter.
      durationMs: o.carried === true ? (o.priorDurationMs ?? 0) : (o.durationMs ?? 0),
      ...(o.carried !== true && o.costMs !== undefined ? { costMs: o.costMs } : {}),
      ...(o.carried !== true && o.prune !== undefined ? { prune: o.prune } : {}),
      procedureName: o.mutant.procedureName,
      startIndex: o.mutant.startIndex,
      endIndex: o.mutant.endIndex,
      originalText: o.mutant.originalText,
      mutatedText: o.mutant.mutatedText,
      coveringTests: o.coveringTests ?? [],
      ...(o.coverageAttribution !== undefined
        ? { coverageAttribution: o.coverageAttribution }
        : {}),
      ...(o.coveredByStart !== undefined ? { coveredByStart: o.coveredByStart } : {}),
      ...(o.ranNothing === true ? { ranNothing: true as const } : {}),
      ...(o.guardObserved !== undefined ? { guardObserved: o.guardObserved } : {}),
      // GH-24: the grain is a SITE property, off the manifest entry like `hangCapable` below.
      ...(o.mutant.reachGrain !== undefined ? { reachGrain: o.mutant.reachGrain } : {}),
      ...(o.guardReached !== undefined ? { guardReached: o.guardReached } : {}),
      ...(o.reachedBy !== undefined ? { reachedBy: o.reachedBy } : {}),
      ...(o.carried === true ? { carried: true } : {}),
      ...(o.reachMeasuredInRun !== undefined ? { reachMeasuredInRun: o.reachMeasuredInRun } : {}),
      ...(o.measuredIn !== undefined ? { measuredIn: o.measuredIn } : {}),
      ...(o.mutant.triggerName !== undefined ? { triggerName: o.mutant.triggerName } : {}),
      ...(o.mutant.coverageArmNames !== undefined
        ? { coverageArmNames: o.mutant.coverageArmNames }
        : {}),
      ...(o.killingTest !== undefined ? { killingTest: o.killingTest } : {}),
      ...(o.failureNote !== undefined ? { failureNote: o.failureNote } : {}),
      ...(o.killingTestFailure !== undefined ? { killingTestFailure: o.killingTestFailure } : {}),
      ...(o.killPosition !== undefined ? { killPosition: o.killPosition } : {}),
      ...(o.stopEvidence !== undefined ? { stopEvidence: o.stopEvidence } : {}),
      ...(o.killReproduced === true ? { killReproduced: true as const } : {}),
      ...(o.reproducedFailure !== undefined ? { reproducedFailure: o.reproducedFailure } : {}),
      ...(o.cause !== undefined ? { cause: o.cause } : {}),
      ...(wk !== undefined ? { withheldKill: wk } : {}),
      ...(o.isolatedRecheck !== undefined ? { isolatedRecheck: o.isolatedRecheck } : {}),
      ...(o.shapedRecheck !== undefined ? { shapedRecheck: o.shapedRecheck } : {}),
      ...(o.aloneRecheck !== undefined ? { aloneRecheck: o.aloneRecheck } : {}),
      // R72: a SITE property, so it comes off the manifest entry and never off the outcome — it is
      // true of this mutant whatever happened when it ran.
      ...(o.mutant.platformKillMechanism !== undefined
        ? { platformKillMechanism: o.mutant.platformKillMechanism }
        : {}),
      // R196: also a SITE property, off the manifest entry for the same reason as its neighbour
      // above.
      ...(o.mutant.hangCapable !== undefined ? { hangCapable: o.mutant.hangCapable } : {}),
      // C02-01: the enclosing member's span, another SITE property off the manifest entry.
      ...(o.mutant.procedureStartLine !== undefined
        ? { procedureStartLine: o.mutant.procedureStartLine }
        : {}),
      ...(o.mutant.procedureEndLine !== undefined
        ? { procedureEndLine: o.mutant.procedureEndLine }
        : {}),
      // C02-09: the gap id and its block's span, another SITE property off the manifest entry.
      ...(o.mutant.gapId !== undefined ? { gapId: o.mutant.gapId } : {}),
      ...(o.mutant.blockStartLine !== undefined ? { blockStartLine: o.mutant.blockStartLine } : {}),
      ...(o.mutant.blockEndLine !== undefined ? { blockEndLine: o.mutant.blockEndLine } : {}),
    };
    // C02-01: decided per ROW, by this row's site, because mutant ids restart per batch (the
    // run-level lists below were keyed by bare `mutantCode` until R231). Same rule as that list:
    // risk on `survived` only. The row's `readerMark` is added below, from the run-level result.
    const risk = row.verdict === "survived" ? o.mutant.equivalenceRisk : undefined;
    mutants.push({ ...row, ...(risk !== undefined ? { equivalenceRisk: risk } : {}) });
  }
  // R1583: every survivor has a state, or its batch had no such test. That the state is right is the fold's to check.
  const withState = mutants.filter((m) => m.unjudged !== undefined).length;
  const surviving = counts.survived + counts.knownSurvivors;
  let unjudgedMismatch = input.unjudgedMismatch;
  if (withState + input.survivorsWithoutDoubt !== surviving) {
    // A bug of ours, treated as in `foldUnjudged`. Every count below is taken from these rows, so they add up again.
    unjudgedMismatch = [
      ...unjudgedMismatch,
      {
        what: `${surviving} survivor(s), but ${withState} with an unjudged state and ${input.survivorsWithoutDoubt} without doubt`,
      },
    ];
    mutants.forEach(({ unjudged: _wrong, ...m }, i) => {
      mutants[i] = SURVIVING_VERDICTS.has(m.verdict)
        ? { ...m, unjudged: { state: "not-known" } }
        : m;
    });
  }

  // R172 proposal 3. Matched here rather than in the fold because it needs the finished per-mutant
  // verdicts: whether a mark is "matched" or "contradicted" is a question about the OUTCOME, not
  // about the input the run was given.
  const marks = statics.equivalenceMarks;
  let readerMarkedEquivalent: SessionReport["readerMarkedEquivalent"];
  if (marks !== undefined && marks.length > 0) {
    // sol's final review (P1): the stream's OWN recorded `carryHidden` withholds a mutant too, not
    // only the caller's optional `carryDisabled`. A replay that omits `carryDisabled` must not let
    // rule 2 land a singleton's mark on a twin a line filter or a refusal hid from the numbering.
    const recordedHidden = input.numbering?.carryHidden;
    const hiddenTuples = new Set(recordedHidden?.tuples ?? []);
    const hiddenFiles = new Set((recordedHidden?.files ?? []).map((f) => f.replaceAll("\\", "/")));
    const carryOff = input.outcomes.map(
      (o) =>
        isCarryDisabled(o.mutant, statics.carryDisabled) ||
        isCarryDisabled(o.mutant, hiddenTuples) ||
        hiddenFiles.has(o.mutant.file.replaceAll("\\", "/")),
    );
    const marked: EquivalenceMarkReport = applyEquivalenceMarks(
      marks,
      // R307 section 3: a mutant whose carry is disabled is not offered to any mark, so a mark on
      // its key reads stale this run. `mutants[i]` was built from `input.outcomes[i]`.
      mutants
        .map((m, i) => ({
          batchIndex: m.batchIndex,
          mutantCode: m.mutantCode,
          identity: markIdentityOf(m),
          file: m.file,
          tuple: markTupleOfRow(m),
          verdict: m.verdict,
          // R1543: from the outcome, because a killed row does not carry it.
          ...memberHashOf(input.outcomes[i]?.mutant),
        }))
        .filter((_, i) => carryOff[i] !== true),
      // R325: this report's keys are made by this build.
      IDENTITY_SCHEME,
      // R214: and under this build's effective symbols.
      statics.buildSymbols,
      // R443: this run's RECORDED numbering facts. Absent (an older stream): every mark refused.
      input.numbering !== undefined
        ? {
            numberingDigest: input.numbering.numberingDigest,
            twinSites: new Set(input.numbering.twinSites),
          }
        : undefined,
    );
    const judgedOn = judgedOnOf(marks, input.sourceSha256);
    readerMarkedEquivalent = {
      ...(judgedOn !== undefined ? { judgedOn } : {}),
      matched: [...marked.matched].sort(byBatchThenCode).map((m) => ({
        batchIndex: m.batchIndex,
        mutantCode: m.mutantCode,
        key: m.key,
        reason: m.reason,
      })),
      stale: marked.stale.map((m) => m.key).sort(),
      contradicted: [...marked.contradicted].sort(byBatchThenCode).map((c) => ({
        batchIndex: c.batchIndex,
        mutantCode: c.mutantCode,
        key: c.key,
        reason: c.reason,
        verdict: c.verdict,
      })),
      notJudged: [...marked.notJudged].sort(byBatchThenCode).map((m) => {
        const row = mutants.find(
          (x) => x.batchIndex === m.batchIndex && x.mutantCode === m.mutantCode,
        );
        const why = [row?.cause, row?.failureNote].filter((x) => x !== undefined).join(": ");
        return {
          batchIndex: m.batchIndex,
          mutantCode: m.mutantCode,
          key: m.key,
          reason: m.reason,
          why: why === "" ? "no reason recorded" : why,
        };
      }),
      refused: [...marked.refused]
        .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
        .map((r) => ({
          key: r.key,
          reason: r.reason,
          ...(r.file !== undefined ? { file: r.file } : {}),
          ...(r.line !== undefined ? { line: r.line } : {}),
          ...(r.markReason !== undefined ? { markReason: r.markReason } : {}),
        })),
    };
  }
  // C02-01: ONE source of truth for a row's `readerMark`: the run-level classification above. A row
  // carries the mark only when that mark is `matched`, and only on a surviving verdict. A per-row
  // lookup disagreed with the list when two rows share one identity (the matcher keeps the last
  // row, so a survivor could carry a mark the list calls `contradicted`). R443: joined by the
  // matched ROW (batchIndex, mutantCode), never by key: under rule 2 a mark's own key may now
  // belong to another row.
  const matchedMarks = new Map(
    (readerMarkedEquivalent?.matched ?? []).map((m) => [mutantRef(m.batchIndex, m.mutantCode), m]),
  );
  for (const [i, m] of mutants.entries()) {
    const mark = SURVIVING_VERDICTS.has(m.verdict)
      ? matchedMarks.get(mutantRef(m.batchIndex, m.mutantCode))
      : undefined;
    if (mark !== undefined) {
      mutants[i] = { ...m, readerMark: { key: mark.key, reason: mark.reason } };
    }
  }

  const denom = counts.killed + counts.timeoutKilled + counts.survived;
  // Only mutants that actually RAN carry a duration; `no-coverage` and known-survivor skips
  // record 0. Including those zeros would drag the mean toward a cost nothing paid, which is the
  // opposite of useful when the number exists to extrapolate a bigger run.
  //
  // R54: a CARRIED verdict (`--resume`) is excluded too, and for a sharper reason than the zeros.
  // Its duration is real but was spent in a DIFFERENT run, so counting it here made `mutantsMs`
  // exceed `totalMs` — measured on a resumed partner project sweep: 2200.4 s of "mutants" inside a
  // 2109.7 s run, with `overhead` clamped to 0 to hide the contradiction. These numbers exist to
  // extrapolate what a bigger run will COST, and time this run never spent is the one thing that
  // must not be in them.
  //
  // No `.filter((o) => o.carried !== true)` here any more (event-stream refactor): the fold
  // (report-fold.ts) never populates a carried outcome's `durationMs` at all — only
  // `priorDurationMs`, which this map deliberately does not read — so a carried cost cannot reach
  // this sum even by accident. That is R54 made unrepresentable rather than guarded by a filter
  // someone could forget.
  const durations = input.outcomes
    .map((o) => o.durationMs ?? 0)
    .filter((d) => d > 0)
    .sort((a, b) => a - b);
  const mutantsMs = durations.reduce((n, d) => n + d, 0);
  // PR-599 (R1300): the calls by role, over the mutants this session scored with a cost.
  const costed = mutants.flatMap((m) => (m.costMs !== undefined ? [m.costMs] : []));
  const costByRoleMs =
    costed.length === 0
      ? undefined
      : (() => {
          const sum = (k: keyof MutantCostMs) => costed.reduce((n, c) => n + c[k], 0);
          const roles = {
            covering: sum("covering"),
            warmReplay: sum("warmReplay"),
            reproduce: sum("reproduce"),
            confirm: sum("confirm"),
            prefetch: sum("prefetch"),
          };
          const totalMs = Object.values(roles).reduce((n, v) => n + v, 0);
          return {
            ...roles,
            mutants: costed.length,
            totalMs,
            perMutantMeanMs: Math.round(totalMs / costed.length),
          };
        })();
  // Survivors grouped by the procedure they live in — the ranking INPUT, not a ranking.
  type MutableGroup = {
    file: string;
    codeunitName: string;
    procedureName: string;
    coverageArmNames?: readonly string[];
    survived: number;
    noCoverage: number;
    killed: number;
    survivorCodes: string[];
  };
  const groups = new Map<string, MutableGroup>();
  for (const o of input.outcomes) {
    // R1508: one file can hold several objects with one member name, and an id is unique per object type only.
    const key = `${o.mutant.file}::${o.mutant.objectType}::${o.mutant.codeunitId}::${memberGroupNameOf(o.mutant) || "<object>"}`;
    let g = groups.get(key);
    if (g === undefined) {
      g = {
        file: o.mutant.file,
        codeunitName: o.mutant.codeunitName,
        procedureName: o.mutant.procedureName || o.mutant.triggerName || "",
        ...(o.mutant.coverageArmNames !== undefined
          ? { coverageArmNames: o.mutant.coverageArmNames }
          : {}),
        survived: 0,
        noCoverage: 0,
        killed: 0,
        survivorCodes: [],
      };
      groups.set(key, g);
    }
    if (o.verdict === "survived") {
      g.survived++;
      g.survivorCodes.push(o.mutant.mutantId);
    } else if (o.verdict === "no-coverage") g.noCoverage++;
    else if (o.verdict === "killed" || o.verdict === "timeout-killed") g.killed++;
  }
  const survivorsByProcedure = [...groups.values()]
    .filter((g) => g.survived > 0)
    .sort((a, b) => b.survived - a.survived || a.file.localeCompare(b.file));

  const testFiles: Record<string, string> = {};
  for (const t of input.baselineTests) {
    if (t.file !== undefined) testFiles[t.codeunitName] = t.file;
  }

  const scored = counts.killed + counts.timeoutKilled + counts.survived;
  const caveats: Caveat[] = [];
  if (!input.baselineGreen) caveats.push("baseline-red");
  // R190 — see CAVEAT_INTERPRETATIONS["all-errors"]. Every recorded mutant errored, so nothing was
  // measured; without this the report read as a completed, merely narrowed run.
  const allErrors = input.outcomes.length > 0 && counts.errors === input.outcomes.length;
  if (allErrors) caveats.push("all-errors");
  // R844 - see CAVEAT_INTERPRETATIONS["some-errors"]. Some rows errored and some did not: the
  // errored ones are outside `mutationScore`. Never together with "all-errors".
  if (counts.errors > 0 && !allErrors) caveats.push("some-errors");
  // R1108 - see CAVEAT_INTERPRETATIONS["withheld-kills"].
  if (mutants.some((m) => m.withheldKill !== undefined)) caveats.push("withheld-kills");
  // PR-144 - see CAVEAT_INTERPRETATIONS["isolated-recheck-kills"].
  if (mutants.some((m) => m.isolatedRecheck !== undefined)) caveats.push("isolated-recheck-kills");
  // PR-596 (R1299): the recheck's own budget ran out with withheld kills it never rechecked.
  if (events.some((e) => e.type === "warning" && e.code === "recheck-budget-exhausted"))
    caveats.push("recheck-budget-exhausted");
  // PR-537 - see CAVEAT_INTERPRETATIONS["shaped-recheck-kills"].
  if (mutants.some((m) => m.shapedRecheck !== undefined)) caveats.push("shaped-recheck-kills");
  // PR-538 - see CAVEAT_INTERPRETATIONS["alone-recheck-verdicts"].
  if (mutants.some((m) => m.aloneRecheck !== undefined)) caveats.push("alone-recheck-verdicts");
  // R1131 - see CAVEAT_INTERPRETATIONS["workdate-changed"]; the count is in the banner's error breakdown.
  if (mutants.some((m) => m.cause === "workdate-changed")) caveats.push("workdate-changed");
  // R221: `--exclude` narrows the measured scope exactly as `--only` does, so it raises the same
  // caveat. Pushed once even when both flags are used -- the caveat says "this is not a project
  // score", and that is one fact however many flags produced it.
  // PR-171: `--confirm-from` narrows to a chosen slice of mutants, which is the same fact.
  // PR-556: a hybrid run's report holds the BC rows only (the trusted ones are the merge's), the same fact.
  if (
    input.only !== undefined ||
    input.exclude !== undefined ||
    input.confirm !== undefined ||
    input.hybrid !== undefined ||
    input.changedTests !== undefined
  )
    caveats.push("narrowed");
  // See CAVEAT_INTERPRETATIONS["operator-narrowed"] for what this caveat means to a reader.
  if (input.operators !== undefined) caveats.push("operator-narrowed");
  if (input.lines !== undefined) caveats.push("line-narrowed");
  // See CAVEAT_INTERPRETATIONS["tests-narrowed"] for what this caveat means to a reader.
  // R745: also raised by any test `--exclude-test` left out.
  const testsExcludedByName = (input.excludedTests ?? []).some(
    (t) => t.reason === "exclude-test" || t.reason === "company-write",
  );
  if ((input.testsOnly !== undefined && input.testsOnly.length > 0) || testsExcludedByName)
    caveats.push("tests-narrowed");
  if (notInstrumented.files.length > 0) caveats.push("uninstrumentable-files");
  // R307: files refused whole by the instrumentation trial. See CAVEAT_INTERPRETATIONS["files-refused"].
  const refusedRows = input.excludedSites.files.filter(
    (f) => f.reason === "instrumentation-refused",
  );
  if (refusedRows.length > 0) caveats.push("files-refused");
  // R399: undecided-#if and not-instrumentable rows that hold sites, which narrow `reliability`.
  const undecidedRows = input.excludedSites.files.filter(
    (f) => f.reason === "preproc-undecided" && f.sites > 0,
  );
  const notInstrumentableRows = input.excludedSites.files.filter(
    (f) => f.reason === "not-instrumentable" && f.sites > 0,
  );
  const leftOutRows = [...undecidedRows, ...notInstrumentableRows];
  // R447: sites the hang checks refused (R196, R487/R501). Only rows WITH sites narrow, like R399's.
  const hangRows = input.excludedSites.files.filter(
    (f) => f.reason === "hang-refused" && f.sites > 0,
  );
  // R144 — see CAVEAT_INTERPRETATIONS["declarative-sites-dropped"]. Pushed on the SITE count, not
  // the file count, for the same reason the caveat exists at all: a run that declined one site and
  // a run that declined 154 must not read alike.
  if (declarativeSites.siteCount > 0) caveats.push("declarative-sites-dropped");
  // R214 - see CAVEAT_INTERPRETATIONS["preproc-files-refused"]. Pushed on the FILE count: a refused file can have 0 sites (r3, I5).
  if (input.excludedSites.files.some((f) => f.reason === "preproc-undecided"))
    caveats.push("preproc-files-refused");
  if (input.staleTestApp !== undefined) caveats.push("stale-test-app");
  // See CAVEAT_INTERPRETATIONS["tests-permission-refused"] for what this caveat means to a reader.
  const permissionsRefusedTests = input.permissionsRefusedTests ?? [];
  if (permissionsRefusedTests.length > 0) caveats.push("tests-permission-refused");
  // See CAVEAT_INTERPRETATIONS["tests-testpage-unsupported"] for what this caveat means to a
  // reader.
  const testPageUnsupportedTests = input.testPageUnsupportedTests ?? [];
  if (testPageUnsupportedTests.length > 0) caveats.push("tests-testpage-unsupported");
  // R1135: how many of those are request-page refusals (a subset by construction).
  const requestPageCount = testPageUnsupportedTests.filter((t) =>
    (input.requestPageTests ?? []).includes(t),
  ).length;
  // See CAVEAT_INTERPRETATIONS["tests-testpage-refused"].
  const testPageRefusedTests = input.testPageRefusedTests ?? [];
  if (testPageRefusedTests.length > 0) caveats.push("tests-testpage-refused");
  // R1486 - see CAVEAT_INTERPRETATIONS["tests-stale-part-refused"].
  const stalePartRefusedTests = input.stalePartRefusedTests ?? [];
  if (stalePartRefusedTests.length > 0) caveats.push("tests-stale-part-refused");
  // R658 - see CAVEAT_INTERPRETATIONS["baseline-test-stopped"].
  if (input.baselineStopped !== undefined) caveats.push("baseline-test-stopped");
  // R403 phase C - see CAVEAT_INTERPRETATIONS["tests-compiled-out"] and ["test-symbols-unverified"].
  const testBuildSymbols = input.testBuildSymbols ?? [];
  const excludedTests = input.excludedTests ?? [];
  const testSymbolsUnverifiedFiles = input.testSymbolsUnverifiedFiles ?? [];
  if (excludedTests.some((t) => t.reason === "compiled-out")) caveats.push("tests-compiled-out");
  if (testSymbolsUnverifiedFiles.length > 0) caveats.push("test-symbols-unverified");
  // R631 - see CAVEAT_INTERPRETATIONS["project-symlink-skipped"]. From the warning itself: no field.
  if (events.some((e) => e.type === "warning" && e.code === "project-symlink-skipped"))
    caveats.push("project-symlink-skipped");
  // PR-584 - see CAVEAT_INTERPRETATIONS["run-timings-void"]. From the warning itself: no field.
  if (events.some((e) => e.type === "warning" && e.code === "run-timings-void"))
    caveats.push("run-timings-void");
  // PR-658 - see CAVEAT_INTERPRETATIONS["run-froze"]. From the warning itself, on every host: no field.
  if (events.some((e) => e.type === "warning" && e.code === "run-froze")) caveats.push("run-froze");
  // PR-671 §5 - see CAVEAT_INTERPRETATIONS["prune-audit-mismatch"]. From the event, even when nothing was bucketed.
  if (events.some((e) => e.type === "prune-audit-mismatch")) caveats.push("prune-audit-mismatch");
  // PR-671 §9 - see CAVEAT_INTERPRETATIONS["bc-reach-prune-sampled"]. Review M1: only when a pruned SURVIVOR is left
  // in the report (an error row, a bucketed one included, rests on no audit).
  if (mutants.some((m) => m.verdict === "survived" && m.prune?.stopped === true))
    caveats.push("bc-reach-prune-sampled");
  // PR-589 review S3: the run's own suspend-log verdict, so a reader (bench-record) never re-judges a window it can
  // only guess. `void` wins over `clean`; absent when the host had no log (or the report predates PR-589).
  const suspendLog: "clean" | "void" | undefined = events.some(
    (e) => e.type === "warning" && e.code === "run-timings-void",
  )
    ? "void"
    : events.some((e) => e.type === "warning" && e.code === "run-suspend-log")
      ? "clean"
      : undefined;
  // PR-472, R1412, R584 - see CAVEAT_INTERPRETATIONS. From the warning itself: no field. `-off` only in an older run's events.
  for (const code of ["kill-ledger-off", "kill-ledger-on", "runtime-untested"] as const)
    if (events.some((e) => e.type === "warning" && e.code === code)) caveats.push(code);
  // PR-479 - see CAVEAT_INTERPRETATIONS["client-no-coverage"]. From the backend's identity and its coverage mode: on a
  // bcdev-client report with coverage OFF only. PR-511: `client-mode-risks` is on EVERY bcdev-client report.
  if (isBcdevClient(input.caps.kind)) {
    if (input.caps.coverage === "none") caveats.push("client-no-coverage");
    caveats.push("client-mode-risks");
    if (events.some((e) => e.type === "warning" && e.code === "client-suite-restore-failed"))
      caveats.push("client-suite-restore-failed");
  }
  // R922 (4) - see CAVEAT_INTERPRETATIONS["al-runner-v3-serve-default-fallback"]. From the warning itself: no field.
  if (events.some((e) => e.type === "warning" && e.code === "al-runner-v3-serve-default-fallback"))
    caveats.push("al-runner-v3-serve-default-fallback");
  // R786 - see CAVEAT_INTERPRETATIONS["al-runner-v3-serve-default-fallback-warmup"]. From the warning itself: no field.
  if (
    events.some(
      (e) => e.type === "warning" && e.code === "al-runner-v3-serve-default-fallback-warmup",
    )
  )
    caveats.push("al-runner-v3-serve-default-fallback-warmup");
  // R907 - see CAVEAT_INTERPRETATIONS["al-runner-v3-coverage-off"].
  if ((input.caps.coverageOffFiles ?? []).length > 0) caveats.push("al-runner-v3-coverage-off");
  // PR-739 - see CAVEAT_INTERPRETATIONS["al-runner-v3-measure-mode"].
  if (input.caps.alRunnerMeasure !== undefined) caveats.push("al-runner-v3-measure-mode");
  // PR-381 (R1197) - see CAVEAT_INTERPRETATIONS["survivors-beside-unrun-tests"]. After the coverage-off
  // push above: the count's hint part reads it.
  // The field is filled for al-runner-v3 and bcdev (PR-387); the fold picks each backend's own list.
  const notRunField =
    input.caps.kind === "al-runner-v3" || isBcServer(input.caps.kind)
      ? {
          notRunAtBaseline: input.notRunAtBaseline,
          baselinePassed: input.baselinePassed, // PR-556: same backends
          failedAtBaseline: input.failedAtBaseline,
        }
      : {};
  const notRun = notRunSurvivors(
    {
      backend: input.caps.kind,
      ...notRunField,
      ...(input.caps.kind === "al-runner-v3" && input.refusedAtBaseline !== undefined
        ? { refusedAtBaseline: input.refusedAtBaseline }
        : {}),
      ...(input.stalePartRefusedTests !== undefined
        ? { stalePartRefused: { tests: input.stalePartRefusedTests } }
        : {}),
      mutants,
      validity: { caveats },
    },
    { killed: counts.killed + counts.timeoutKilled, survived: counts.survived }, // as `mutationScore`
  );
  if (notRun !== undefined) caveats.push("survivors-beside-unrun-tests");
  if (unjudgedMismatch.length > 0) caveats.push("unjudged-mismatch");
  if (statics.recheckUnfinished !== undefined) caveats.push("recheck-unfinished"); // R1587
  // R1590: known and empty means that no baseline test called .NET.
  if (input.nearestDotnet !== undefined && input.nearestDotnet.flaggedTests?.length !== 0)
    caveats.push("nearest-dotnet-version");
  // R912 - see CAVEAT_INTERPRETATIONS["time-budget-reached"].
  if (input.timeBudget !== undefined) caveats.push("time-budget-reached");
  // R1049 - see CAVEAT_INTERPRETATIONS["nondebuggable-no-coverage"]. The flag is a SITE property
  // off the manifest entry, so no report field is needed.
  // PR-511 (amendment 4 item 6): any BC-server backend with coverage on, bcdev-client's client-fenced included.
  if (
    isBcServer(input.caps.kind) &&
    input.caps.coverage !== "none" &&
    input.outcomes.some((o) => o.verdict === "no-coverage" && o.mutant.nonDebuggable === true)
  )
    caveats.push("nondebuggable-no-coverage");
  // See CAVEAT_INTERPRETATIONS["runner-disagreement"] for what this caveat means to a reader.
  const runnerDisagreementTests = input.runnerDisagreementTests ?? [];
  if (runnerDisagreementTests.length > 0) caveats.push("runner-disagreement");
  // R53, spec §5 — see CAVEAT_INTERPRETATIONS["stop-hung-sessions"] for what this caveat means to
  // a reader. `ObservedAny` lives in a SingleInstance codeunit's memory and dies with the stopped
  // session, which is WHY no attestation survives to check.
  //
  // Only when the flag actually produced one. The flag alone is a setting; a scored timeout is a
  // claim, and it is the claim that needs qualifying.
  if (input.stopHungSessions === true && counts.timeoutKilled > 0) {
    caveats.push("stop-hung-sessions");
  }
  // GitHub #49 — see CAVEAT_INTERPRETATIONS["stop-answer-400"]. Read off the assembled rows, so a
  // row carried by `--resume` counts too; a row with no `stopEvidence` (an older store) never does.
  if (
    mutants.some(
      (m) => m.verdict === "timeout-killed" && m.stopEvidence === "begin-transaction-world",
    )
  ) {
    caveats.push("stop-answer-400");
  }
  // R206 — see CAVEAT_INTERPRETATIONS["session-warm"]. Every report with a grouped call: the
  // ruling applies to every verdict measured that way, not only to the kills it moved.
  if ((input.groupedCalls ?? 0) > 0) caveats.push("session-warm");
  // See CAVEAT_INTERPRETATIONS.resumed for what this caveat means to a reader.
  if (input.resumedFrom !== undefined) caveats.push("resumed");
  // PR-595 (R1298): derived from the drift's FLIPS (the folded events), never from the warning code. An unknown
  // comparison alone is said in the field and the console, not as this caveat.
  // R1298: only a flip that touches a mutant, or may: any other flip is in the field and the warning.
  const drift = input.resumeBaselineDrift;
  if (drift !== undefined && drift.mutants.length + drift.coverageUnknown.length > 0)
    caveats.push("resume-baseline-drift");
  // PR-456: derived from the carried ROWS (`mutant-carried` with `acrossRestart`), never the warning code.
  if (input.carriedAcrossRestart !== undefined) caveats.push("resumed-across-restart");
  if (input.untargetedTriggerCount > 0) caveats.push("untargeted-triggers");
  if (input.unplaceableCount > 0) caveats.push("attribution-unplaceable");
  // R72 — see CAVEAT_INTERPRETATIONS["platform-artifact-kills"]. Built from the mutant rows just
  // assembled rather than from `input.outcomes`, so each id it lists (R231 `mutantRef`) names
  // exactly one row of the report's own `mutants` array, by `batchIndex` and `mutantCode`.
  //
  // KILLED only, and `timeout-killed` deliberately not included: a timeout is already its own
  // qualified outcome (design §6.7) and folding a second hedge into it would say nothing new.
  const platformKillsByMechanism = new Map<string, MutantOutcome[]>();
  for (const m of mutants) {
    if (m.verdict !== "killed") continue;
    // R72's site tag, then R1121's failure-text mechanisms (PR-143); a mutant can be listed under both.
    const mechanisms = [
      ...(m.platformKillMechanism !== undefined ? [m.platformKillMechanism] : []),
      ...failureTextMechanisms(m.killingTestFailure),
    ];
    for (const mechanism of mechanisms) {
      const list = platformKillsByMechanism.get(mechanism);
      if (list === undefined) platformKillsByMechanism.set(mechanism, [m]);
      else list.push(m);
    }
  }
  if (platformKillsByMechanism.size > 0) caveats.push("platform-artifact-kills");
  // R172, R983: survivors whose SITE carries an elevated equivalence risk (manifest), already on the
  // row above, so the row and this list cannot disagree.
  const equivalentByRisk = new Map<string, MutantOutcome[]>();
  for (const m of mutants) {
    if (m.verdict !== "survived") continue;
    const risk = m.equivalenceRisk;
    if (risk === undefined) continue;
    const list = equivalentByRisk.get(risk);
    if (list === undefined) equivalentByRisk.set(risk, [m]);
    else list.push(m);
  }
  const likelyEquivalentSurvivors =
    equivalentByRisk.size === 0
      ? undefined
      : {
          count: [...equivalentByRisk.values()].reduce((n, l) => n + l.length, 0),
          byRisk: [...equivalentByRisk.entries()]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([risk, list]) => ({
              risk,
              mutants: refsOf(list),
              meaning: EQUIVALENCE_RISK_EXPLANATIONS[risk] ?? risk,
            })),
        };
  const platformArtifactKills =
    platformKillsByMechanism.size === 0
      ? undefined
      : {
          // Distinct mutants: one listed under two mechanisms (PR-143) counts once.
          killedCount: new Set([...platformKillsByMechanism.values()].flat()).size,
          byMechanism: [...platformKillsByMechanism.entries()]
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([mechanism, list]) => ({
              mechanism,
              mutants: refsOf(list),
              // A tag with no explanation in THIS build is named rather than dropped: the manifest
              // may have been written by a different engine version, and silently un-screening a
              // mutant because a string is unrecognised is the empty-vs-empty failure this repo is
              // named for.
              explanation:
                PLATFORM_FAILURE_TEXT_MECHANISMS.find((t) => t.mechanism === mechanism)
                  ?.explanation ??
                (mechanism in PLATFORM_KILL_MECHANISM_EXPLANATIONS
                  ? PLATFORM_KILL_MECHANISM_EXPLANATIONS[
                      mechanism as keyof typeof PLATFORM_KILL_MECHANISM_EXPLANATIONS
                    ]
                  : `no explanation is registered in this build for the site tag "${mechanism}" — it was written by a different engine version`),
            })),
          diagnosis: PLATFORM_ARTIFACT_KILL_DIAGNOSIS,
        };
  // R121 — the assertion screen. Built over `killed` + `timeout-killed`, which is the population
  // `scripts/r121-classify-eval.ts` scored the rule over; narrowing it here would ship a rule
  // different from the measured one.
  const screenedKills = mutants.filter(
    (m) => m.verdict === "killed" || m.verdict === "timeout-killed",
  );
  const killsWithText = screenedKills.filter((m) => m.killingTestFailure !== undefined);
  // One rule for every backend (`killMessageOf`): al-runner-v3 writes BC's own message with no
  // `<Type>: ` prefix (R657). R654 removed R553's al-runner arm with the .NET al-runner.
  const flaggedKills = killsWithText.filter(
    (m) => !looksLikeAssertionFailure(killMessageOf(m.killingTestFailure)),
  );
  const runnerRefusals = flaggedKills.filter((m) =>
    looksLikeRunnerRefusal(killMessageOf(m.killingTestFailure)),
  );
  if (flaggedKills.length > 0) caveats.push("kills-without-assertion");
  const discrimination: AssertionScreenDiscrimination =
    killsWithText.length === 0
      ? "no-text"
      : flaggedKills.length === 0
        ? "none"
        : flaggedKills.length === killsWithText.length
          ? "vacuous"
          : "partial";
  const assertionScreen =
    screenedKills.length === 0
      ? undefined
      : {
          kills: screenedKills.length,
          killsWithText: killsWithText.length,
          killsWithoutText: screenedKills.length - killsWithText.length,
          flagged: flaggedKills.length,
          flaggedMutants: refsOf(flaggedKills),
          discrimination,
          discriminationNote: ASSERTION_SCREEN_DISCRIMINATION_NOTES[discrimination],
          runnerRefusals: runnerRefusals.length,
          runnerRefusalMutants: refsOf(runnerRefusals),
          diagnosis: ASSERTION_SCREEN_DIAGNOSIS,
        };
  // PR-36 (R1048, #8160): label the verdicts resting on the session scan's at-risk tests. A kill's `killingTest` is the bare
  // method name, so it is resolved through the mutant's own covering tests (qualified names): it is labelled when every
  // covering test of that method name is at risk, and listed as ambiguous when some are and some are not.
  const restrictiveTests = input.restrictiveDefaultTests ?? [];
  const restrictiveDefault = (() => {
    if (restrictiveTests.length === 0) return undefined;
    const atRisk = new Set(restrictiveTests.map((t) => t.test));
    const methodOf = (q: string) => q.slice(q.lastIndexOf(".") + 1).toLowerCase();
    const kills: MutantOutcome[] = [];
    const ambiguous: MutantOutcome[] = [];
    for (const m of screenedKills) {
      if (m.killingTest === undefined) continue;
      // al-runner-v3 records the bare method; compare method parts so a qualified name reads the same
      const killer = methodOf(m.killingTest);
      const candidates = (m.coveringTests ?? []).filter((c) => methodOf(c) === killer);
      const risky = candidates.filter((c) => atRisk.has(c));
      if (risky.length === 0) continue;
      if (risky.length === candidates.length) kills.push(m);
      else ambiguous.push(m);
    }
    const survivors = mutants.filter(
      (m) =>
        m.verdict === "survived" &&
        (m.coveringTests ?? []).length > 0 &&
        (m.coveringTests ?? []).every((c) => atRisk.has(c)),
    );
    return {
      issue: "#8160" as const,
      tests: restrictiveTests.map((t) => ({ ...t })),
      kills: refsOf(kills),
      killsAmbiguous: refsOf(ambiguous),
      survivors: refsOf(survivors),
      diagnosis: RESTRICTIVE_DEFAULT_DIAGNOSIS,
    };
  })();
  if (restrictiveDefault !== undefined) caveats.push("tests-restrictive-default-at-risk");
  // PR-307 (R1168): the label, and the caveat when the backend's session kind differs from the CI's.
  const sessionKind = input.sessionKindSensitive;
  if (sessionKind !== undefined && sessionKind.backendSessionKind !== sessionKind.ciSessionKind)
    caveats.push("session-kind-mismatch");
  // R1423: the one fact behind every way a session ends early. A session that finishes writes one row per planned
  // mutant (1,824 of 1,824 stored runs), so fewer rows than planned means a part was never measured, whatever the cause.
  const missingRows = Math.max(
    0,
    input.plannedMutants - input.outcomes.length - (input.changedTests?.answers.length ?? 0),
  );
  const stop = input.timeBudget;
  const narrowed =
    input.only !== undefined ||
    // R221: an exclusion narrows the measured scope like any other filter, so `reliability` must
    // say so. A run whose config quietly excludes half a project and reports `full` is the exact
    // shape of over-claim this field exists to prevent.
    input.exclude !== undefined ||
    input.operators !== undefined ||
    input.lines !== undefined ||
    input.confirm !== undefined ||
    (input.testsOnly !== undefined && input.testsOnly.length > 0) ||
    testsExcludedByName ||
    // R307: a refused file's sites were never mutated, so the score is not a whole-project score.
    refusedRows.length > 0 ||
    // R399: the same holds for a file left out because its `#if` is undecided (R214) or its
    // object kind cannot carry the selector var. Only rows WITH sites: an undecided file can hold
    // none, and then nothing is missing from the score. Compiled-out and declarative rows are not
    // measurable sites, so they stay out of this.
    leftOutRows.length > 0 ||
    // R447: a site the hang checks refused (R196, R487/R501) was never mutated either.
    hangRows.length > 0 ||
    missingRows > 0 ||
    // R1423: three kinds that are a part even when every planned mutant has a row: a hybrid run's BC half, a quarantined
    // session (its last row is the stranded one) and a slowdown stop (its window's rows are `error`).
    input.hybrid !== undefined ||
    input.changedTests !== undefined ||
    input.quarantined !== undefined ||
    stop?.stoppedByTierSlowdown !== undefined;
  // R190: a run that measured nothing is degraded whatever its baseline said.
  const degraded = !input.baselineGreen || allErrors;
  const reliability =
    narrowed && degraded
      ? "narrowed-degraded"
      : narrowed
        ? "narrowed"
        : degraded
          ? "degraded"
          : "full";
  // R127: the file axis and the operator axis are described separately, because they narrow
  // different things and a reader who sees one number has to be able to tell which narrowing
  // produced it. The `--only` wording is unchanged; a run with no `--only` now reads as the plain
  // file count even when `--tests-only` or `--operator` narrowed it, instead of the old
  // empty-patterns " (40 of 40 .al files)" that named a narrowing on the wrong axis.
  // R221: the exclusion is named on the same axis as `--only`, because both narrow FILES and a
  // reader seeing one file count has to be able to tell what produced it. Appended rather than
  // replacing, so a run using both flags shows both.
  const excludeScope =
    input.exclude !== undefined
      ? `, excluding ${input.exclude.patterns.join(", ")} (${input.exclude.excludedFileCount} file(s))`
      : "";
  // The no-narrowing wording is left EXACTLY as it was. The comment above records that a run with
  // no `--only` must read as the plain file count, and quietly turning that into "40 of 40" for
  // every run would name a narrowing on an axis nothing narrowed.
  const fileScope =
    (input.only !== undefined
      ? `${input.only.patterns.join(", ")} (${notInstrumented.totalFiles - input.only.excludedFileCount - (input.exclude?.excludedFileCount ?? 0)} of ${notInstrumented.totalFiles} .al files)`
      : input.exclude !== undefined
        ? `${notInstrumented.totalFiles - input.exclude.excludedFileCount} of ${notInstrumented.totalFiles} .al file(s)`
        : `${notInstrumented.totalFiles} .al file(s)`) + excludeScope;
  const scopeText =
    (input.operators !== undefined
      ? `${fileScope}, operators ${input.operators.names.join(", ")} only (${input.operators.excludedSiteCount} site(s) from other operators excluded)`
      : fileScope) +
    (input.lines !== undefined
      ? `, ${input.lines.ranges.length} line range(s) only (${input.lines.excludedSiteCount} site(s) on other lines excluded)`
      : "") +
    (input.confirm !== undefined
      ? `, ${input.confirm.selected.length} mutant(s) selected by --confirm-from${input.confirm.noted !== undefined ? ` --confirm-noted ${input.confirm.noted}` : ""} (${input.confirm.excludedSiteCount} site(s) excluded)`
      : "");
  const refusedFilesText =
    refusedRows.length > 0
      ? `; ${refusedRows.length} file(s) refused, ${refusedRows.reduce((n, f) => n + f.sites, 0)} site(s) not mutated`
      : "";
  // R399: said the same way as the refused files, because they narrow the score the same way.
  const sitesOf = (rows: readonly { readonly sites: number }[]) =>
    rows.reduce((n, f) => n + f.sites, 0);
  const leftOutText =
    (undecidedRows.length > 0
      ? `; ${undecidedRows.length} file(s) with undecided #if, ${sitesOf(undecidedRows)} site(s) not mutated`
      : "") +
    (notInstrumentableRows.length > 0
      ? `; ${notInstrumentableRows.length} file(s) not instrumentable, ${sitesOf(notInstrumentableRows)} site(s) not mutated`
      : "") +
    (hangRows.length > 0
      ? `; ${sitesOf(hangRows)} hang-refused site(s) in ${hangRows.length} file(s) not mutated`
      : "");
  const partText =
    (input.hybrid !== undefined ? "; only the mutants BC measured in a hybrid run" : "") +
    (input.changedTests !== undefined
      ? `; only what the tests changed since run ${input.changedTests.planned.olderRun} decide`
      : "") +
    (input.quarantined !== undefined ? "; quarantined before it finished" : "") +
    (stop !== undefined && stop.afterMainPass !== true
      ? `; stopped early${stop.baselineStopped !== undefined ? " inside a baseline" : ""}${stop.stoppedByTierSlowdown !== undefined ? ", with the slowdown window's mutants as errors" : ""}`
      : "") +
    (missingRows > 0
      ? `; ${missingRows} of ${input.plannedMutants} planned mutant(s) are not in this report`
      : "");
  const refusedText =
    testPageRefusedTests.length > 0
      ? ` and ${testPageRefusedTests.length} refused before sending (TestPage), not run`
      : "";
  // R-236c: a resume whose every batch carries runs no baseline, so it is not degraded, yet the
  // scan still refused tests; the sentence says so rather than reading as nothing refused.
  const baselineText = degraded
    ? `, with ${input.unsupportedTests.length} of ${input.baselineTests.length} baseline tests failing${refusedText}`
    : testPageRefusedTests.length > 0
      ? `, with ${testPageRefusedTests.length} test(s) refused before sending (TestPage), not run`
      : "";
  const executionContexts = buildExecutionContexts(
    input.outcomes,
    input.caps,
    input.resumedFrom !== undefined ? { runId: input.resumedFrom.runId } : undefined,
    statics.runnerBuild,
  );

  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    validity: {
      reliability,
      caveats,
      scoreDescribes: `${scored} scored mutant(s) in ${scopeText}${refusedFilesText}${leftOutText}${partText}${baselineText}`,
      baselineTests: { total: input.baselineTests.length, failing: input.unsupportedTests.length },
      scoredMutants: { scored, recorded: input.outcomes.length },
      executionContexts,
    },
    ...(permissionsRefusedTests.length > 0
      ? {
          permissionsRefused: {
            tests: [...permissionsRefusedTests].sort(),
            diagnosis:
              "BC's permission system refused these tests, which is neither flakiness nor an " +
              "unsupported test type: the test codeunit most likely omits " +
              "`TestPermissions = Disabled`, and AL's Restrictive default strips a test body of " +
              "write permission on its own app's tables. Declare `TestPermissions = Disabled;` " +
              "on the test codeunit and re-run. Any mutant covered only by these tests is " +
              "recorded `error` (score-excluded), never a silent `no-coverage`.",
          },
        }
      : {}),
    ...(testPageUnsupportedTests.length > 0
      ? {
          testPageUnsupported: {
            tests: [...testPageUnsupportedTests].sort(),
            // R1135: the diagnosis follows which kinds of test are present.
            diagnosis:
              requestPageCount === 0
                ? TESTPAGE_DIAGNOSIS
                : requestPageCount === testPageUnsupportedTests.length
                  ? REQUEST_PAGE_DIAGNOSIS
                  : `${TESTPAGE_DIAGNOSIS} ${REQUEST_PAGE_ALSO_SENTENCE}`,
          },
        }
      : {}),
    ...(testPageRefusedTests.length > 0
      ? {
          testPageRefused: {
            tests: [...testPageRefusedTests].sort(),
            diagnosis: TESTPAGE_REFUSED_DIAGNOSIS,
          },
        }
      : {}),
    ...(stalePartRefusedTests.length > 0
      ? {
          stalePartRefused: {
            tests: [...stalePartRefusedTests].sort(),
            issue: "#11038" as const,
            diagnosis: STALE_PART_DIAGNOSIS,
          },
        }
      : {}),
    ...(input.baselineStopped !== undefined ? { baselineStopped: input.baselineStopped } : {}),
    ...notRunField,
    // R1461: the fold sets it on al-runner-v3 only.
    ...(input.notRunCauses !== undefined ? { notRunCauses: input.notRunCauses } : {}),
    ...(input.nearestDotnet !== undefined ? { nearestDotnet: input.nearestDotnet } : {}),
    ...(notRun !== undefined ? { survivorsBesideUnrunTests: notRun } : {}),
    ...(unjudgedMismatch.length > 0 ? { unjudgedMismatch } : {}),
    ...(statics.recheckUnfinished !== undefined
      ? { recheckUnfinished: statics.recheckUnfinished }
      : {}),
    ...(platformArtifactKills !== undefined ? { platformArtifactKills } : {}),
    ...(restrictiveDefault !== undefined ? { restrictiveDefault } : {}),
    ...(sessionKind !== undefined && sessionKind.tests.length > 0
      ? { sessionKindSensitiveTests: sessionKind.tests.map((t) => ({ ...t })) }
      : {}),
    ...(likelyEquivalentSurvivors !== undefined ? { likelyEquivalentSurvivors } : {}),
    ...(readerMarkedEquivalent !== undefined ? { readerMarkedEquivalent } : {}),
    ...(assertionScreen !== undefined ? { assertionScreen } : {}),
    ...(runnerDisagreementTests.length > 0
      ? {
          runnerDisagreement: {
            tests: [...runnerDisagreementTests].sort(),
            explanation:
              "These tests pass on the bc-dev-mcp hub and fail, unmutated, on the fenced runner " +
              "that produces every verdict — measured session types, not a guess: hub is " +
              "GuiAllowed=Yes/ClientType=Web, the fence is GuiAllowed=No/ClientType=ODataV4 " +
              "(R57). Every mutant they cover is recorded `error` (score-excluded), never a kill: " +
              "a kill requires the unmutated fenced confirmation to PASS. One confirmation cannot " +
              "tell a deterministic disagreement from an ordinary flaky test — re-run with " +
              'coverageMode "fenced", where one runner produces both the green set and the ' +
              "verdicts, and the question disappears.",
          },
        }
      : {}),
    survivorsByProcedure,
    testFiles,
    ...(input.testMethods !== undefined ? { testMethods: input.testMethods } : {}),
    ...(input.costlyTests !== undefined ? { costlyTests: input.costlyTests } : {}),
    // R586 (C1) and R553: the backend's own declared kind, never derived from `authoritative`.
    // `kind` is required on `BackendCapabilities` (R586), so no inference is needed here.
    backend: input.caps.kind,
    authoritative: input.caps.authoritative,
    coverageMode: input.caps.coverage,
    ...(input.caps.coverageOffFiles !== undefined
      ? { coverageOffFiles: input.caps.coverageOffFiles }
      : {}),
    ...(input.caps.alRunnerMeasure !== undefined
      ? { alRunnerMeasure: input.caps.alRunnerMeasure }
      : {}), // PR-739
    baselineGreen: input.baselineGreen,
    batches: input.batches,
    counts,
    // A `--changed-tests` run holds the mutants a test may have lost, so a share of them is a score of nothing.
    mutationScore:
      denom === 0 || input.changedTests !== undefined
        ? null
        : (counts.killed + counts.timeoutKilled) / denom,
    mutants,
    unsupportedTests: input.unsupportedTests,
    excludedSites: input.excludedSites,
    notInstrumented,
    declarativeSites,
    preprocessorSymbols: statics.preprocessorSymbols ?? [],
    // R381: ALWAYS written, `[]` included (see `SessionReport.buildSymbols`). Not computed again:
    // `runSession` made this value and asserted generation used the same one.
    buildSymbols: [...statics.buildSymbols],
    identityScheme: IDENTITY_SCHEME,
    ...(input.sourceSha256 !== undefined ? { sourceSha256: input.sourceSha256 } : {}),
    ...(input.testSourceSha256 !== undefined ? { testSourceSha256: input.testSourceSha256 } : {}),
    ...(input.otherFiles !== undefined ? { otherFiles: input.otherFiles } : {}), // R1567
    ...(input.lethal !== undefined ? { lethal: input.lethal } : {}), // R1574
    ...(input.dependencyPackages !== undefined
      ? { dependencyPackages: input.dependencyPackages }
      : {}),
    ...(input.baselineCrossChecks !== undefined
      ? { baselineCrossChecks: input.baselineCrossChecks }
      : {}),
    ...(input.bcBuild !== undefined ? { bcBuild: input.bcBuild } : {}), // PR-559
    ...(input.controlVersion !== undefined ? { controlVersion: input.controlVersion } : {}),
    ...(input.testAlSetSha256 !== undefined ? { testAlSetSha256: input.testAlSetSha256 } : {}),
    ...(input.publishedTestAlSetSha256 !== undefined
      ? { publishedTestAlSetSha256: input.publishedTestAlSetSha256 }
      : {}),
    ...(input.v3Settings !== undefined ? { v3Settings: input.v3Settings } : {}),
    ...(input.dependencyReportSources !== undefined
      ? { dependencyReportSources: input.dependencyReportSources }
      : {}),
    ...(input.dependencySourceSha256 !== undefined
      ? { dependencySourceSha256: input.dependencySourceSha256 }
      : {}),
    ...(input.baselineWorkDate !== undefined ? { baselineWorkDate: input.baselineWorkDate } : {}),
    // R443: the recorded numbering facts a mark's proof is made from (`lethal explain`).
    ...(input.numbering !== undefined
      ? {
          numberingDigest: input.numbering.numberingDigest,
          twinSites: [...input.numbering.twinSites],
          carryHidden: {
            tuples: [...input.numbering.carryHidden.tuples],
            files: [...input.numbering.carryHidden.files],
          },
        }
      : {}),
    ...(testBuildSymbols.length > 0 ? { testBuildSymbols: [...testBuildSymbols] } : {}),
    ...(excludedTests.length > 0 ? { excludedTests: [...excludedTests] } : {}),
    ...(input.baselineWarmUps !== undefined && input.baselineWarmUps.length > 0
      ? { baselineWarmUps: [...input.baselineWarmUps] }
      : {}),
    ...(input.resumeBaselineDrift !== undefined
      ? { resumeBaselineDrift: input.resumeBaselineDrift }
      : {}),
    ...(suspendLog !== undefined ? { suspendLog } : {}),
    ...(testSymbolsUnverifiedFiles.length > 0
      ? { testSymbolsUnverifiedFiles: [...testSymbolsUnverifiedFiles] }
      : {}),
    untargetedTriggerCount: input.untargetedTriggerCount,
    groupedCalls: input.groupedCalls,
    artifacts: input.artifacts,
    warmKills: input.warmKills,
    unplaceableCount: input.unplaceableCount,
    unplaceableMutants: input.unplaceableMutants,
    ...(input.only !== undefined ? { only: input.only } : {}),
    ...(input.exclude !== undefined ? { exclude: input.exclude } : {}),
    ...(input.operators !== undefined ? { operators: input.operators } : {}),
    ...(input.lines !== undefined ? { lines: input.lines } : {}),
    ...(input.confirm !== undefined ? { confirm: input.confirm } : {}),
    ...(input.hybrid !== undefined ? { hybrid: input.hybrid } : {}),
    ...(input.changedTests !== undefined ? { changedTests: input.changedTests } : {}),
    ...((s) => (s !== undefined ? { bcReachPrune: s } : {}))(
      bcReachPruneSummaryOf(input.prune, mutants),
    ),
    ...(input.testsOnly !== undefined ? { testsOnly: input.testsOnly } : {}),
    ...(input.staleTestApp !== undefined ? { staleTestApp: input.staleTestApp } : {}),
    ...(input.resumedFrom !== undefined ? { resumedFrom: input.resumedFrom } : {}),
    timings: {
      totalMs: input.timings.totalMs,
      generateMutationSetMs: input.timings.generateMutationSetMs,
      deployMs: input.timings.deployMs,
      baselineMs: input.timings.baselineMs,
      mutantsMs,
      perMutant: {
        count: durations.length,
        meanMs: durations.length === 0 ? 0 : Math.round(mutantsMs / durations.length),
        medianMs: percentile(durations, 0.5),
        p95Ms: percentile(durations, 0.95),
        maxMs: durations.at(-1) ?? 0,
      },
      ...(costByRoleMs !== undefined ? { costByRoleMs } : {}),
    },
    ...(input.quarantined !== undefined ? { quarantined: input.quarantined } : {}),
    ...(input.timeBudget !== undefined ? { timeBudget: input.timeBudget } : {}),
    ...(input.tierSlowdownWouldStop !== undefined
      ? { tierSlowdownWouldStop: input.tierSlowdownWouldStop }
      : {}),
    ...(daemonCloses !== undefined ? { v3DaemonCloses: daemonCloses } : {}),
    ...(input.permissionCanary !== undefined ? { permissionCanary: input.permissionCanary } : {}),
    ...(input.isolation !== undefined ? { isolation: input.isolation } : {}),
    ...(input.shapedRecheck !== undefined ? { shapedRecheck: input.shapedRecheck } : {}),
  };
}

function pad(s: string, n: number): string {
  return s.length >= n ? s : s + " ".repeat(n - s.length);
}

/**
 * Sums `verdictCount` across EVERY `executionContexts` entry sharing `runner`, and composes a
 * basis sentence naming all of them — never just the first.
 *
 * `buildExecutionContexts` legitimately emits more than one entry per runner. The ordinary case
 * needs no client-services involvement at all: a `--resume` run that both carries some prior
 * FENCED verdicts and freshly executes other mutants on that SAME fenced path produces two
 * `runner: "fenced"` entries with DIFFERENT `basis` text — one naming this run's own measurement,
 * one naming the prior run it was carried from. A naive `.find()` reads only the first match and
 * silently drops the other group's count from the printed total; a reader reconciling that number
 * against the mutant table would find it does not add up, which is the exact failure class this
 * project treats as its signature bug — an undercount in a report that exists to say what was
 * measured.
 */
function summarizeRunnerContexts(
  contexts: readonly ExecutionContext[],
  runner: RunnerKind,
  /** R895: only the contexts that ran with (true) or without (false) a client; absent: all. */
  guiAllowed?: boolean,
  /** R907: true keeps only al-runner v3 entries (their client type starts "al-runner v3"), false drops them; absent: all. */
  v3?: boolean,
):
  | { readonly verdictCount: number; readonly clientType: string; readonly basisText: string }
  | undefined {
  const matches = contexts.filter(
    (c) =>
      c.runner === runner &&
      (guiAllowed === undefined || c.guiAllowed === guiAllowed) &&
      (v3 === undefined || c.clientType.startsWith("al-runner v3") === v3),
  );
  if (matches.length === 0) return undefined;
  const [first] = matches;
  if (first === undefined) return undefined; // unreachable: matches.length > 0 just checked
  const verdictCount = matches.reduce((n, c) => n + c.verdictCount, 0);
  // A single contributing group: its own basis stands alone, same wording as before this fix.
  // More than one: name EACH group's count and basis rather than picking one — every group's
  // `basis` already says plainly whether it was measured this run or carried from an earlier one
  // (see `buildExecutionContexts`), so reusing it here needs no extra flag to disambiguate.
  const basisText =
    matches.length === 1
      ? first.basis
      : matches.map((c) => `${c.verdictCount} verdict(s) ${c.basis}`).join("; ");
  return { verdictCount, clientType: first.clientType, basisText };
}

/**
 * R206, R1617: what the `error` rows of the score line are, by cause. `unstable` is always named; every other cause when it
 * has a row, and the rows without a cause last, so the bracket adds up to `counts.errors`.
 */
function errorBreakdown(r: SessionReport): string {
  const byCause = new Map<string, number>([["unstable", 0]]);
  let noCause = 0;
  for (const m of r.mutants) {
    if (m.verdict !== "error") continue;
    if (m.cause === undefined) noCause += 1;
    else byCause.set(m.cause, (byCause.get(m.cause) ?? 0) + 1);
  }
  const [unstable = "", ...rest] = [...byCause].map(([cause, n]) => `${cause} ${n}`);
  return [unstable, ...rest.sort(), ...(noCause > 0 ? [`no cause named ${noCause}`] : [])].join(
    ", ",
  );
}

/**
 * R381: shorten a symbol list for the banner. Every run of three or more consecutive numbered
 * names of one family (`CLEANSCHEMA1`, `CLEANSCHEMA2`, ...) becomes `CLEANSCHEMA1..25`; any run of
 * numbers will do, since al-runner's probe may measure a different count (R392). A bare family
 * name, a gap, and a shorter run stay as they are. The collapsed text sits where the family's
 * first member was. Only CANONICAL digits count as a number: `A01` is not `A1`, so it is never
 * part of a run (reading it as 1 used to key a run on a name not in the list and drop its members).
 */
export function collapseNumberedRuns(symbols: readonly string[]): string[] {
  const numbered = new Map<string, number[]>();
  for (const s of symbols) {
    const m = /^(.*?[^0-9])([0-9]+)$/.exec(s);
    if (m?.[1] === undefined || m[2] === undefined) continue;
    if (m[2] !== String(Number(m[2]))) continue;
    const list = numbered.get(m[1]) ?? [];
    list.push(Number(m[2]));
    numbered.set(m[1], list);
  }
  const collapsed = new Map<string, string>(); // `${family}${n}` of a run's first member -> text
  const dropped = new Set<string>();
  for (const [family, nums] of numbered) {
    const sorted = [...new Set(nums)].sort((a, b) => a - b);
    let i = 0;
    while (i < sorted.length) {
      let j = i;
      while (j + 1 < sorted.length && (sorted[j + 1] ?? 0) === (sorted[j] ?? 0) + 1) j++;
      const lo = sorted[i];
      const hi = sorted[j];
      if (lo !== undefined && hi !== undefined && j - i >= 2) {
        collapsed.set(`${family}${lo}`, `${family}${lo}..${hi}`);
        for (let k = i + 1; k <= j; k++) dropped.add(`${family}${sorted[k]}`);
      }
      i = j + 1;
    }
  }
  return symbols.flatMap((s) => (dropped.has(s) ? [] : [collapsed.get(s) ?? s]));
}

/**
 * R1462: one line for the run when isolation `auto` moved a test codeunit to `method`. It says how many survivors a
 * moved codeunit covers, and what that can mean. No survivor is marked: in two Microsoft apps every survivor was covered
 * by a moved codeunit, so a mark on each would tell the reader nothing. Undefined: nothing moved, or no such survivor.
 * A survivor covered by a moved codeunit and by one still on `test` counts once. A test key is split at its LAST dot, as
 * elsewhere in the codebase, so a codeunit name with a dot is matched whole. "Covered" is only sure for `exact` and
 * `line` coverage (`object`: the test ran something in the object; `all-green`: every green test), so the line says how
 * many of them rest on those two.
 */
export function isolationMethodSurvivorLine(
  r: Pick<SessionReport, "isolation" | "mutants">,
): string | undefined {
  const moved = new Set(
    (r.isolation?.codeunits ?? []).filter((c) => c.chosen === "method").map((c) => c.name),
  );
  if (moved.size === 0) return undefined;
  const survivors = r.mutants.filter((m) => m.verdict === "survived");
  const apart = survivors.filter((m) =>
    m.coveringTests.some((t) => moved.has(t.slice(0, t.lastIndexOf(".")))),
  );
  if (apart.length === 0) return undefined;
  const sure = apart.filter(
    (m) => m.coverageAttribution === "exact" || m.coverageAttribution === "line",
  ).length;
  return `isolation: ${apart.length} of ${survivors.length} survivor(s) are covered by a codeunit that auto moved to method (${sure} of them by exact or line coverage). There each test ran apart from the others, so a mutant that only an earlier test's left-over state would reveal can survive there. LethAL's own BC path also runs each test alone; BC's standard test runner keeps the session across a codeunit's tests (R890), so there such a mutant may be killed. Not measured per survivor (R1462).`;
}

/** R1583: how many survivors per state, and how many tests per survivor, the console names. */
const UNJUDGED_ROWS = 20;
const UNJUDGED_TESTS = 3;

/**
 * R1583: the survivors that a test without a verdict reached, then the ones near such a test, each with the tests' names.
 * The `not-known` ones are only counted, in the line before this list (`notRunLine`). `reportPath`: where the run writes its
 * JSON report, which has every row; `undefined` when it writes none.
 */
export function unjudgedSurvivorLines(
  mutants: readonly MutantOutcome[],
  reportPath: string | undefined,
): string[] {
  const all =
    reportPath !== undefined
      ? `the JSON report ${reportPath} has every row, in the field unjudged`
      : "run with --out <file> for a JSON report with every row, in the field unjudged";
  const listOf = (state: "reached" | "nearby", title: string): string[] => {
    const rows = mutants.flatMap((m) => {
      const u = m.unjudged;
      if (u?.state !== state) return [];
      return `  ${mutantRef(m.batchIndex, m.mutantCode)} ${m.file}:${m.line} ${m.operatorName} ${m.procedureName || m.triggerName || ""}  [${unjudgedWhy(u, UNJUDGED_TESTS)}]`;
    });
    if (rows.length === 0) return [];
    const more = rows.length - UNJUDGED_ROWS;
    return [
      `${title}: ${rows.length}`,
      ...rows.slice(0, UNJUDGED_ROWS),
      ...(more > 0 ? [`  and ${more} more: ${all}`] : []),
    ];
  };
  return [
    ...listOf("reached", "survivors that a test without a verdict reached"),
    ...listOf("nearby", "survivors near a test without a verdict"),
  ];
}

/**
 * R1461: the banner lines for `notRunCauses`. The total is always shown; a group of 2 or more tests gets a line
 * (at most 5, then "and N more"); a test of no recognised cause is always counted, even one, so a reworded refusal
 * is seen. A one-test group stays in the report field only.
 */
export function notRunCausesLines(r: Pick<SessionReport, "notRunCauses">): string[] {
  const c = r.notRunCauses;
  if (c === undefined) return [];
  const dotnet = c.dotnet ?? [];
  const total =
    [...c.groups, ...dotnet].reduce((n, g) => n + g.tests.length, 0) + c.notRecognised.length;
  const lines = [`${total} test(s) were not run at baseline (notRunCauses, R1461)`];
  const big = c.groups.filter((g) => g.tests.length >= 2);
  for (const g of big.slice(0, 5)) {
    lines.push(
      `${g.tests.length} tests of codeunit ${g.codeunit} were not run: an earlier test, ${g.earlierTest}, changed ${g.changed} '${g.name}' (R1461)`,
    );
  }
  if (big.length > 5) lines.push(`and ${big.length - 5} more group(s) of 2 or more tests`);
  for (const g of dotnet)
    lines.push(`${g.tests.length} test(s) call .NET: ${dotnetCauseText(g)} (R1585)`);
  if (c.notRecognised.length > 0) {
    lines.push(`${c.notRecognised.length} not-run test(s): cause not recognised`);
  }
  return lines;
}

/** R1587: the first line of a report whose rechecks have not ended. */
function recheckUnfinishedLine(u: RecheckUnfinished, r: SessionReport): string {
  // A resume finds a run by a row it can carry, and it carries no `error` row and no `known-survivor`.
  const goOn =
    r.changedTests !== undefined
      ? RUN_AGAIN
      : r.mutants.some((m) => m.verdict !== "error" && m.verdict !== "known-survivor")
        ? "Run again with --resume to repeat them."
        : "Run it again from the start: it has no row that --resume can carry over.";
  const open = `${u.withheld} withheld kill(s) still read as error and ${u.shaped} survivor(s) wait for a recheck`;
  if (u.stoppedBy === undefined)
    return `NOT FINAL: this report was saved before the rechecks; ${open}. The final report replaces it. If the run is no longer going: ${goOn} (R1587)`;
  // A resume meets the same limit again, so say what moves it.
  const help = u.stoppedBy.startsWith("the memory guard")
    ? " It can stop at the same place again: use fewer lanes (--workers) or give it more memory."
    : "";
  return `NOT FINAL: the rechecks were ended by ${u.stoppedBy}; ${open}. ${goOn}${help} (R1587)`;
}

/** `reportPath`: the file `--out` names, for a list that is cut short. */
export function renderConsole(r: SessionReport, reportPath?: string): string {
  const lines: string[] = [];
  if (r.recheckUnfinished !== undefined) lines.push(recheckUnfinishedLine(r.recheckUnfinished, r));
  if (!r.authoritative) {
    lines.push(`[backend: ${r.backend} — mock runtime, indicative]`);
  }
  if (r.alRunnerMeasure !== undefined) {
    lines.push(
      `[MEASURE MODE (--al-runner-measure ${r.alRunnerMeasure}): a measurement of this al-runner build, not a gated run; compare only with the same value (PR-739)]`,
    );
  }
  if (r.validity.executionContexts.some((c) => c.isolateTests === true)) {
    lines.push("[--isolate-tests: every test ran alone; not comparable with a default run]");
  }
  lines.push(
    `${pad("mutant", 8)} ${pad("file:line", 34)} ${pad("operator", 28)} ${pad("verdict", 16)} killing test`,
  );
  // R231: codes restart per batch, so once any row is outside batch 0 the table names each row
  // `<batchIndex>/<mutantCode>`, the id `lethal verify --survivors` takes. One batch stays bare.
  const multiBatch = r.mutants.some((m) => m.batchIndex !== 0);
  for (const m of r.mutants) {
    const id = multiBatch ? mutantRef(m.batchIndex, m.mutantCode) : m.mutantCode;
    lines.push(
      `${pad(id, 8)} ${pad(`${m.file}:${m.line}`, 34)} ${pad(m.operatorName, 28)} ${pad(m.verdict, 16)} ${m.killingTest ?? ""}`,
    );
    // A short indented line beneath the row rather than a suffix on it: the
    // note (a bisected culprit's identity, a deadline/unstable diagnostic, or
    // a raw backend error) is often much longer than the fixed-width columns
    // above and would blow out the table's alignment if appended inline.
    if (m.verdict === "error" && m.failureNote !== undefined) {
      lines.push(`         ${m.failureNote}`);
    }
    // R86: a kill says WHY it died, in the target's own words. Without this the console states
    // "killed" and nothing else, so a kill BC produced by rejecting the mutated data reads exactly
    // like a kill an assertion earned — and that error flatters the suite.
    //
    // FIRST LINE only, and truncated: `failureTextOf` (run-mutant-transport.ts) builds the message
    // plus a `;`-separated AL callstack, and the message is the discriminating part. The whole text
    // is in `MutantOutcome.killingTestFailure` for anyone who needs the frames.
    const killText = m.killingTestFailure;
    if (killText !== undefined) {
      const firstLine = killText.split("\n")[0] ?? "";
      lines.push(`         ${firstLine.length > 110 ? `${firstLine.slice(0, 110)}…` : firstLine}`);
    }
  }
  const scoreText = r.mutationScore === null ? "n/a" : `${(r.mutationScore * 100).toFixed(1)}%`;
  lines.push(
    `score: ${scoreText}  ` +
      `(killed ${r.counts.killed}, survived ${r.counts.survived}, no-coverage ${r.counts.noCoverage}, ` +
      `timeout-killed ${r.counts.timeoutKilled}, known-survivor ${r.counts.knownSurvivors}, ` +
      `error ${r.counts.errors} [${errorBreakdown(r)}])`,
  );
  const ranNothing = r.mutants.filter((m) => m.ranNothing === true).length;
  if (ranNothing > 0)
    lines.push(`${ranNothing} of the ${r.counts.survived} survivors: ${RAN_NOTHING_TEXT} (R1520)`);
  // PR-381 (R1197): beside the score, so a survivor count is never read without it. The same text
  // follows the range and the withheld line below, which also speak of the score.
  const notRunText = notRunLine(r);
  if (notRunText !== undefined) {
    lines.push(
      r.survivorsBesideUnrunTests !== undefined
        ? `${notRunText} (validity.caveats "survivors-beside-unrun-tests", R1197)`
        : notRunText,
    );
  }
  if (r.unjudgedMismatch !== undefined)
    lines.push(
      `LethAL has a bug in what it says about survivors in doubt: ${unjudgedMismatchText(r.unjudgedMismatch)}. The survivors there read "not known"; no verdict changes (validity.caveats "unjudged-mismatch", R1583)`,
    );
  lines.push(...refusedMarkLines(r), ...unjudgedSurvivorLines(r.mutants, reportPath));
  const notRunNoCoverage = notRunNoCoverageLine(r);
  if (notRunNoCoverage !== undefined) lines.push(notRunNoCoverage);
  lines.push(...notRunCausesLines(r));
  if (r.nearestDotnet !== undefined && r.nearestDotnet.flaggedTests?.length !== 0)
    lines.push(
      `${nearestDotnetReach(r.nearestDotnet)}; ${nearestDotnetText(r.nearestDotnet)} (validity.caveats "nearest-dotnet-version", R1590)`,
    );
  else if (r.nearestDotnet !== undefined)
    lines.push(
      `al-runner runs .NET calls with the closest known .NET version in this run (.NET ${r.nearestDotnet.dotnet}, from BC ${r.nearestDotnet.usedBuild}). No test is flagged; .NET calls from setup code are not counted (R1590).`,
    );
  for (const c of r.baselineCrossChecks ?? [])
    lines.push(
      `Baseline cross-check: ${c.compiledTwice.join(", ") || "no codeunit"} compared with a second compile of the app, ${c.secondRunOnly.length} other(s) with a second run only (LETHAL_V3_FRESH_SERVE_SAMPLES).${c.dropped === true ? " The daemon's baseline was then thrown away before any of it was used: each test codeunit runs in a process of its own, and each planned sample compiles the app for itself." : c.secondRunOnly.length > 0 ? ` Those ${c.secondRunOnly.length} ran both times in al-runner's serve mode. If a test of theirs answers otherwise in its one-shot mode, this check did not see it, and a mutant that only such a test kills can read survived (R1606).` : ""}`,
    );
  // A reused baseline had its check in the run that made it, and that run had the switch too.
  if (r.v3Settings?.v3FreshServeSamples === true && (r.baselineCrossChecks ?? []).length === 0)
    lines.push(
      "Baseline cross-check: LETHAL_V3_FRESH_SERVE_SAMPLES was on, and this run has no check of whole test codeunits to list. If it reused the baseline of an older run, that baseline can have had the shorter check (R1606).",
    );
  // R844: the `error` rows are outside the score; say how far it could move had they run.
  // N is `counts.errors`, which already holds the deadline-exceeded and unstable rows, exactly the
  // rows `mutationScore` leaves out. With nothing scored (denominator 0) the range is 0% to 100%.
  if (r.validity.caveats.includes("some-errors")) {
    const kills = r.counts.killed + r.counts.timeoutKilled;
    const denom = kills + r.counts.survived;
    const n = r.counts.errors;
    const pct = (x: number) => `${(x * 100).toFixed(1)}%`;
    const inside =
      r.counts.deadlineExceeded > 0 || r.counts.unstable > 0
        ? ` (${r.counts.deadlineExceeded} deadline-exceeded and ${r.counts.unstable} unstable are among them)`
        : "";
    lines.push(
      `${n} mutant(s) errored${inside} and are not in the score; had they run, it would read ${pct(kills / (denom + n))} to ${pct((kills + n) / (denom + n))}.${notRunText !== undefined ? ` Its survivors: ${notRunText}.` : ""}`,
    );
  }
  // R1108: error rows whose covering test failed, but v3 withheld the failure. A lower bound.
  const withheld = r.mutants.filter((m) => m.withheldKill !== undefined).length;
  if (withheld > 0) {
    const remedy =
      r.isolation === undefined
        ? ' Isolation "auto" scores most of them (R1102).'
        : ' They are in codeunits isolation "auto" kept on "test"; "method" runs them one test per session (R1102, #8218).';
    const unchecked = r.mutants.filter((m) => m.failureNote?.includes(RECHECK_NOT_RUN_NOTE)).length;
    const notRechecked =
      unchecked > 0
        ? ` The recheck did not run for ${unchecked} of them; each one's failureNote says why.`
        : "";
    lines.push(
      `at least ${withheld} of the ${r.counts.errors} error mutant(s) are withheld kills: a covering test failed under the mutant, but al-runner v3 did not trust the failure after an earlier test of its codeunit was refused, failed or ran out of time. The score leaves them out (validity.caveats "withheld-kills").${notRechecked}${remedy}${notRunText !== undefined ? ` The score's survivors: ${notRunText}.` : ""}`,
    );
  }
  // R1131: rows not scored because the start WorkDate moved from the batch's baseline (ruling A).
  const dateMoved = r.mutants.filter((m) => m.cause === "workdate-changed").length;
  if (dateMoved > 0) {
    lines.push(
      `${dateMoved} mutant(s) were not scored: their start WorkDate moved from the batch's baseline${r.baselineWorkDate !== undefined ? ` (${r.baselineWorkDate})` : ""}, and so did the rest of that batch. They are outside the score. Re-run (validity.caveats "workdate-changed", R1131).`,
    );
  }
  // R206: warm kills are a fact about HOW the kills were measured, stated beside the score.
  if ((r.warmKills ?? 0) > 0) {
    lines.push(
      `warm kills: ${r.warmKills} of ${r.counts.killed + r.counts.timeoutKilled} were measured at group position > 1 (a session earlier tests had run in) and confirmed by replaying that prefix unmutated — see validity.caveats "session-warm"`,
    );
  }
  // PR-671 §9: how many survivors stand on a pruned walk, and what audited them.
  const p = r.bcReachPrune;
  if (p !== undefined) {
    const unattested = Object.values(p.e0UnattestedByBatch).reduce((s, n) => s + n, 0);
    lines.push(
      `bc reach prune (on): ${p.counts.stopped} walk(s) stopped early (E0 ${p.counts.e0}, SUFFIX-C ${p.counts.suffixC} decided)${p.counts.rewalked > 0 ? `, ${p.counts.rewalked} more stopped but were re-walked in full (R1174)` : ""}, ${(p.prunedMs / 1000).toFixed(1)} s of baseline test time not run; audits ${p.audits.match} match, ${p.audits.mismatch} mismatch (${p.audits.unconfirmedMismatch} unconfirmed), ${p.audits.inconclusive} inconclusive${unattested > 0 ? `; ${unattested} E0 walk(s) ran unpruned for lack of attestation` : ""}${p.pruneUncheckedByFile !== undefined ? `; prune-unchecked rows in ${Object.keys(p.pruneUncheckedByFile).length} file(s): re-run them` : ""} (bcReachPrune; validity.caveats "bc-reach-prune-sampled")`,
    );
  }
  // R5: the score above is computed ONLY over instrumented sites — say so explicitly, right next
  // to it, whenever any file was dropped. A page-heavy project could otherwise read a confident
  // "100%" as full coverage when most of its code was never instrumented at all.
  if (r.notInstrumented.fileCount > 0) {
    const pct =
      r.notInstrumented.totalFiles > 0
        ? `${((r.notInstrumented.fileCount / r.notInstrumented.totalFiles) * 100).toFixed(1)}%`
        : "?";
    lines.push(
      `NOT INSTRUMENTED: ${r.notInstrumented.fileCount}/${r.notInstrumented.totalFiles} .al file(s) (${pct}), ${r.notInstrumented.siteCount} mutation site(s) never measured — the score above excludes them entirely, it is not a full-project score. Only ${CARRIER_KINDS.map((k) => k.replace(/_declaration$/, "")).join(", ")} objects can carry the injected selector var; objects of any other kind (query, for example) are published unchanged.`,
    );
    for (const f of r.notInstrumented.files) {
      lines.push(`  ${f.file} (${f.kinds}, ${f.sites} site(s))`);
    }
  }
  // R144: the sibling of NOT INSTRUMENTED above, and printed next to it for that reason — one says
  // a FILE could not carry the mechanism, this one says a SITE cannot. R135 ruled these out
  // permanently; a ruling the report never states is a decision the product never communicates.
  if (r.declarativeSites.siteCount > 0) {
    lines.push(
      `DECLARATIVE SITES REFUSED: ${r.declarativeSites.siteCount} matched site(s) in ${r.declarativeSites.fileCount} file(s) are AL page/report PROPERTIES, not statements — LethAL does not mutate declarative surfaces (R135, measured) and never made a mutant of them. They are absent from every count above, survivors and no-coverage alike.`,
    );
    for (const f of r.declarativeSites.files) {
      lines.push(`  ${f.file} (${f.kinds}, ${f.sites} site(s))`);
    }
  }
  const byReason = (reason: string) =>
    (r.excludedSites?.files ?? []).filter((f) => f.reason === reason);
  const compiledOut = byReason("compiled-out");
  if (compiledOut.length > 0) {
    lines.push(
      `COMPILED OUT: ${compiledOut.reduce((n, f) => n + f.sites, 0)} site(s) in ${compiledOut.length} file(s) sit in #if arms this build does not compile (${compiledOut[0]?.detail ?? ""}). No mutant was made there; they are not untested code (R214).`,
    );
  }
  const undecided = byReason("preproc-undecided");
  if (undecided.length > 0) {
    lines.push(
      `PREPROCESSOR DIRECTIVES REFUSED: ${undecided.length} file(s) hold a directive LethAL cannot evaluate exactly as alc does, so none of their ${undecided.reduce((n, f) => n + f.sites, 0)} site(s) was mutated (R214):`,
    );
    for (const f of undecided) lines.push(`  ${f.file} (${f.detail})`);
  }
  const hangRefused = byReason("hang-refused").filter((f) => f.sites > 0);
  if (hangRefused.length > 0) {
    lines.push(
      `HANG-REFUSED SITES: ${hangRefused.reduce((n, f) => n + f.sites, 0)} site(s) in ${hangRefused.length} file(s) could hang the run if mutated: each writes a variable an enclosing loop's condition reads (R196), is a call that loop's progress may rest on (R830), or is code of an unbounded report data item or a bounded item's only bound (R487/R501). No mutant was made there. They are absent from every count above.`,
    );
  }
  // R565: every dependency report (or package) the hang refusal could not read in full.
  const depUnread = (r.dependencyReportSources ?? []).filter((d) => d.outcome !== "ok");
  if (depUnread.length > 0) {
    lines.push(
      `DEPENDENCY REPORT SOURCE UNAVAILABLE: ${depUnread.length} lookup(s) in the dependency packages did not read in full, so a call to such a report is checked against what was read (R565):`,
    );
    for (const d of depUnread)
      lines.push(`  ${d.kind} ${d.report ?? d.package ?? ""}: ${d.outcome}`);
  }
  // R381: the build's symbols beyond the config's (app.json's, on al-runner its predefined ones).
  // The report cannot tell those two sources apart, so none is named. Not printed where they agree.
  const beyondConfig = (r.buildSymbols ?? []).filter((s) => !r.preprocessorSymbols.includes(s));
  if (beyondConfig.length > 0) {
    lines.push(`build symbols beyond config: [${collapseNumberedRuns(beyondConfig).join(", ")}]`);
  }
  const warmUps = r.baselineWarmUps ?? [];
  if (warmUps.length > 0) {
    const notPass = warmUps.filter((w) => w.outcome !== "pass").length;
    lines.push(
      `baseline warm-up: ${warmUps.length} throwaway run(s) of ${[...new Set(warmUps.map((w) => w.test))].join(", ")} before the baseline (not counted; ${notPass} did not pass; longest ${(Math.max(...warmUps.map((w) => w.durationMs)) / 1000).toFixed(1)} s). See baselineWarmUps.`,
    );
  }
  const drift = r.resumeBaselineDrift;
  if (drift !== undefined) {
    const parts: string[] = [];
    if (drift.tests.length > 0)
      parts.push(
        `${new Set(drift.tests.map((t) => t.test)).size} test(s) graded differently from an earlier carried run (${drift.mutants.length} mutant(s) depend on a test that turned red${drift.coverageUnknown.length > 0 ? `; ${drift.coverageUnknown.length} red test(s) with no stored green coverage, their mutants not listed` : ""})`,
      );
    if (drift.unknownRuns.length > 0)
      parts.push(
        `run(s) ${drift.unknownRuns.join(", ")} stored no baseline to compare (unknown, not unchanged)`,
      );
    if (drift.chainCut)
      parts.push("the resume chain reaches a run stored before PR-595 (earlier runs not compared)");
    lines.push(`resume baseline drift: ${parts.join("; ")}. See resumeBaselineDrift (R1298).`);
  }
  const testsLeftOut = (r.excludedTests ?? []).filter((t) => t.reason === "exclude-test");
  if (testsLeftOut.length > 0) {
    lines.push(
      `TESTS EXCLUDED: ${testsLeftOut.length} test(s) left out by --exclude-test and never run: ${testsLeftOut.map((t) => t.test).join(", ")}. A mutant only they kill reads survived or no-coverage. See excludedTests.`,
    );
  }
  const companyLeftOut = (r.excludedTests ?? []).filter((t) => t.reason === "company-write");
  if (companyLeftOut.length > 0) {
    lines.push(
      `COMPANY-WRITING TESTS LEFT OUT: ${companyLeftOut.length} test(s) write the Company table and were not run (BC default, R1113; --keep-company-tests runs them): ${companyLeftOut.map((t) => t.test).join(", ")}. A mutant only they cover reads error / left-out-test-reach (not measured), never survived. See excludedTests.`,
    );
  }
  const testsCompiledOut = (r.excludedTests ?? []).filter((t) => t.reason === "compiled-out");
  if (testsCompiledOut.length > 0) {
    lines.push(
      `TESTS COMPILED OUT: ${testsCompiledOut.length} test(s) sit in #if arms the test app's DERIVED build symbols [${(r.testBuildSymbols ?? []).join(", ")}] do not compile, so they were not run (R403). See excludedTests.`,
    );
  }
  if ((r.testSymbolsUnverifiedFiles ?? []).length > 0) {
    lines.push(
      `TEST SYMBOLS UNVERIFIED: no compiled test package could be read, so every test was kept in ${(r.testSymbolsUnverifiedFiles ?? []).length} file(s) with a #if around a [Test] (R403):`,
    );
    for (const f of r.testSymbolsUnverifiedFiles ?? []) lines.push(`  ${f}`);
  }
  if (r.staleTestApp !== undefined) {
    const n = r.staleTestApp.missingTests.length;
    lines.push(
      `STALE TEST APP: the server returned no result for ${n} test(s) this project's source declares, so the PUBLISHED test app is older than the source being measured. Republish it before trusting this run — a missing test cannot kill anything, so its mutants land as no-coverage or survived.`,
    );
    for (const t of r.staleTestApp.missingTests.slice(0, 10)) lines.push(`  ${t}`);
    if (n > 10) lines.push(`  ... ${n - 10} more`);
  }
  // R35: printed at the SAME prominence as a stale test app, because it is the same class of
  // problem — a one-line fix in the user's own source that otherwise reads as a scoring puzzle.
  // Without this the reader sees only "N of M baseline tests failing" and goes to debug the tests.
  if (r.permissionsRefused !== undefined) {
    const n = r.permissionsRefused.tests.length;
    // The hedge is deliberate and matches the detector's own ("most likely"): this is a diagnosis
    // read off BC's English refusal text, and the console is the surface readers act on. Stating
    // it flatly here would be the one place the qualification got dropped.
    lines.push(
      `PERMISSIONS REFUSED: ${n} baseline test(s) carry BC's permission-refusal message. ${r.permissionsRefused.diagnosis}`,
    );
    for (const t of r.permissionsRefused.tests.slice(0, 10)) lines.push(`  ${t}`);
    if (n > 10) lines.push(`  ... ${n - 10} more`);
  }
  // R69: same prominence, opposite instruction. Without this the reader sees only "N of M baseline
  // tests failing" for tests that are correct and will never pass here, and goes looking for a bug
  // in them. The line says what LethAL knows: it is the path, and there is nothing to fix in the
  // test. Deliberately NOT folded into the permissions block above — see `testPageUnsupported`.
  if (r.testPageUnsupported !== undefined) {
    const n = r.testPageUnsupported.tests.length;
    // R1135: the diagnosis text says which kinds are present (it is chosen from the same data).
    const d = r.testPageUnsupported.diagnosis;
    const opened =
      d === REQUEST_PAGE_DIAGNOSIS
        ? "a report request page"
        : d.endsWith(REQUEST_PAGE_ALSO_SENTENCE)
          ? "a TestPage or a report request page"
          : "a TestPage";
    lines.push(
      `TESTPAGE UNSUPPORTED ON THIS PATH: ${n} baseline test(s) were refused for opening ${opened}. ${d}`,
    );
    for (const t of r.testPageUnsupported.tests.slice(0, 10)) lines.push(`  ${t}`);
    if (n > 10) lines.push(`  ... ${n - 10} more`);
  }
  // R-236c: a test LethAL never sent, distinct from R69's BC-side refusal above.
  if (r.testPageRefused !== undefined) {
    const n = r.testPageRefused.tests.length;
    lines.push(
      `TESTPAGE REFUSED, NOT RUN: ${n} test(s) were not sent. ${r.testPageRefused.diagnosis}`,
    );
    for (const t of r.testPageRefused.tests.slice(0, 10)) lines.push(`  ${t}`);
    if (n > 10) lines.push(`  ... ${n - 10} more`);
  }
  // R1486: ONE line; the tests are in `stalePartRefused`.
  if (r.stalePartRefused !== undefined) {
    lines.push(
      `STALE PART REFUSED, NOT SCORED: ${r.stalePartRefused.tests.length} test(s) were not scored on al-runner (they read a page part after a host field edit, ${r.stalePartRefused.issue}).`,
    );
  }
  // PR-36 (R1048): ONE line, by design. The tests and the labelled mutants are in `restrictiveDefault`.
  if (r.restrictiveDefault !== undefined) {
    const rd = r.restrictiveDefault;
    const firm = rd.tests.filter((t) => t.tier === "firm").length;
    lines.push(
      `RESTRICTIVE DEFAULT (${rd.issue}): ${rd.tests.length} test(s) pass here that BC would refuse (${firm} firm), and ${rd.kills.length} kill(s) and ${rd.survivors.length} survivor(s) rest on them; labelled, not changed (restrictiveDefault in the JSON report; fix: TestPermissions = Disabled, or lower permissions first).`,
    );
  }
  // PR-307 (R1168): ONE line, only when the backend's session kind differs from the CI's.
  if (
    r.sessionKindSensitiveTests !== undefined &&
    r.validity.caveats.includes("session-kind-mismatch")
  ) {
    lines.push(
      `SESSION KIND: ${r.sessionKindSensitiveTests.length} test(s) can differ between a client and a headless session, and this run's backend is not your CI's kind (ciSessionKind); labelled, not changed (sessionKindSensitiveTests in the JSON report).`,
    );
  }
  // R658: a stopped baseline test reads as one more failing test otherwise.
  if (r.baselineStopped !== undefined) {
    const n = r.baselineStopped.tests.length;
    lines.push(
      `BASELINE TEST STOPPED: ${n} baseline test(s) ran past --baseline-timeout-ms (${r.baselineStopped.budgetMs} ms) and LethAL stopped them on the server (BC answered the held request with its 408, or on BC 29 with the exact 400 after our confirmed stop, or the op was already tombstoned by that stop). They are not green and cover no mutant; the server was left clean. Raise --baseline-timeout-ms if a test is slow rather than hung.`,
    );
    for (const t of r.baselineStopped.tests.slice(0, 10)) lines.push(`  ${t}`);
    if (n > 10) lines.push(`  ... ${n - 10} more`);
  }
  // R72: same prominence, and the reader's default reading is the one to interrupt — a kill counts
  // as evidence the suite works. This says which kills cannot carry that weight, and says it
  // without moving a single verdict.
  if (r.likelyEquivalentSurvivors !== undefined) {
    const e = r.likelyEquivalentSurvivors;
    lines.push(
      `LIKELY-EQUIVALENT SURVIVORS: ${e.count} survivor(s) come from sites whose survivors are ` +
        "likelier than average to be harmless, and some are EQUIVALENT (the mutated program behaves " +
        "identically). Nothing here is subtracted from the score and no " +
        "verdict moved; this only says which survivors to read with that possibility in mind, so a " +
        "reader does not spend the time on them that this tool exists to save (R172).",
    );
    for (const g of e.byRisk) {
      lines.push(`  ${g.risk} (${g.mutants.length}): ${g.meaning}`);
      lines.push(`    ${g.mutants.join(", ")}`);
    }
  }
  if (r.readerMarkedEquivalent !== undefined) {
    const e = r.readerMarkedEquivalent;
    // Contradictions FIRST and unconditionally: a refuted mark is the only thing here that is a
    // finding rather than an annotation, and burying it under a list of accepted marks would put
    // the one provable statement last.
    if (e.contradicted.length > 0) {
      lines.push(
        `EQUIVALENCE MARK CONTRADICTED: ${e.contradicted.length} mutant(s) marked as equivalent did NOT survive this run. Someone recorded that no test could distinguish them and this run says otherwise: the VERDICT stands and the mark is wrong. Revise or remove each (R172):`,
      );
      for (const c of e.contradicted) {
        lines.push(
          `  ${mutantRef(c.batchIndex, c.mutantCode)} is ${c.verdict} — marked "${c.reason}"`,
        );
      }
    }
    const notJudged = e.notJudged ?? [];
    if (notJudged.length > 0) {
      lines.push(
        `EQUIVALENCE MARKS NOT JUDGED IN THIS RUN: ${notJudged.length} marked mutant(s) ended as an error, so nothing was measured that speaks for or against the mark. Keep each mark (R1617):`,
      );
      for (const m of notJudged) {
        lines.push(
          `  ${mutantRef(m.batchIndex, m.mutantCode)}: ${m.why.split("\n")[0]?.slice(0, 200)} — marked "${m.reason}"`,
        );
      }
    }
    const refused = e.refused ?? [];
    if (refused.length > 0) {
      lines.push(
        `EQUIVALENCE MARKS REFUSED: ${refused.length} mark(s) cannot show that their key still names the mutant they were written for, so each mutant stays a plain survivor (R443). A key holds no file, and an edit, --only, --lines or a repaired header can hand it to another twin. Re-mark each: \`lethal explain <this report>\` prints the mark of each survivor that can have one, with its proof fields, ready to replace the old one in ${EQUIVALENCE_MARKS_FILENAME}:`,
      );
      for (const x of refused) lines.push(`  ${refusedMarkLine(x)}`);
    }
    if (e.stale.length > 0) {
      lines.push(
        `EQUIVALENCE MARKS STALE: ${e.stale.length} mark(s) matched no mutant here. Editing the marked code changes its identity, so its mark names nothing any more. Safe, but the ruling is gone unless someone makes it again (R172):`,
      );
      for (const k of e.stale) lines.push(`  ${k}`);
    }
    if (e.matched.length > 0) {
      lines.push(
        `EQUIVALENCE MARKS: ${e.matched.length} survivor(s) carry a reader's recorded ruling that they cannot be killed. They are STILL survivors and STILL in the mutation score: a mark records a human's reasoning, it does not change a measurement (R172).`,
      );
      for (const m of e.matched)
        lines.push(`  ${mutantRef(m.batchIndex, m.mutantCode)}: ${m.reason}`);
    }
    const judged =
      e.judgedOn !== undefined
        ? judgedOnLine(EQUIVALENCE_MARKS_FILENAME, e.judgedOn, r.sourceSha256)
        : undefined;
    if (judged !== undefined) lines.push(judged);
  }
  if (r.platformArtifactKills !== undefined) {
    lines.push(
      `PLATFORM-ARTIFACT KILL SCREEN: ${r.platformArtifactKills.killedCount} killed mutant(s) may be the platform rather than the suite; read them. ${r.platformArtifactKills.diagnosis}`,
    );
    for (const g of r.platformArtifactKills.byMechanism) {
      lines.push(`  ${g.mechanism} (${g.mutants.length}): ${g.explanation}`);
      lines.push(`    ${g.mutants.slice(0, 10).join(", ")}`);
      if (g.mutants.length > 10) lines.push(`    ... ${g.mutants.length - 10} more`);
    }
  }
  // R121: printed whenever there were kills at all, including when NOTHING was flagged — "checked,
  // and every kill came from an assertion" is worth as much to a reader as a count, and silence
  // would make it indistinguishable from "not checked". The discrimination line comes FIRST because
  // the count reads as a finding on one suite and as noise on another, and only that line separates
  // them.
  const screen = r.assertionScreen;
  if (screen !== undefined) {
    lines.push(
      `ASSERTION SCREEN: ${screen.flagged} of ${screen.killsWithText} kill(s) with failure text were not produced by a test assertion [${screen.discrimination}]. ${screen.discriminationNote}`,
    );
    if (screen.flagged > 0) lines.push(`  ${screen.diagnosis}`);
    if (screen.killsWithoutText > 0) {
      lines.push(
        `  ${screen.killsWithoutText} further kill(s) recorded no failure text at all, so this screen says nothing about them.`,
      );
    }
    if (screen.runnerRefusals > 0) {
      lines.push(
        `  ${screen.runnerRefusals} of the flagged carry al-runner's own \`out-of-scope: \` marker — the runner refusing an API, not a test noticing anything. That marker is emitted by the runner in a fixed form rather than from BC's localised message table, so unlike the rest of this screen it does not depend on the message language (R101/R66): ${screen.runnerRefusalMutants.slice(0, 10).join(", ")}`,
      );
    }
    if (screen.discrimination === "partial") {
      lines.push(`  ${screen.flaggedMutants.slice(0, 10).join(", ")}`);
      if (screen.flaggedMutants.length > 10) {
        lines.push(`  ... ${screen.flaggedMutants.length - 10} more`);
      }
    }
  }
  // R59: same prominence again, and for the same reason — the reader's default reading of
  // "unstable" is "my tests are flaky", and here the fix is a config key, not a test.
  if (r.runnerDisagreement !== undefined) {
    const n = r.runnerDisagreement.tests.length;
    lines.push(
      `RUNNER DISAGREEMENT: ${n} test(s) pass on the coverage hub and fail on the fenced runner. ${r.runnerDisagreement.explanation}`,
    );
    for (const t of r.runnerDisagreement.tests.slice(0, 10)) lines.push(`  ${t}`);
    if (n > 10) lines.push(`  ... ${n - 10} more`);
  }
  // R47: its own line rather than relying on the SCOPE line below, which only prints when
  // `reliability` is not "full" — and a resume does not degrade reliability (see the caveat's
  // rationale in `buildReport`). Without this a resumed run would look identical to a fresh one.
  if (r.resumedFrom !== undefined) {
    lines.push(
      `RESUMED: ${r.resumedFrom.carriedMutants} verdict(s) carried from run ${r.resumedFrom.runId} without re-executing. They were measured over the same source (identity-matched) and the same scope, but by a different published artifact in an earlier session.${
        // R1505: with a shaped kill the count can be 0 although verdicts were carried and then replaced.
        (r.shapedRecheck?.killed ?? 0) > 0
          ? " A carried survivor that the shaped-survivor recheck killed is not in this number: that kill is this run's own."
          : r.resumedFrom.carriedMutants === 0 && r.resumedFrom.carriedThenLost === undefined
            ? " Nothing was actually carried — the prior run had no reusable verdict, so this run measured everything itself."
            : ""
      }${
        r.resumedFrom.carriedThenLost !== undefined
          ? ` ${r.resumedFrom.carriedThenLost} more verdict(s) were carried and then lost with their batch: those mutants are errors in this report (R1617).`
          : ""
      }${
        // R53: stated separately from the carried count, because it is the opposite kind of fact —
        // these mutants have NO verdict from either run and must not be read as covered.
        r.resumedFrom.skippedStranded > 0
          ? ` ${r.resumedFrom.skippedStranded} mutant(s) were NOT re-run: a prior run's execution of them could not be confirmed complete and stranded the tier, which is what a mutant that never terminates does every time — and it would block every mutant behind it. They are recorded as errors and excluded from the score, NOT scored as survived. Pass --retry-stranded to attempt them.`
          : ""
      }`,
    );
  }
  // PR-456: survivors carried across a restart that lost the database were measured on the EARLIER database.
  if (r.validity.caveats.includes("resumed-across-restart")) {
    lines.push(
      `RESUMED ACROSS A RESTART: at least one survivor was measured on the database the server has since lost; its batch's baseline equalled the earlier run's, which was checked on the unmutated baseline only. Kills were re-run (validity.caveats "resumed-across-restart", R1229).`,
    );
  }
  // PR-247: one line. It never says "remove": a rarely-killing test can be a mutant's only killer.
  if (r.costlyTests !== undefined) {
    const c = r.costlyTests;
    const pct = (x: number) => Math.round(x * 100);
    const top10 = c.top.slice(0, 10).reduce((s, t) => s + t.share, 0);
    const [first] = c.top;
    if (first !== undefined) {
      lines.push(
        `costly tests: the top ${Math.min(10, c.top.length)} take ${pct(top10)}% of the mutation test time; the top one, ${first.test}, ${pct(first.share)}%, killed ${pct(first.killRate)}% of the ${first.coveredMutants} mutants it covers${
          c.scope === "this-session"
            ? ` (this session only: ${c.carriedMutants} carried mutants' tests not counted)`
            : ""
        }${c.ambiguousKills > 0 ? ` (${c.ambiguousKills} kills could not be credited to one test)` : ""}`,
      );
    }
  }
  // R60, scoped by R69 Phase 2 Task 5 to FENCED verdicts only — printed on EVERY run that measured
  // or carried at least one, including a `full` one, because this limit does not depend on scope,
  // baseline health, or anything else the SCOPE line below is gated on. A reader comparing a
  // LethAL score against what they see in VS Code is comparing two different branches of their
  // own app, and until now nothing said so anywhere.
  //
  // Deliberately NOT "every verdict here" any more: since a client-services (interactive) path now
  // exists, that claim would be false the moment ONE verdict came from it — see the companion
  // block below, which states the opposite fact for that runner.
  // Aggregated across EVERY "fenced" entry, not just the first — see `summarizeRunnerContexts`.
  // R895: only the contexts that really ran without a client; al-runner v3's run with one (below).
  // R907: BC's own measured behaviour only; a v3 no-client entry has its own line below.
  const fenced = summarizeRunnerContexts(r.validity.executionContexts, "fenced", false, false);
  if (fenced !== undefined && fenced.verdictCount > 0) {
    lines.push(
      `NON-GUI EXECUTION: ${fenced.verdictCount} verdict(s) here describe the app's non-interactive branch (GuiAllowed=No, ClientType=${fenced.clientType}) — ${fenced.basisText}. Code reachable only when a user can be prompted never runs on this path, so its mutants cannot be killed here and land as survived or no-coverage — neither of which is a statement about your tests. Confirm() returns its DEFAULT rather than skipping the branch; Page.RunModal ERRORS. Measured on one large project: 0.3% of mutation sites (62 of 19,850).`,
    );
  }
  const v3NoClient = summarizeRunnerContexts(r.validity.executionContexts, "fenced", false, true);
  if (v3NoClient !== undefined && v3NoClient.verdictCount > 0) {
    lines.push(
      `NON-GUI EXECUTION (al-runner v3, no client): ${v3NoClient.verdictCount} verdict(s) here ran without a client (GuiAllowed=No, ClientType=${v3NoClient.clientType}) — ${v3NoClient.basisText}. al-runner measured these answers on BC for a page background task worker, not a web-service session, and refuses calls it has not measured, so some tests do not run.`,
    );
  }
  // R895: al-runner v3 runs the CLIENT branch (measured), the opposite of BC's fenced path, unless
  // `alRunnerV3.noClient` is on (R-907). Say so, so a v3 verdict is not read as BC's.
  const v3Gui = summarizeRunnerContexts(r.validity.executionContexts, "fenced", true, true);
  if (v3Gui !== undefined && v3Gui.verdictCount > 0) {
    lines.push(
      `GUI EXECUTION (al-runner v3): ${v3Gui.verdictCount} verdict(s) here describe the app's interactive branch (GuiAllowed=Yes, ClientType=${v3Gui.clientType}) — ${v3Gui.basisText}. BC's fenced path runs the non-interactive branch (GuiAllowed=No), so a mutant behind GuiAllowed, or behind a confirm wrapper such as ConfirmManagement.GetResponseOrDefault, can reach a different verdict here than on BC (R895).`,
    );
  }
  // PR-479: the bcdev-client backend is the only other fenced entry with GuiAllowed=Yes (not v3), so it has its own label.
  const clientGui = summarizeRunnerContexts(r.validity.executionContexts, "fenced", true, false);
  if (clientGui !== undefined && clientGui.verdictCount > 0) {
    lines.push(
      `GUI EXECUTION (bcdev-client): ${clientGui.verdictCount} verdict(s) here ran in a /cs web client session on the BC server (GuiAllowed=Yes, ClientType=${clientGui.clientType}) — ${clientGui.basisText}. The test codeunit is driven through the test tool page as a client user would, so a mutant behind GuiAllowed or a Confirm can reach a different verdict here than on BC's fenced path (GuiAllowed=No).`,
    );
  }
  // The companion fact, for the opposite path. Without this a reader who knows the fenced caveat
  // above would wrongly extend it to an interactive verdict too — the two paths disagree on
  // exactly the code the fenced caveat says is unreachable. Aggregated the same way as `fenced`.
  const interactive = summarizeRunnerContexts(r.validity.executionContexts, "client-services");
  if (interactive !== undefined && interactive.verdictCount > 0) {
    lines.push(
      `INTERACTIVE EXECUTION (client-services): ${interactive.verdictCount} verdict(s) here come from the GuiAllowed=Yes, ClientType=${interactive.clientType} path (R69 Phase 2) instead — ${interactive.basisText}. This is NOT the fenced branch above: under GuiAllowed=Yes an UNHANDLED Confirm RAISES rather than returning its default, so a mutant inside a Confirm branch can genuinely reach a different verdict here than it would fenced — a disagreement between the two paths on such a mutant is not necessarily a bug in either measurement.`,
    );
  }
  // The score's own limits, immediately after it. A reader quotes `score: 15.7%` long before
  // correlating four separate qualifier fields, so the qualification has to arrive with it.
  if (r.validity.reliability !== "full") {
    lines.push(
      `SCOPE: ${r.validity.reliability} [${r.validity.caveats.join(", ")}] - ${r.validity.scoreDescribes}`,
    );
  }
  // A survivor whose guards never fired was never exercised. Saying so beside the score keeps it
  // out of the "your suite is weak here" bucket it would otherwise land in.
  {
    const unobserved = r.mutants.filter(
      (m) => m.verdict === "survived" && m.guardObserved === false,
    );
    if (unobserved.length > 0) {
      lines.push(
        `UNEXERCISED SURVIVORS: ${unobserved.length} mutant(s) reported survived had NO instrumented guard fire during their runs — the mutated code was never reached, so they were never given a chance to fail. Treat them as no-coverage, not as test-suite gaps: ${unobserved
          .slice(0, 8)
          .map((m) => mutantRef(m.batchIndex, m.mutantCode))
          .join(", ")}${unobserved.length > 8 ? ", ..." : ""}`,
      );
    }
  }
  // Where the suite is blind, grouped - the part a reader acts on. Ahead of the per-mutant table
  // because a codeunit's survivors collapse into far fewer procedures, and one missing assertion
  // commonly explains several of them.
  if (r.survivorsByProcedure.length > 0) {
    const shown = r.survivorsByProcedure.slice(0, 10);
    lines.push(`SURVIVORS BY PROCEDURE (${r.survivorsByProcedure.length} with survivors):`);
    // PR-861: the two kinds of survivor need different work. A run that measured no reach says nothing about it.
    const reachOf = new Map(
      r.mutants
        .filter((m) => m.verdict === "survived")
        .map((m) => [`${m.file}::${m.mutantCode}`, survivorReachOfRow(m)] as const),
    );
    const countReach = (reaches: Iterable<SurvivorReach | undefined>) => {
      const n = { unreached: 0, reached: 0, unknown: 0 };
      for (const reach of reaches) {
        if (reach === "covered-but-unreached" || reach === "unreached-and-uncovered") n.unreached++;
        else if (reach === "reached-unnoticed") n.reached++;
        else n.unknown++;
      }
      return n;
    };
    const all = countReach(reachOf.values());
    const measured = all.unreached + all.reached > 0;
    if (measured) {
      const parts = [
        ...(all.unreached > 0
          ? [`${all.unreached} never reached: no test ran the changed code, so add a test case`]
          : []),
        ...(all.reached > 0
          ? [`${all.reached} reached: tests ran it and still passed, so check its result`]
          : []),
        ...(all.unknown > 0 ? [`${all.unknown} unknown`] : []),
      ];
      lines.push(`  ${parts.join("; ")}. See each: lethal explain <report.json> --suggest`);
    }
    for (const g of shown) {
      const n = countReach(g.survivorCodes.map((c) => reachOf.get(`${g.file}::${c}`)));
      const split = [
        ...(n.unreached > 0 ? [`${n.unreached} never reached`] : []),
        ...(n.unknown > 0 ? [`${n.unknown} unknown`] : []),
      ];
      const reachNote = measured && split.length > 0 ? ` (${split.join(", ")})` : "";
      const where =
        g.procedureName !== ""
          ? g.procedureName
          : g.coverageArmNames !== undefined
            ? g.coverageArmNames.join("/")
            : "<object>";
      lines.push(
        `  ${g.survived.toString().padStart(3)} survived${reachNote}  ${g.codeunitName}.${where}  (${g.killed} killed, ${g.noCoverage} no-coverage)`,
      );
    }
    if (r.survivorsByProcedure.length > shown.length) {
      lines.push(`  ... ${r.survivorsByProcedure.length - shown.length} more`);
    }
  }
  // Cost, next to the result: the three phases scale independently, so this is what makes a
  // narrowed run extrapolate to a bigger one — and what makes a later run comparable to this one.
  {
    const t = r.timings;
    const s = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
    // R-913: `mutantsMs` sums each mutant's test time, which overlaps on serve (prefetch, lanes), so
    // it can exceed the wall time left for the mutant phase (measured: 39,906.8 s in a 469.9 s run).
    // `rest` is that left-over time: total minus generate, deploy and baseline (the overhead now
    // subtracts generate too). Only when the sum exceeds a non-negative `rest` did tests overlap;
    // a negative `rest` means the phases overran the total (clock adjustment): no overlap claim.
    const rest = t.totalMs - t.generateMutationSetMs - t.deployMs - t.baselineMs;
    const head = `TIMING: total ${s(t.totalMs)} = generate ${s(t.generateMutationSetMs)} + deploy ${s(t.deployMs)} + baseline ${s(t.baselineMs)}`;
    lines.push(
      rest >= 0 && t.mutantsMs > rest
        ? `${head} + mutant phase ${s(rest)} (with overhead); the mutants' summed test time, ${s(t.mutantsMs)}, is more than that: tests overlap (prefetch, lanes), and on al-runner a test whose own time was not reported (a timeout, a refusal, an error) counts its whole call's time`
        : `${head} + mutants ${s(t.mutantsMs)} + overhead ${s(Math.max(0, rest - t.mutantsMs))}`,
    );
    if (t.perMutant.count > 0) {
      lines.push(
        `  per mutant (n=${t.perMutant.count}): mean ${t.perMutant.meanMs}ms, median ${t.perMutant.medianMs}ms, p95 ${t.perMutant.p95Ms}ms, max ${t.perMutant.maxMs}ms`,
      );
    }
    // PR-599 (R1300): what each mutant cost in all, by role; the line above reads only its covering calls.
    const c = t.costByRoleMs;
    if (c !== undefined && c.totalMs > 0) {
      const share = (ms: number) =>
        `${(ms / 1000).toFixed(0)} s (${((ms / c.totalMs) * 100).toFixed(0)}%)`;
      lines.push(
        `  every call, by role (n=${c.mutants}): covering ${share(c.covering)}, warm replay ${share(c.warmReplay)}, reproduction ${share(c.reproduce)}, unmutated confirm ${share(c.confirm)}, prefetch share ${share(c.prefetch)}; mean ${(c.perMutantMeanMs / 1000).toFixed(1)} s a mutant`,
      );
    }
    // R939: each early daemon close costs a new daemon and its warm-up; the reasons say which refusal
    // or failure caused them (the backend's close line on stderr also names the refusal families).
    if (r.v3DaemonCloses !== undefined) {
      const byReason = Object.entries(r.v3DaemonCloses).sort(
        (a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1),
      );
      lines.push(
        `  serve daemons closed early (each restarts with a warm-up): ${byReason.map(([k, n]) => `${k} ${n}`).join(", ")}`,
      );
    }
  }
  // R41: a narrowed run's score describes the slice that was asked for, not the project. Same
  // placement rule as NOT INSTRUMENTED — a qualifier on the score belongs next to the score.
  if (r.only !== undefined) {
    lines.push(
      `NARROWED (--only): ${r.only.patterns.map((p) => `"${p}"`).join(", ")} — ${r.only.excludedFileCount} .al file(s) contributed no mutants. The score above covers the narrowed set ONLY, it is not a project score.`,
    );
  }
  // R127: the operator axis, printed separately from `--only` for the same reason it is a separate
  // caveat — the two narrow different things and a reader must be able to tell which one they got.
  if (r.operators !== undefined) {
    lines.push(
      `NARROWED (--operator): ${r.operators.names.map((n) => `"${n}"`).join(", ")} — ${r.operators.excludedSiteCount} mutation site(s) from other operators were excluded. The score above covers those operators ONLY, it is not a project score.`,
    );
  }
  // Issue #19: the line axis, separate for the same reason.
  if (r.lines !== undefined) {
    const shown = r.lines.ranges.slice(0, 5).map((x) => `${x.file}:${x.start}-${x.end}`);
    const more = r.lines.ranges.length > 5 ? ` and ${r.lines.ranges.length - 5} more` : "";
    lines.push(
      `NARROWED (lines): ${shown.join(", ")}${more} — ${r.lines.excludedSiteCount} mutation site(s) on other lines were excluded. The score above covers those lines ONLY, it is not a project score.`,
    );
    if (r.lines.changedSince !== undefined) lines.push(changedTestsNote(r.lines.changedSince));
  }
  // PR-171: the confirm axis. The score covers the selected mutants only; the merge joins it to v3's.
  if (r.confirm !== undefined) {
    lines.push(
      `NARROWED (--confirm-from${r.confirm.noted !== undefined ? ` --confirm-noted ${r.confirm.noted}` : ""}): ${r.confirm.selected.length} mutant(s) selected from ${r.confirm.inputPath} (sha256 ${r.confirm.inputSha256.slice(0, 12)}) — ${r.confirm.excludedSiteCount} mutation site(s) were excluded. The score above covers those mutants ONLY, it is not a project score. Join it to the v3 report with \`lethal confirm-merge\`.`,
    );
  }
  if (r.changedTests !== undefined) lines.push(...changedTestsLines(r.changedTests));
  // Same reasoning as NOT INSTRUMENTED above: a qualifier on the score belongs next to the score.
  // R907: a qualifier on the score, for the same reason.
  if (r.coverageOffFiles !== undefined && r.coverageOffFiles.length > 0) {
    const shown = r.coverageOffFiles.slice(0, 5).join(", ");
    const more = r.coverageOffFiles.length > 5 ? ` and ${r.coverageOffFiles.length - 5} more` : "";
    lines.push(
      `COVERAGE OFF: LethAL turned coverage off for this whole run, because the coverage index has no rule for the #if wrapper shape in ${shown}${more}. Every survivor ran against every green test, so "survived" includes mutants no test reached and no-coverage reads 0 for that reason. The survivors are not reliable as gaps a test reached and missed.`,
    );
  }
  // R912: a qualifier on the score: the mutants not reached are not in it.
  if (r.timeBudget?.afterMainPass === true) {
    // PR-277: the stop came after every mutant was scored: nothing to resume.
    const by =
      r.timeBudget.stoppedByMemory !== undefined
        ? "THE MEMORY GUARD"
        : r.timeBudget.stoppedByDaemonChurn !== undefined
          ? "THE DAEMON-CHURN GUARD"
          : r.timeBudget.stoppedByTierSlowdown !== undefined
            ? "THE TIER-SLOWDOWN STOP"
            : "SIGNAL (SIGTERM, SIGINT or SIGHUP)";
    lines.push(
      r.recheckUnfinished !== undefined
        ? `STOPPED BY ${by} AFTER THE MAIN PASS: every mutant was scored, so the stop left nothing unscheduled. Only a recheck was cut short or not started; the first line says how to repeat it (PR-277, R1587).`
        : `STOPPED BY ${by} AFTER THE MAIN PASS: every mutant was scored and no recheck was left open; the run is finished and there is nothing to resume (PR-277).`,
    );
  } else if (r.timeBudget !== undefined) {
    const bs = r.timeBudget.baselineStopped;
    const mem = r.timeBudget.stoppedByMemory;
    const churn = r.timeBudget.stoppedByDaemonChurn;
    const slow = r.timeBudget.stoppedByTierSlowdown;
    // The tier-slowdown stop is BC's, so it never meets a `--changed-tests` run.
    const goOn = r.changedTests !== undefined ? RUN_AGAIN : "Run with --resume to continue.";
    const thenGoOn =
      r.changedTests !== undefined ? `. ${RUN_AGAIN}` : ", then continue with --resume.";
    if (slow !== undefined) {
      // PR-466 (R1228): a spent budget, not a quarantine. N1/N2: nothing here speaks for rows BEFORE the window
      // (the ratios rose for hours before the stop in the measurements); kill confirmation guards those.
      // R1365: counted by the window, not by the note (a lost batch's or a cause-less error's own note hid rows). A
      // report written before the field keeps the note count it was shown with then.
      const inWindow =
        slow.rowsInWindow ??
        r.mutants.filter((m) => m.failureNote?.startsWith(TIER_SLOWDOWN_REASON_PREFIX) === true)
          .length;
      lines.push(
        `STOPPED BY THE TIER-SLOWDOWN STOP (a first cut, R1228): passing tests ran at ${slow.median.toFixed(1)}× their baseline own duration (the median of the last ${slow.rows} passing rows over ${Math.round(slow.spanMs / 60_000)} min, host CPU pressure ${slow.psi.toFixed(1)}%), so the session stopped scheduling. Mutant rows after row ${slow.afterMutantId} (events after ${slow.afterSeq}) are in this report as error: ${inWindow} row(s) in the window. Continue with --resume, which re-runs them. This says nothing about verdicts before the window.`,
        `${r.timeBudget.unscheduledCount} mutant(s) of the batch it stopped in were left out of this report, apart from those ${inWindow} row(s), and ${r.timeBudget.batchesNotStarted} later batch(es) never started (their mutants are not counted): none of them are survivors, and none are in the score.`,
      );
      // NIT 5: a report of errors only: "nothing scored" (exit 4) wins. R1384: decided by `all-errors` (the exit code's
      // own test), not by the window count: an earlier window or carried error rows are errors outside the count.
      if (inWindow > 0 && r.validity.caveats.includes("all-errors")) {
        lines.push(
          inWindow === r.mutants.length
            ? "NOTHING SCORED: every mutant in this report is in the slowdown window, so all of them read as error and the run measured nothing before it (exit code 4, not the time-budget one). Continue with --resume."
            : `NOTHING SCORED: every mutant in this report is an error (${inWindow} in the slowdown window, the rest before it or carried from an earlier run), so the run measured nothing (exit code 4, not the time-budget one). Continue with --resume.`,
        );
      }
    } else if (churn !== undefined) {
      // PR-250: the churn guard happens in the mutant phase only, so no baseline was stopped.
      lines.push(
        `STOPPED BY THE DAEMON-CHURN GUARD: ${churnStopText(churn)} (al-runner-v3-daemon-churn, PR-250); the --time-budget did not run out. Read the serve-daemon-closed events for the refusal that keeps closing it${thenGoOn}`,
        `${r.timeBudget.unscheduledCount} mutant(s) of the batch it stopped in were left out of this report, and ${r.timeBudget.batchesNotStarted} later batch(es) never started (their mutants are not counted): none of them are survivors, and none are in the score.`,
      );
      if (r.timeBudget.stoppedBySignal === true)
        lines.push(
          "A STOP SIGNAL (SIGTERM, SIGINT or SIGHUP) also arrived; a mutant whose calls it ended was left out (R955).",
        );
    } else if (mem !== undefined) {
      // R948: no --time-budget was spent; say memory, never "--time-budget 0 s".
      const gib = (n: number) => (n / 2 ** 30).toFixed(1);
      lines.push(
        `STOPPED BY THE MEMORY GUARD: the container used ${gib(mem.usedBytes)} GiB, over the ${gib(mem.boundBytes)} GiB bound (its limit in ${mem.source} less the headroom), and stayed there, so no new test call was started (R948). Free memory or raise the limit, or lower "alRunnerV3.memoryHeadroomGb"${thenGoOn}`,
      );
      if (bs !== undefined) {
        lines.push(
          `The memory guard stopped ${bs.inAutoRebaseline === true ? "the auto isolation re-baseline" : "the baseline"} after ${bs.testsRun} of ${bs.testsTotal} baseline test(s). No mutant of that batch was scored, and none is in the score.`,
        );
      }
      lines.push(
        `${r.timeBudget.unscheduledCount} mutant(s) of the batch it stopped in were left out of this report, and ${r.timeBudget.batchesNotStarted} later batch(es) never started (their mutants are not counted): none of them are survivors, and none are in the score.`,
      );
    } else if (r.timeBudget.stoppedBySignal === true) {
      // R966: a signal spends the budget to stop through R955's path; the budget did not run out.
      lines.push(
        "STOPPED BY SIGNAL: the run received SIGTERM, SIGINT or SIGHUP and stopped at its next check (R955); the --time-budget did not run out.",
      );
      if (bs !== undefined) {
        lines.push(
          `The signal stopped ${bs.inAutoRebaseline === true ? "the auto isolation re-baseline" : "the baseline"} after ${bs.testsRun} of ${bs.testsTotal} baseline test(s). No mutant of that batch was scored, and none is in the score.`,
        );
      }
      lines.push(
        `${r.timeBudget.unscheduledCount} mutant(s) of the batch it stopped in were left out of this report, and ${r.timeBudget.batchesNotStarted} later batch(es) never started (their mutants are not counted): none of them are survivors, and none are in the score. ${goOn}`,
      );
    } else if (bs?.inAutoRebaseline === true) {
      lines.push(
        `TIME BUDGET REACHED IN THE AUTO ISOLATION RE-BASELINE: every one of the ${bs.testsTotal} baseline test(s) ran once, then the budget ran out while isolation "auto" re-ran codeunits one test at a time. Every codeunit stayed on test, no isolation choice was made, and no mutant of that batch was scored.`,
      );
    } else if (bs !== undefined) {
      lines.push(
        `TIME BUDGET REACHED IN THE BASELINE: --time-budget ${r.timeBudget.budgetSeconds} s ran out after ${bs.testsRun} of ${bs.testsTotal} baseline test(s). No mutant of that batch was scored, and none is in the score. Raise --time-budget or narrow the run (--tests-only).`,
      );
    }
    if (
      mem === undefined &&
      churn === undefined &&
      slow === undefined &&
      r.timeBudget.stoppedBySignal !== true
    ) {
      lines.push(
        `TIME BUDGET REACHED: --time-budget ${r.timeBudget.budgetSeconds} s ran out. ${r.timeBudget.unscheduledCount} mutant(s) of the batch it stopped in were left out of this report, and ${r.timeBudget.batchesNotStarted} later batch(es) never started (their mutants are not counted): none of them are survivors, and none are in the score. ${goOn}`,
      );
    }
  }
  // These mutants were scored against EVERY green test rather than against tests coverage placed
  // in their table — honest (better than dropping them as no-coverage) but slower and coarser, and
  // a rise here is the visible symptom of coverage attribution regressing.
  if (r.unplaceableCount > 0) {
    lines.push(
      `ATTRIBUTION COULD NOT PLACE ${r.unplaceableCount} MUTANT(S): they are counted in no-coverage, ` +
        "but NOT because your tests miss them. Coverage saw their object execute a member it could " +
        "not NAME, and LethAL declined to guess whether that member was theirs — so nothing here is " +
        "a statement about your test suite, and they must not be read as one. They are excluded " +
        "from the score because the honest verdict is 'we do not know', which is unchanged. To " +
        'score them, re-run with coverage off (bcdev: "coverageMode": "none"; al-runner-v3: ' +
        '"alRunnerV3": {"coverage": "none"}): it runs every mutant against every green ' +
        "test and uses no attribution at all (R175).",
    );
  }
  if (r.untargetedTriggerCount > 0) {
    lines.push(
      `COVERAGE FALLBACK: ${r.untargetedTriggerCount} table trigger mutant(s) coverage could place nowhere, so every green test counts as covering each of them, rather than an attributed set.`,
    );
  }
  const unreached = unreachedTableLine(r.mutants);
  if (unreached !== undefined) lines.push(unreached);
  // R896: which test codeunits the auto isolation moved, next to the score it shapes.
  if (r.isolation !== undefined) {
    const switched = r.isolation.codeunits.filter((c) => c.chosen === "method").length;
    lines.push(
      `isolation: ${switched} codeunit(s) switched to method, ${r.isolation.codeunits.length - switched} stayed on test (see report)`,
    );
    const apart = isolationMethodSurvivorLine(r);
    if (apart !== undefined) lines.push(apart);
  }
  // PR-537: the shaped-survivor recheck, next to the isolation choice it completes.
  if (r.shapedRecheck !== undefined) {
    const s = r.shapedRecheck;
    // PR-540: on either branch, since an internal skip (no baseline test, a failure) still carries it.
    const onMethod =
      s.onMethod !== undefined
        ? `; skipped ${s.onMethod.length} already on method (${s.onMethodSurvivors ?? 0} survivor(s) not rechecked)`
        : "";
    lines.push(
      s.skipped !== undefined
        ? `shaped-survivor recheck: not run (${s.skipped}); ${s.shapedCodeunits.length} shaped test codeunit(s)${onMethod}`
        : `shaped-survivor recheck: ${s.killed} of ${s.targets} shaped survivor(s) killed under method (${s.baselineTests} test(s), ${(s.elapsedMs / 1000).toFixed(1)} s); ${s.shapedCodeunits.length} shaped test codeunit(s)${s.unparsed.length > 0 ? `, ${s.unparsed.length} test file(s) not classified` : ""}${onMethod}`,
    );
  }
  // R26: the permission canary is announced once, right after the lease is acquired and before
  // the first mutant runs, which on a real session is many minutes and a full mutant table before
  // the score a reader is actually looking at. Repeat it here, after the score.
  // This is NOT gated on `authoritative`: the permission mock is
  // a property of the FENCED (bcdev) path, so an authoritative report is exactly where it belongs
  // — presence of the field alone decides, and nothing else ever sets it.
  if (r.permissionCanary !== undefined) {
    lines.push("");
    lines.push(...permissionCanaryWarnings(r.permissionCanary));
  }
  // PR-466 (r5): the shadow monitor's record. One line; it says plainly that nothing was changed.
  const would = r.tierSlowdownWouldStop;
  if (would !== undefined) {
    lines.push(
      `TIER-SLOWDOWN (shadow, a first cut, R1228): the median passing test ran at ${would.median.toFixed(1)}× its baseline own duration over the last ${would.rows} passing rows (${Math.round(would.spanMs / 60_000)} min, host CPU pressure ${would.psi.toFixed(1)}%), after row ${would.onsetMutantId - 1}. The BC tier may have slowed down. NOTHING was stopped or dropped: every verdict above stands. --tier-slowdown-stop would have stopped the session here.`,
    );
  }
  return lines.join("\n");
}

/** R1587: whole or not at all (`writeReport`): never half a report under the user's name. */
export async function writeJsonReport(r: SessionReport, path: string): Promise<void> {
  writeReport(JSON.stringify(r, null, 2), path);
}

/** R1587: for every reader that compares or freezes a report. */
export function refuseUnfinishedRecheck(
  r: Pick<SessionReport, "recheckUnfinished">,
  who: string,
): void {
  if (r.recheckUnfinished === undefined) return;
  throw new Error(
    `recheck-unfinished: ${who} is not a final report: its rechecks have not ended, so kills in it still read as error or survived. Continue that run with --resume, or run it again if it cannot be resumed, and use the report that writes (R1587).`,
  );
}
