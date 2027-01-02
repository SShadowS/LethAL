import { compareCodeUnits } from "@lethal/schemata";
import { parseEarlierTestCause } from "./al-runner-rows";
import { V3_NOT_RUN_SUFFIX } from "./al-runner-v3-backend";
import type { BaselineCrossCheck } from "./al-runner-v3-baseline-check";
import { type BackendCapabilities, type TestMethodRef, isBcServer } from "./backend";
import { pruneUncheckedNote } from "./bc-reach-prune";
import type { LethalBuild } from "./build-info";
import { type ChangedTestsRecord, foldChangedTests } from "./changed-tests-report";
import type { ConfirmGiven, ConfirmRecord } from "./confirm";
import type { DependencyPackages } from "./dependency-packages";
import type { DependencyReportSourceRecord } from "./dependency-report-source";
import {
  type DotnetCause,
  type NearestDotnetNote,
  dotnetRefusalOf,
  groupDotnetRefusals,
  mergeNearestDotnet,
} from "./dotnet-refusal";
import type { EquivalenceMark } from "./equivalence-marks";
import type { PruneAuditReport, RunEvent } from "./events";
import {
  type ExcludedSites,
  type HangRefusedFile,
  type PreprocExcludedFile,
  type RefusedExcludedFile,
  buildExcludedSites,
} from "./excluded-sites";
import type { OtherFiles } from "./files-in-app";
import type { HybridBatchDecision, HybridGiven, HybridRecord } from "./hybrid-run";
import type { IsolationChoiceRow } from "./isolation-auto";
import type { ChangedSinceSource, LineRange } from "./line-filter";
import type { DaemonChurnStop } from "./mutant-windows";
import { isBcdevNotRunBaselineRow, isNotRunBaselineRow } from "./not-run-survivors";
import type { RefusedAtBaseline } from "./not-run-survivors";
import type { PermissionCanaryResult } from "./permission-canary";
import {
  type BaselineWarmUpRecord,
  type CostlyTestRow,
  type CostlyTests,
  type DeclarativeSiteFile,
  type ExcludedTestRecord,
  type NotInstrumentedFile,
  type NotRunCauseGroup,
  type NotRunCauses,
  type RecheckUnfinished,
  type ResumeBaselineDrift,
  type SessionOutcome,
  type ShapedRecheckSummary,
  type TestMethodRecord,
  mutantRef,
  withheldKillOf,
} from "./report";
import type { BatchArtifact, CarryHidden } from "./store";
import { describeRequestPageRefusal, describeTestPageUnsupported } from "./testpage-unsupported";
import { TIER_SLOWDOWN_REASON_PREFIX, type TierSlowdownWouldStop } from "./tier-slowdown";
import { type UnjudgedMismatch, type UnjudgedTestsEvent, foldUnjudged } from "./unjudged";

/** R1461: the not-run cause groups plus `notRecognised` do not add up to `notRunAtBaseline`. Never a silent drop. */
export class NotRunCausesSumError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NotRunCausesSumError";
  }
}

/**
 * R1461: group the not-run tests by the cause in their refusal text. `messages` holds every not-run row's text per
 * test. A test whose rows all parse to ONE cause joins the group (codeunit, earlier test, changed, name); any other
 * test (timeout, another refusal, a reworded or conflicting text, no text) is `notRecognised`. R1585: a test whose rows
 * are all .NET refusals is in `dotnet`, under the cause of its first row.
 */
export function groupNotRunCauses(
  notRun: readonly string[],
  messages: ReadonlyMap<string, readonly string[]>,
): NotRunCauses {
  const groups = new Map<string, { g: Omit<NotRunCauseGroup, "tests">; tests: string[] }>();
  const notRecognised: string[] = [];
  const noDotnet = new Map<string, DotnetCause>();
  for (const test of notRun) {
    const texts = messages.get(test) ?? [];
    const [refusal, ...others] = texts.map(dotnetRefusalOf);
    if (refusal !== undefined && others.every((o) => o !== undefined)) {
      noDotnet.set(test, refusal);
      continue;
    }
    const causes = texts.map(parseEarlierTestCause);
    const [first] = causes;
    const same =
      first !== undefined &&
      causes.every(
        (c) => c?.test === first.test && c.changed === first.changed && c.name === first.name,
      );
    if (!same) {
      notRecognised.push(test);
      continue;
    }
    // A qualified name is always `<codeunit>.<method>` (qualifiedTestName), as report.ts reads it too.
    const codeunit = test.slice(0, test.lastIndexOf("."));
    const key = JSON.stringify([codeunit, first.test, first.changed, first.name]);
    const hit = groups.get(key);
    if (hit !== undefined) hit.tests.push(test);
    else
      groups.set(key, {
        g: { codeunit, earlierTest: first.test, changed: first.changed, name: first.name },
        tests: [test],
      });
  }
  const sorted = [...groups.values()]
    .map(({ g, tests }) => ({ ...g, tests: tests.sort(compareCodeUnits) }))
    .sort(
      (a, b) =>
        b.tests.length - a.tests.length ||
        compareCodeUnits(a.codeunit, b.codeunit) ||
        compareCodeUnits(a.earlierTest, b.earlierTest) ||
        compareCodeUnits(a.changed, b.changed) ||
        compareCodeUnits(a.name, b.name),
    );
  return {
    groups: sorted,
    ...(noDotnet.size > 0 ? { dotnet: groupDotnetRefusals(noDotnet) } : {}),
    notRecognised: notRecognised.sort(compareCodeUnits),
  };
}

/** R1461: throws `NotRunCausesSumError` unless every `notRunAtBaseline` test is in exactly one place. */
export function checkNotRunCausesSum(causes: NotRunCauses, notRun: readonly string[]): void {
  const seen = [
    ...[...causes.groups, ...(causes.dotnet ?? [])].flatMap((g) => g.tests),
    ...causes.notRecognised,
  ];
  const dup = seen.find((t, i) => seen.indexOf(t) !== i);
  if (dup !== undefined) throw new NotRunCausesSumError(`not-run cause: test ${dup} appears twice`);
  const want = new Set(notRun);
  if (seen.length !== want.size || seen.some((t) => !want.has(t))) {
    throw new NotRunCausesSumError(
      `not-run causes hold ${seen.length} test(s), notRunAtBaseline holds ${want.size}`,
    );
  }
}

/** R443: this run's numbering facts, from `mutation-set-generated`. All three or none. */
export interface FoldedNumbering {
  readonly numberingDigest: string;
  readonly twinSites: readonly string[];
  readonly carryHidden: CarryHidden;
}

/**
 * Folds the run's events into the facts `buildReport` (report.ts) renders (spec 2026-08-05 §A,
 * "AMENDED AFTER TASK-2 REVIEW").
 *
 * THROWS on a missing mandatory event; it never silently defaults ONE OF THOSE THREE. The bag this
 * replaces (`BuildReportInput`, deleted) deliberately made fields required — `untargetedTriggerCount`
 * was a required `number` because "an absent tally and a measured zero must never look alike"
 * (report.ts). `finalize()` (the tail of `foldEvents`) throws unless the mandatory events arrived:
 * `mutation-set-generated`; `baseline-batch-finished` OR `quarantined`; `session-finished`.
 *
 * That guarantee is scoped to those three. Every OTHER accumulated field — `untargetedTriggerCount`
 * itself included — is summed from whatever matching events actually arrived (`coverage-split` for
 * this one), with no separate presence check of its own; see the accumulation site below for why
 * that is currently accepted rather than closed the same way. `untargetedTriggerCount` staying
 * "required, never `undefined`" on `SessionReport` is unaffected either way — that property comes
 * from initialising the accumulator to 0, which is honest for a session that legitimately never hit
 * the fallback, not from a presence assertion over `coverage-split`.
 *
 * `mutant-carried` has no `durationMs` field (only `priorDurationMs`), so a carried verdict cannot
 * reach the "this run's own cost" clock even by accident — see `SessionOutcome.priorDurationMs`'s
 * doc comment (report.ts) for how that stays true all the way to `SessionReport.timings.mutantsMs`.
 * That is R54 made unrepresentable rather than guarded by a filter someone forgets.
 *
 * Unknown event types are ignored (forward compatibility, per the stream contract in events.ts) —
 * the `default` arm of the switch below does nothing rather than throwing.
 *
 * Order-independent by construction: `events.ts`'s own doc comment notes arrival order is
 * completion order, not emission order, once batches run concurrently. Every case below either
 * accumulates into a running total/Set (order doesn't matter) or overwrites a single scalar with
 * the last-seen value (`quarantined.reason`, `resume-resolved.fromRunId`, ... — each of these fires
 * at most once per real run, so "last write wins" and "first write wins" coincide in practice).
 * `batch-invalidated` is the one event whose effect genuinely depends on "everything else this
 * batch produced" being known first, so it is applied in a second pass, in `finalize()`, after every
 * mutant event has already been folded — never inline, which would silently miss an outcome that
 * happens to arrive after the invalidation in the raw event order.
 */
export interface FoldStatics {
  /** R214: the effective build symbols, for matching equivalence marks. REQUIRED, so a builder that forgets it fails to compile rather than silently matching `[]`. Carried only in-process, like R325's scheme, never in the event stream. Since R381 `buildReport` also writes it as `SessionReport.buildSymbols`; nothing is folded for it. */
  readonly buildSymbols: readonly string[];
  readonly caps: BackendCapabilities;
  /**
   * R41: the `--only` narrowing this run was GIVEN, if any — patterns only. How many files that
   * excluded is LEARNED (see `mutation-set-generated.excludedByOnly`, events.ts); the fold reunites
   * the two into `FoldedReport.only`.
   */
  readonly only?: { readonly patterns: readonly string[] };
  /** R221: the `--exclude` narrowing this run was GIVEN, split the same way `only` is. */
  readonly exclude?: { readonly patterns: readonly string[] };
  /**
   * R127: the `--operator` narrowing this run was GIVEN, if any — names only. How many mutation
   * sites that excluded is LEARNED (see `mutation-set-generated.excludedByOperator`, events.ts);
   * the fold reunites the two into `FoldedReport.operators`.
   */
  readonly operators?: { readonly names: readonly string[] };
  /** Issue #19: the line filter this run was GIVEN, if any. Its excluded site count is LEARNED
   *  from `mutation-set-generated.excludedByLines`. */
  readonly lines?: {
    readonly ranges: readonly LineRange[];
    /** GH-25: present exactly when `--changed-since` was given. */
    readonly changedSince?: ChangedSinceSource;
  };
  /** PR-171: the `--confirm-from` narrowing this run was GIVEN, if any. Its excluded site count is
   *  LEARNED from `mutation-set-generated.excludedByConfirm`. */
  readonly confirm?: ConfirmGiven;
  /** PR-556 (R1279): the `--hybrid-from` run this was GIVEN, if any. Its decisions are LEARNED (`hybrid-batch-gated`). */
  readonly hybrid?: HybridGiven;
  /** R45: the `--tests-only` narrowing this run was GIVEN, if any. */
  readonly testsOnly?: readonly string[];
  /** R53: whether this run was allowed to end BC sessions to score a non-terminating mutant. */
  readonly stopHungSessions?: boolean;
  /**
   * R172 proposal 3: the reader's equivalence rulings this run was GIVEN, already parsed.
   *
   * A static rather than something learned from events, for the same reason `only` and `operators`
   * are: it is an INPUT to the run, and the interesting derived facts (which marks matched, which
   * are stale, which this run contradicted) are computed against the mutants in `buildReport`.
   */
  readonly equivalenceMarks?: readonly EquivalenceMark[];
  /**
   * R307 section 3 (fail closed): loose tuples of files this run refused under the header rule. A
   * mutant matching one takes no equivalence mark this run (`isCarryDisabled`, selection.ts). An
   * input to `buildReport`, never a report field.
   */
  readonly carryDisabled?: ReadonlySet<string>;
  /** R1587: see `SessionReport.recheckUnfinished`. The session knows it; no event says it. */
  readonly recheckUnfinished?: RecheckUnfinished;
  /**
   * R101(c): the AL preprocessor symbols this run compiled the target WITH. Always present, even as
   * an empty array, because `[]` is a real configuration (it selects every `#else` branch) and not
   * an unset one. See `SessionReport.preprocessorSymbols`.
   */
  readonly preprocessorSymbols?: readonly string[];
  /** R586: the al-runner-v3 build that ran (`--version` line, binary sha256). Given only on v3;
   *  lands on `executionContexts[]` of directly measured entries. */
  readonly runnerBuild?: {
    readonly version: string;
    readonly binarySha256: string;
    /** R807: the run seed the build reported (absent when it reports none). */
    readonly runSeed?: number;
    /** R857: this run's tests ran alone (`--isolate-tests`). */
    readonly isolateTests?: true;
    /** R907: this run's tests ran in a session without a client (`--no-client`). */
    readonly noClient?: true;
    /** R938 — see `ExecutionContext.environment`. */
    readonly environment?: {
      readonly value: "saas" | "onprem";
      readonly source: "config" | "launch.json";
    };
  };
}

/**
 * Everything `buildReport` needs beyond `FoldStatics` — the fold's output. Deliberately NOT named
 * `BuildReportInput`: that type is deleted (spec 2026-08-05 §A). Same fields the bag used to carry,
 * minus the four closed statics (read directly off `FoldStatics` instead) — every one of them is
 * now LEARNED from events rather than assembled by hand in `orchestrator.ts`.
 */
export interface FoldedReport {
  readonly caps: BackendCapabilities;
  readonly baselineGreen: boolean;
  readonly batches: number;
  readonly outcomes: readonly SessionOutcome[];
  /** R1423: `mutation-set-generated.deployedCount`: the mutants this session set out to give a row. */
  readonly plannedMutants: number;
  readonly unsupportedTests: readonly string[];
  /**
   * The merged record of every site or file this run deliberately did not mutate — see
   * `buildExcludedSites` (excluded-sites.ts). `notInstrumented` and `declarativeSites` on the
   * final `SessionReport` are views over this, computed in report.ts; this is the only place that
   * assembles the merge, so those two cannot drift into a parallel computation of their own.
   */
  readonly excludedSites: ExcludedSites;
  readonly only?: {
    readonly patterns: readonly string[];
    readonly excludedFileCount: number;
  };
  /** R221 — the `--exclude` narrowing, with its OWN file count. See `SessionReport.exclude`. */
  readonly exclude?: {
    readonly patterns: readonly string[];
    readonly excludedFileCount: number;
  };
  /** R127: the operator narrowing, with the LEARNED site count reunited onto it. */
  readonly operators?: {
    readonly names: readonly string[];
    readonly excludedSiteCount: number;
  };
  /** Issue #19: the line filter, with the LEARNED site count reunited onto it. */
  readonly lines?: {
    readonly ranges: readonly LineRange[];
    readonly excludedSiteCount: number;
    readonly changedSince?: ChangedSinceSource;
  };
  /** PR-171: the confirm narrowing, with the LEARNED site count reunited onto it. */
  readonly confirm?: ConfirmRecord;
  /** PR-556 (R1279): see `SessionReport.hybrid`. */
  readonly hybrid?: HybridRecord;
  /** See `SessionReport.changedTests`. */
  readonly changedTests?: ChangedTestsRecord;
  /** PR-671 §9: the `prune-qualification` and `prune-audit` events, in stream order (`on` runs only). */
  readonly prune?: {
    readonly qualification: readonly (Extract<
      RunEvent,
      { type: "prune-qualification" }
    >["files"][number] & {
      readonly batchIndex: number;
    })[];
    readonly audits: readonly (PruneAuditReport & {
      readonly batchIndex: number;
      readonly mutantId: string;
    })[];
  };
  readonly testsOnly?: readonly string[];
  readonly staleTestApp?: { readonly missingTests: readonly string[] };
  readonly permissionsRefusedTests?: readonly string[];
  readonly testPageUnsupportedTests?: readonly string[];
  /** R1135: the subset of `testPageUnsupportedTests` whose baseline failure is the request-page refusal. */
  readonly requestPageTests?: readonly string[];
  /** R-236c: baseline verdicts classified `tests-testpage-refused`, plus the session scan's
   *  `tests-testpage-refused` event; see `SessionReport.testPageRefused`. */
  readonly testPageRefusedTests?: readonly string[];
  /** R1486: baseline verdicts classified `tests-stale-part-refused`, plus the session scan's event; see
   *  `SessionReport.stalePartRefused`. */
  readonly stalePartRefusedTests?: readonly string[];
  /** PR-36 (R1048): the session scan's `tests-restrictive-default-at-risk` event; see
   *  `SessionReport.restrictiveDefault`. */
  readonly restrictiveDefaultTests?: ReadonlyArray<{
    readonly test: string;
    readonly tier: "firm" | "uncertain-write" | "uncertain-read";
    readonly firstAccess: string;
  }>;
  /** PR-307 (R1168): the `tests-session-kind-sensitive` event; see `SessionReport.sessionKindSensitiveTests`. */
  readonly sessionKindSensitive?: {
    readonly tests: ReadonlyArray<{
      readonly test: string;
      readonly reasons: ReadonlyArray<"handlers" | "testpage" | "unreadable">;
      readonly scanError?: string;
    }>;
    readonly backendSessionKind: "client" | "headless";
    readonly ciSessionKind: "client" | "headless";
  };
  /** R658: baseline verdicts classified `baseline-test-stopped`; see `SessionReport.baselineStopped`. */
  readonly baselineStopped?: { readonly tests: readonly string[]; readonly budgetMs: number };
  /**
   * PR-381 (R1197): baseline rows v3 did not run to a verdict: refused (a `NotRun: out-of-scope:` row),
   * timed out, or stopped by us. Not a test that ran and failed. Always present here, sorted; the
   * builder writes it to the report only for an al-runner-v3 run. A reused baseline snapshot emits the
   * same `baseline-batch-finished`, so a resumed run's carried batches are counted too.
   */
  readonly notRunAtBaseline: readonly string[];
  /** R1583: see `SessionReport.failedAtBaseline`. */
  readonly failedAtBaseline: readonly string[];
  /** R1583: surviving rows without `unjudged`: every test of their batch passed. */
  readonly survivorsWithoutDoubt: number;
  /** R1583: see `SessionReport.unjudgedMismatch`. */
  readonly unjudgedMismatch: readonly UnjudgedMismatch[];
  /** R1461: see `SessionReport.notRunCauses`. Set only on al-runner-v3 with a non-empty `notRunAtBaseline`. */
  readonly notRunCauses?: NotRunCauses;
  /** R1590: see `SessionReport.nearestDotnet`. */
  readonly nearestDotnet?: NearestDotnetNote;
  /** R1530: the baseline tests v3 refused. Absent when a refused row does not say whether its reach is stored (an older
   *  stream). The builder reads it only for al-runner-v3. */
  readonly refusedAtBaseline?: RefusedAtBaseline;
  /** PR-556 (R1279): see `SessionReport.baselinePassed`. */
  readonly baselinePassed: readonly string[];
  readonly runnerDisagreementTests?: readonly string[];
  /** R403 phase C: from the `tests-discovered` event, each only when non-empty. */
  readonly testBuildSymbols?: readonly string[];
  readonly excludedTests?: readonly ExcludedTestRecord[];
  /** PR-583 (R1292): from the `baseline-warm-up` events, in order; absent when none ran. */
  readonly baselineWarmUps?: readonly BaselineWarmUpRecord[];
  /** PR-595 (R1298): from the `resume-baseline-drift` events, merged over batches; absent when none. */
  readonly resumeBaselineDrift?: ResumeBaselineDrift;
  readonly testSymbolsUnverifiedFiles?: readonly string[];
  readonly stopHungSessions?: boolean;
  readonly resumedFrom?: {
    readonly runId: number;
    readonly carriedMutants: number;
    readonly carriedThenLost?: number;
    readonly skippedStranded: number;
    readonly bcBuild?: string;
    readonly controlVersion?: string;
  };
  /**
   * PR-456: present when at least one `mutant-carried` event had `acrossRestart` (a survivor measured on a
   * database the server has since lost). The caveat `resumed-across-restart` is derived from this, which is
   * derived from the carried ROWS, never from the `resume-across-restart` warning's code.
   */
  readonly carriedAcrossRestart?: number;
  readonly timings: {
    readonly totalMs: number;
    readonly generateMutationSetMs: number;
    readonly deployMs: number;
    readonly baselineMs: number;
  };
  readonly baselineTests: readonly { readonly codeunitName: string; readonly file?: string }[];
  /** R272 — see `SessionReport.testMethods`. Absent without a `tests-discovered` event. */
  readonly testMethods?: readonly TestMethodRecord[];
  /** PR-247 — see `SessionReport.costlyTests`. Absent without a `test-costs` event. */
  readonly costlyTests?: CostlyTests;
  readonly untargetedTriggerCount: number;
  /** R198 — see `SessionReport.groupedCalls`. */
  readonly groupedCalls: number;
  /** R443: absent for a stream written before R443. */
  readonly numbering?: FoldedNumbering;
  /** R274 — see `SessionReport.sourceSha256`. Absent for an older stream. */
  readonly sourceSha256?: string;
  /** PR-556 — see `SessionReport.testSourceSha256`. */
  readonly testSourceSha256?: string;
  /** R1567 — see `SessionReport.otherFiles`. */
  readonly otherFiles?: OtherFiles;
  /** R1574 — see `SessionReport.lethal`. */
  readonly lethal?: LethalBuild;
  /** See `SessionReport.dependencyPackages`. */
  readonly dependencyPackages?: DependencyPackages;
  /** See `SessionReport.baselineCrossChecks`. */
  readonly baselineCrossChecks?: readonly BaselineCrossCheck[];
  /** PR-559 — see `SessionReport.bcBuild` / `controlVersion`. */
  readonly bcBuild?: string;
  readonly controlVersion?: string;
  /** PR-558 — see `SessionReport.testAlSetSha256` and `publishedTestAlSetSha256`. */
  readonly testAlSetSha256?: string;
  readonly publishedTestAlSetSha256?: string;
  /** PR-556 — see `SessionReport.v3Settings`. */
  readonly v3Settings?: Readonly<Record<string, string | boolean>>;
  /** R565 — see `SessionReport.dependencyReportSources`. Absent for an older stream. */
  readonly dependencyReportSources?: readonly DependencyReportSourceRecord[];
  /** R565 — see `SessionReport.dependencySourceSha256`. Absent for an older stream. */
  readonly dependencySourceSha256?: string;
  /** R1131 — see `SessionReport.baselineWorkDate`. The first batch's; absent for an older stream. */
  readonly baselineWorkDate?: string;
  /** R206 — see `SessionReport.warmKills`. */
  readonly warmKills: number;
  /** R175 — see `SessionReport.unplaceableCount`. */
  readonly unplaceableCount: number;
  /** R175: R231 `<batchIndex>/<mutantCode>` ids of those, sorted by batch then code. See
   *  `SessionReport.unplaceableMutants`. */
  readonly unplaceableMutants: readonly string[];
  /** C02-02: one entry per batch this run published an artifact identity for, sorted by
   *  `batchIndex`. See `SessionReport.artifacts`. Required here (unlike on `SessionReport`) and
   *  always set, `[]` included, the same as `groupedCalls`. */
  readonly artifacts: readonly BatchArtifact[];
  readonly quarantined?: { readonly reason: string };
  /** R912 — see `SessionReport.timeBudget`. */
  readonly timeBudget?: {
    readonly budgetSeconds: number;
    readonly unscheduledCount: number;
    readonly batchesNotStarted: number;
    readonly baselineStopped?: {
      readonly testsRun: number;
      readonly testsTotal: number;
      readonly inAutoRebaseline?: true;
    };
    readonly stoppedBySignal?: true;
    readonly stoppedByMemory?: {
      readonly usedBytes: number;
      readonly boundBytes: number;
      readonly source: string;
    };
    readonly stoppedByDaemonChurn?: DaemonChurnStop;
    readonly stoppedByTierSlowdown?: {
      readonly median: number;
      readonly rows: number;
      readonly spanMs: number;
      readonly psi: number;
      readonly afterMutantId: number;
      readonly afterSeq: number;
      readonly droppedSuspended?: number;
      readonly droppedSleepUnknown?: number;
      /** R1365: `rowsInTierWindow`, set by the fold after its passes. */
      readonly rowsInWindow: number;
    };
    readonly afterMainPass?: true;
  };
  /** PR-466 (r5): see `SessionReport.tierSlowdownWouldStop`. Absent unless the shadow monitor triggered. */
  readonly tierSlowdownWouldStop?: TierSlowdownWouldStop;
  readonly permissionCanary?: PermissionCanaryResult;
  /** R896 — see `SessionReport.isolation`. */
  readonly isolation?: { readonly mode: "auto"; readonly codeunits: readonly IsolationChoiceRow[] };
  /** PR-537 — see `SessionReport.shapedRecheck`. */
  readonly shapedRecheck?: ShapedRecheckSummary;
}

interface BatchInvalidation {
  readonly batchIndex: number;
  readonly reason: string;
}

// `batch-invalidated` rewrites history: applied in a SECOND pass, over every outcome folded so
// far. This is the ONLY implementation of the rule now. `orchestrator.ts`'s own in-memory
// correction (formerly `invalidateBatchVerdicts`) was deleted (Fix round 1, Important 5; see
// that function's commit for the reasoning) once confirmed dead for the report, so there is
// nothing left here to mirror. The two deliberately-untouched cases (an already-specifically-
// classified error, and a known-survivor, which was never re-tested against this batch's binary
// at all) are this function's own rule, pinned by `report-fold.test.ts`. Applying invalidations
// in emission order after full accumulation (rather than inline, mid-loop) is what makes this
// correct regardless of whether a `batch-invalidated` event happens to arrive before or after the
// mutant events it invalidates: see `foldEvents`'s doc comment for the order-independence note.
/** What an invalidation or a degraded window leaves whole: a caused error (but `prune-unchecked`, spec r8), a known survivor. */
const keepsOver = (o: SessionOutcome): boolean =>
  (o.cause !== undefined && o.cause !== "prune-unchecked") || o.verdict === "known-survivor";

/**
 * R1374/R1376 (PR-728): the note an invalidation or a degraded window gives an outcome it rewrites. The store leaves
 * every `error` but a `prune-unchecked` one on its own note (`INVALIDATION_SKIPS_SQL`, used by `invalidateBatch` and
 * `markDegradedWindow`), so a CAUSE-LESS error keeps its own note here too: a stranded skip (whose note `wasStranded`
 * reads), a backend's own error text, and an earlier invalidation's rewrite (so the first invalidation's note wins).
 * Only the note is kept: the outcome is still rebuilt as before, so no other field (time, runner, tests) moves.
 */
const noteAfter = (o: SessionOutcome, reason: string): { failureNote?: string } =>
  o.verdict === "error" && o.cause === undefined
    ? o.failureNote !== undefined
      ? { failureNote: o.failureNote }
      : {}
    : { failureNote: reason };

/**
 * R1506: the ONE way to replace an outcome. The seq that scored it and its pruned-survivor mark are kept by OBJECT, and
 * the passes after the loop find their rows by them; a new object without them silently escapes those passes. The row
 * keeps the seq of its first scoring, as a store row keeps its id.
 */
function replaceOutcome(
  outcomes: SessionOutcome[],
  at: number,
  next: SessionOutcome,
  scoredSeq: WeakMap<SessionOutcome, number> | undefined,
  pruned?: WeakSet<SessionOutcome>,
): void {
  const old = outcomes[at];
  if (old === undefined) throw new Error(`replaceOutcome: there is no outcome ${at} to replace`);
  const seq = scoredSeq?.get(old);
  if (seq !== undefined) scoredSeq?.set(next, seq);
  if (pruned?.has(old) === true) pruned.add(next);
  outcomes[at] = next;
}

/**
 * PR-671 §9: a batch-end audit (a `prune-audit` after its mutant's `mutant-scored`) joins its outcome's `prune`, keyed
 * by (batch, mutant code). The replaced outcome keeps its seq and its pruned-survivor mark (the passes below read both).
 */
export function attachBatchEndAudits(
  outcomes: SessionOutcome[],
  audits: readonly (PruneAuditReport & {
    readonly batchIndex: number;
    readonly mutantId: string;
  })[],
  scoredSeq: WeakMap<SessionOutcome, number>,
  pruned: WeakSet<SessionOutcome>,
): void {
  const byKey = new Map<string, PruneAuditReport>();
  for (const { batchIndex, mutantId, ...a } of audits)
    if (a.kind === "batch-end") byKey.set(`${batchIndex}|${mutantId}`, a);
  if (byKey.size === 0) return;
  for (let i = 0; i < outcomes.length; i++) {
    const o = outcomes[i];
    if (o === undefined || o.carried === true || o.prune === undefined) continue;
    const a = byKey.get(`${o.batchIndex}|${o.mutant.mutantId}`);
    if (a === undefined) continue;
    const next: SessionOutcome = { ...o, prune: { ...o.prune, audit: a } };
    replaceOutcome(outcomes, i, next, scoredSeq, pruned);
  }
}

/**
 * PR-671 §5: after a `prune-audit-mismatch`, every outcome a `mutant-scored` with `pruneMarker.prunedSurvivor` made, and
 * still `survived`, is `error` / `prune-unchecked` with the FIRST mismatch's note (the store's `markPruneUnchecked`).
 * Runs BEFORE the invalidation and window passes, which override it (spec r8), so event order does not matter.
 */
export function applyPruneUnchecked(
  outcomes: SessionOutcome[],
  pruned: WeakSet<SessionOutcome>,
  note: string | undefined,
  scoredSeq: WeakMap<SessionOutcome, number>,
): void {
  if (note === undefined) return;
  for (let i = 0; i < outcomes.length; i++) {
    const o = outcomes[i];
    if (o === undefined || !pruned.has(o) || o.verdict !== "survived") continue;
    const next: SessionOutcome = {
      mutant: o.mutant,
      verdict: "error",
      batchIndex: o.batchIndex,
      failureNote: note,
      cause: "prune-unchecked",
      ...(o.prune !== undefined ? { prune: o.prune } : {}), // §9: what was dropped is why it is unchecked
    };
    // Review 3d B1: the window pass finds its rows by this map, so the new object keeps the old one's seq.
    replaceOutcome(outcomes, i, next, scoredSeq);
  }
}

/**
 * Every outcome of an invalidated batch (a lost lease, an unattested artifact) becomes `error` with the
 * invalidation's reason, under `keepsOver`. R1358: the replaced outcome keeps its seq, so the window pass after
 * this one still finds it, and skips it on purpose (the lost batch wins), rather than missing it by accident.
 */
export function applyBatchInvalidations(
  outcomes: SessionOutcome[],
  invalidations: readonly BatchInvalidation[],
  scoredSeq?: WeakMap<SessionOutcome, number>,
): void {
  for (const inv of invalidations) {
    for (let i = 0; i < outcomes.length; i++) {
      const o = outcomes[i];
      if (o === undefined || o.batchIndex !== inv.batchIndex) continue;
      if (keepsOver(o)) continue;
      const next: SessionOutcome = {
        mutant: o.mutant,
        verdict: "error",
        batchIndex: o.batchIndex,
        ...noteAfter(o, inv.reason), // R1374/R1376: a cause-less error keeps its own note, as in the store
        // PR-671 §9: how the walk ran is a fact of the walk (R1289 item 6 counts an all-unattested batch's E0 walks).
        ...(o.prune !== undefined ? { prune: o.prune } : {}),
      };
      replaceOutcome(outcomes, i, next, scoredSeq);
    }
  }
}

interface DegradedWindow {
  readonly afterSeq: number;
  readonly reason: string;
}

/**
 * R1365: whether an outcome scored at `seq` (its `mutant-scored` event's) is inside a degraded window starting after
 * `afterSeq`. The ONE membership rule: `applyDegradedWindows` rewrites by it, and `rowsInTierWindow` counts by it.
 */
export const inDegradedWindow = (seq: number | undefined, afterSeq: number): boolean =>
  seq !== undefined && seq > afterSeq;

/**
 * R1365: the tier-slowdown banner's "N row(s) in the window": the outcomes inside the window that read `error`, by
 * `inDegradedWindow`, whatever their note (a lost batch's, a cause-less error's own, or the window's). Counting by the
 * note undercounted both. A known survivor in the window is not error and is not counted.
 */
export function rowsInTierWindow(
  outcomes: readonly SessionOutcome[],
  scoredSeq: WeakMap<SessionOutcome, number>,
  afterSeq: number,
): number {
  return outcomes.filter(
    (o) => o.verdict === "error" && inDegradedWindow(scoredSeq.get(o), afterSeq),
  ).length;
}

/**
 * R1227: every outcome a `mutant-scored` event with a `seq` after the window's `afterSeq` made
 * becomes an `error` carrying the window's reason, under the rule `applyBatchInvalidations` has: an
 * error that already has a cause, and a known survivor, are kept. A kill scored before the window
 * stays a kill. The EARLIER window wins, like the store's (PR-466): the smallest `afterSeq`; on a tie the
 * renew note (one not beginning `TIER_SLOWDOWN_REASON_PREFIX`) wins, else the first.
 *
 * R1358: an outcome of an invalidated batch is left as `applyBatchInvalidations` made it: the lost batch's note
 * wins over the window's, as in the store (`invalidateBatch` overwrites a window-noted row; `markDegradedWindow`
 * skips an `error`). It is the narrower, more specific claim (this batch, this cause), and both are `error`, so no
 * verdict or score moves. (A stopped run's `--resume` read can still show the window's note: see `invalidateBatch`.)
 */
export function applyDegradedWindows(
  outcomes: SessionOutcome[],
  scoredSeq: WeakMap<SessionOutcome, number>,
  windows: readonly DegradedWindow[],
  invalidations: readonly BatchInvalidation[] = [],
): void {
  const invalidated = new Set(invalidations.map((v) => v.batchIndex));
  let w: DegradedWindow | undefined;
  for (const c of windows) {
    if (
      w === undefined ||
      c.afterSeq < w.afterSeq ||
      (c.afterSeq === w.afterSeq &&
        w.reason.startsWith(TIER_SLOWDOWN_REASON_PREFIX) &&
        !c.reason.startsWith(TIER_SLOWDOWN_REASON_PREFIX))
    ) {
      w = c;
    }
  }
  if (w === undefined) return;
  for (let i = 0; i < outcomes.length; i++) {
    const o = outcomes[i];
    if (o === undefined) continue;
    const seq = scoredSeq.get(o);
    if (!inDegradedWindow(seq, w.afterSeq)) continue;
    if (keepsOver(o) || invalidated.has(o.batchIndex)) continue;
    const next: SessionOutcome = {
      mutant: o.mutant,
      verdict: "error",
      batchIndex: o.batchIndex,
      ...noteAfter(o, w.reason), // R1376: a cause-less error keeps its own note, as in the store
      ...(o.prune !== undefined ? { prune: o.prune } : {}), // PR-671 §9: a fact of the walk
    };
    // R1365: the replaced outcome keeps its seq, as `applyBatchInvalidations`' does, so `rowsInTierWindow` finds it.
    replaceOutcome(outcomes, i, next, scoredSeq);
  }
}

/**
 * R272: one record per qualified name (`Codeunit.method`, the shape `qualifiedTestName` and
 * `coveringTests` use), sorted by `compareCodeUnits`. Two `#if` arms can declare one name (R403):
 * then a location is given only where every ref agrees, and `lineAmbiguous` says why it is not.
 * Agreement is decided over the test's IDENTITY (`codeunitId::method`, case-insensitive like AL),
 * so arms spelling one method `Foo` and `FOO` are one test at two places; each spelling keeps its
 * own row, since that is the name `coveringTests` uses.
 */
export function testMethodsOf(
  refs: readonly TestMethodRef[],
  durations: ReadonlyMap<string, readonly number[]>,
  flagged: ReadonlySet<string> = new Set(),
  flaggedUnknown: ReadonlySet<string> = new Set(),
): TestMethodRecord[] {
  const identityOf = (r: TestMethodRef) => `${r.codeunitId}::${r.method.toLowerCase()}`;
  const byName = new Map<string, TestMethodRef[]>();
  const byIdentity = new Map<string, TestMethodRef[]>();
  for (const r of refs) {
    const name = `${r.codeunitName}.${r.method}`;
    byName.set(name, [...(byName.get(name) ?? []), r]);
    byIdentity.set(identityOf(r), [...(byIdentity.get(identityOf(r)) ?? []), r]);
  }
  return [...byName]
    .sort(([a], [b]) => compareCodeUnits(a, b))
    .map(([name, own]) => {
      const same = [...new Set(own.flatMap((r) => byIdentity.get(identityOf(r)) ?? []))];
      const files = new Set(same.map((r) => r.file));
      const places = new Set(same.map((r) => `${r.file ?? ""}\0${r.line ?? ""}`));
      const [first] = same;
      const file = files.size === 1 ? first?.file : undefined;
      const line = places.size === 1 ? first?.line : undefined;
      // The smallest of this session's measurements (one per batch): the least warm-up noise.
      const measured = durations.get(name) ?? [];
      const ms = measured.length > 0 ? Math.min(...measured) : undefined;
      return {
        name,
        ...(file !== undefined ? { file } : {}),
        ...(line !== undefined ? { line } : {}),
        ...(places.size > 1 ? { lineAmbiguous: true as const } : {}),
        ...(ms !== undefined ? { baselineDurationMs: ms } : {}),
        ...(flagged.has(name) ? { baselineFlagged: true as const } : {}),
        ...(flaggedUnknown.has(name) && !flagged.has(name)
          ? { baselineFlaggedUnknown: true as const }
          : {}),
      };
    });
}

/** R658: the producer writes `stoppedBudgetMs` with every stopped test, so a stream without it
 *  is corrupt. */
function requireStoppedBudget(ms: number | undefined): number {
  if (ms === undefined) {
    throw new Error(
      "foldEvents: a baseline-batch-finished verdict is classified baseline-test-stopped, but no event carries stoppedBudgetMs (R658). The producer writes both.",
    );
  }
  return ms;
}

/**
 * R1431: a rechecked row's `coveredByStart`, always a subset of its final `coveringTests`: the main pass decides for
 * the tests it had, the nested row for the tests the recheck added. Empty: no field.
 */
function recheckedByStart(
  prior: Pick<SessionOutcome, "coveringTests" | "coveredByStart">,
  coveringTests: readonly string[],
  nested: readonly string[] | undefined,
): { coveredByStart?: readonly string[] } {
  const byStart = coveringTests.filter((t) => {
    const from = prior.coveringTests?.includes(t) === true ? prior.coveredByStart : nested;
    return from?.includes(t) === true;
  });
  return byStart.length > 0 ? { coveredByStart: byStart } : {};
}

export function foldEvents(statics: FoldStatics, events: readonly RunEvent[]): FoldedReport {
  let sawMutationSetGenerated = false;
  let sawBaselineBatchFinished = false;
  let sawQuarantined = false;
  let sawSessionFinished = false;

  let totalFiles = 0;
  let plannedMutants = 0;
  let notInstrumentedFiles: readonly NotInstrumentedFile[] = [];
  let refusedFiles: readonly RefusedExcludedFile[] = [];
  let hangRefusedFiles: readonly HangRefusedFile[] = [];
  let declarativeSiteFiles: readonly DeclarativeSiteFile[] = [];
  let preprocExcludedFiles: readonly PreprocExcludedFile[] = [];
  let excludedByOnly = 0;
  let excludedByExclude = 0;
  let excludedByOperator = 0;
  let excludedByLines = 0;
  let excludedByConfirm = 0;
  let numbering: FoldedNumbering | undefined;
  let sourceSha256: string | undefined;
  let testSourceSha256: string | undefined;
  let otherFiles: OtherFiles | undefined;
  let lethal: LethalBuild | undefined;
  let dependencyPackages: DependencyPackages | undefined;
  let baselineCrossChecks: readonly BaselineCrossCheck[] | undefined;
  let bcBuild: string | undefined; // PR-559
  let controlVersion: string | undefined;
  let testAlSetSha256: string | undefined;
  let publishedTestAlSetSha256: string | undefined;
  // PR-556: the hybrid gate's decisions (`hybrid-batch-gated`).
  let hybridTests: readonly string[] | undefined;
  let hybridConfiguration: HybridRecord["configuration"];
  const hybridDecisions: HybridBatchDecision[] = [];
  let changedPlanned: Extract<RunEvent, { type: "changed-tests-planned" }> | undefined;
  const changedChecks: Array<Extract<RunEvent, { type: "changed-tests-checked" }>> = [];
  const changedAnswers: Array<Extract<RunEvent, { type: "changed-tests-answer" }>> = [];
  let buildChanged = false;
  let v3Settings: Readonly<Record<string, string | boolean>> | undefined;
  let dependencyReportSources: readonly DependencyReportSourceRecord[] | undefined;
  let dependencySourceSha256: string | undefined;

  // AND across every baseline verdict across every `baseline-batch-finished` event — mirrors
  // `orchestrator.ts`'s `baselineGreenOverall`, which starts true and is never reset once false.
  let baselineGreen = true;
  const unsupportedTests = new Set<string>();
  // PR-556 (R1279): `baselinePassed` = passed (with a known R907 flag state) in EVERY baseline batch it ran in.
  const passedTests = new Set<string>();
  const notPassedTests = new Set<string>();
  const staleTestApp = new Set<string>();
  const permissionsRefusedTests = new Set<string>();
  const testPageUnsupportedTests = new Set<string>();
  const requestPageTests = new Set<string>();
  const testPageRefusedTests = new Set<string>();
  const stalePartRefusedTests = new Set<string>();
  // PR-36: keyed by test, so an event seen twice (a resumed session) counts each test once
  const restrictiveDefaultTests = new Map<
    string,
    { test: string; tier: "firm" | "uncertain-write" | "uncertain-read"; firstAccess: string }
  >();
  // PR-307: the event is emitted once per session; the last one wins
  let sessionKindSensitive: FoldedReport["sessionKindSensitive"];
  const baselineStoppedTests = new Set<string>();
  const v3NotRunTests = new Set<string>(); // PR-381
  const v3Refused = new Set<string>(); // R1530
  const v3RefusedWithoutReach = new Set<string>(); // R1530
  const v3NotTriedAlone = new Set<string>(); // R1530
  let refusedNotSaid = false; // R1530: a refused row of an older stream
  const v3NotRunMessages = new Map<string, string[]>(); // R1461: every not-run row's text, per test
  const bcdevNotRunTests = new Set<string>(); // PR-387
  const baselineEvents: Extract<RunEvent, { type: "baseline-batch-finished" }>[] = []; // R1583
  const unjudgedEvents: UnjudgedTestsEvent[] = []; // R1583
  let stoppedBudgetMs: number | undefined;
  // R1131: the first batch's baseline start WorkDate (ponytail: a later batch on another date, after midnight,
  // is not recorded here; its rows carry `workdate-changed` only if a batch's own answers moved).
  let baselineWorkDate: string | undefined;
  const runnerDisagreementTests = new Set<string>();
  let testBuildSymbols: readonly string[] = [];
  let excludedTests: readonly ExcludedTestRecord[] = [];
  const baselineWarmUps: BaselineWarmUpRecord[] = [];
  // PR-595 (R1298): `resume-baseline-drift`, merged over batches.
  const driftTests: ResumeBaselineDrift["tests"][number][] = [];
  const driftMutants = new Set<string>();
  const driftCoverageUnknown = new Set<string>();
  const driftUnknownRuns = new Set<number>();
  let driftChainCut = false;
  let sawDrift = false;
  let unverifiedTestFiles: readonly string[] = [];

  let baselineTests: readonly { readonly codeunitName: string; readonly file?: string }[] = [];
  // R272: the discovered refs, and each test's measured baseline durations this session.
  let discoveredTests: readonly TestMethodRef[] | undefined;
  const baselineDurations = new Map<string, number[]>();
  // R907: tests whose baseline pass al-runner flagged, in a completed batch of this session.
  const baselineFlaggedTests = new Set<string>();
  // R949: passes a serve daemon answered: flagged unknown.
  const baselineFlaggedUnknownTests = new Set<string>();
  let nearestDotnet: NearestDotnetNote | undefined; // R1590

  // How many times this run entered the deploy phase — one per batch loop iteration, emitted
  // unconditionally before that batch's deploy attempt (including a failed one), so it counts
  // batches ATTEMPTED. Matches `artifacts.length` (batches PLANNED) in the ordinary case; the one
  // divergence is a session that latches unsafe mid-run and never reaches a later planned batch's
  // deploy phase at all — there is no event naming the total planned count independent of attempting
  // it, so this is the closest learnable fact and is used deliberately rather than threaded as a
  // fifth static.
  let deployPhaseEntries = 0;
  // How many batches actually PUBLISHED successfully — see the mandatory-baseline-evidence check
  // below. Baseline runs immediately after a successful publish, unconditionally, so if this stays
  // 0, baseline never got a chance: either there was nothing to publish at all (zero mutable sites —
  // `planArtifacts` returns `[]`, so a `batch-published` event is structurally impossible, not just
  // absent) or every planned batch's deploy failed (environmental, or every bisection subset still
  // failing). Both are real, existing, successfully-COMPLETED session shapes
  // (`orchestrator.test.ts`'s "no mutable sites" test and its bisection/deploy-failure suite) — this
  // one signal covers both, so no separate "were there any instrumentable files" check is needed.
  let batchPublishedCount = 0;

  let generateMutationSetMs = 0;
  let deployMs = 0;
  let baselineMs = 0;
  let totalMs = 0;

  // Summed from `coverage-split` events with no presence check of its own — see this file's own
  // doc comment for why that is scoped out of the three-event mandatory guarantee. `orchestrator.ts`
  // emits one `coverage-split` per batch whenever `caps.coverage !== "none"`; if that assumption
  // were ever violated (a batch running coverage-mode filtering but never emitting the event), this
  // accumulator would silently under-report rather than throw — the same trust model
  // `deployMs`/`baselineMs`/`generateMutationSetMs` above also rely on for their own `phase-left`
  // sums. Flagged (Fix round 1, Important, minors) rather than closed: doing so needs a THIRD
  // signal (was `caps.coverage` ever non-"none" for a published batch) with the same shape as the
  // `instrumentableFiles`/`batchPublishedCount` reasoning above, and is deferred rather than adding
  // scope to this task without a concrete failure it is known to prevent.
  let untargetedTriggerCount = 0;
  let groupedCalls = 0;
  // R231: qualified by the event's batch here, because ids restart per batch. A Set of bare codes
  // collapsed two batches' `M0001` into one entry while `unplaceableCount` counted both.
  const unplaceableMutants: { batchIndex: number; mutantCode: string }[] = [];
  // C02-02: every batchIndex `batch-published` has named, to catch a duplicate publish of the
  // same batch regardless of whether either carried an identity: checked first, before the
  // identity fields are even looked at. `artifactsByBatch` holds only the entries that DID carry
  // one, keyed by batchIndex so the order events arrive in cannot matter.
  const publishedBatchIndexes = new Set<number>();
  const artifactsByBatch = new Map<number, BatchArtifact>();
  /** R106: whether any `coverage-split` arrived, and whether one was ever OWED — see the check at
   *  the end of the fold for why the second half cannot simply be "a batch published". */
  let sawCoverageSplit = false;
  let sawGreenBaselineBatch = false;
  /** R955: the green batches, and the last batch whose baseline finished (the one a budget stop cut short). */
  const greenBatchIndexes: number[] = [];
  let lastBaselineBatchIndex: number | undefined;

  let quarantinedReason: string | undefined;
  let timeBudget:
    | {
        budgetSeconds: number;
        unscheduledCount: number;
        batchesNotStarted: number;
        baselineStopped?: { testsRun: number; testsTotal: number; inAutoRebaseline?: true };
        stoppedBySignal?: true;
        stoppedByMemory?: { usedBytes: number; boundBytes: number; source: string };
        stoppedByDaemonChurn?: DaemonChurnStop;
        stoppedByTierSlowdown?: {
          median: number;
          rows: number;
          spanMs: number;
          psi: number;
          afterMutantId: number;
          afterSeq: number;
          droppedSuspended?: number;
          droppedSleepUnknown?: number;
        };
        afterMainPass?: true;
      }
    | undefined;
  let tierSlowdownWouldStop: TierSlowdownWouldStop | undefined;
  let permissionCanary: PermissionCanaryResult | undefined;
  let isolationRows: IsolationChoiceRow[] | undefined;
  let shapedRecheck: ShapedRecheckSummary | undefined;
  let shapedKills = 0;
  let resumeFromRunId: number | undefined;
  let resumePriorBcBuild: string | undefined; // PR-559
  let resumePriorControlVersion: string | undefined;

  // PR-247: `test-costs` totals per test, the scored mutants' covering/killing facts, and the session
  // (stream-started runId) each `test-costs` and each carried verdict belongs to.
  const testCostEntries: TestCostEntry[] = [];
  let sawTestCosts = false;
  let currentRunId: number | undefined;
  const runIdsWithTestCosts = new Set<number>();
  type CarriedEvent = Extract<RunEvent, { type: "mutant-carried" }>;
  const carriedRows: CarriedEvent[] = [];
  /** R1505: of those, the ones the shaped recheck killed: this run's rows now, but their earlier test time is still not here. */
  const carriedThenKilled = new Set<CarriedEvent>();
  const outcomes: SessionOutcome[] = [];
  const invalidations: BatchInvalidation[] = [];
  const degradedWindows: DegradedWindow[] = [];
  const scoredSeq = new WeakMap<SessionOutcome, number>();
  const prunedSurvivors = new WeakSet<SessionOutcome>(); // PR-671 §5
  // PR-671 §9: the run's prune rows, and each scored outcome by (batch, mutant code) for its batch-end audit.
  type FoldedPrune = NonNullable<FoldedReport["prune"]>;
  const pruneQualification: FoldedPrune["qualification"][number][] = [];
  const pruneAudits: FoldedPrune["audits"][number][] = [];
  let sawPrune = false;
  let pruneUnchecked: string | undefined;
  let strandedSkipCount = 0;

  for (const e of events) {
    switch (e.type) {
      case "mutation-set-generated":
        sawMutationSetGenerated = true;
        plannedMutants = e.deployedCount;
        totalFiles = e.totalFiles;
        notInstrumentedFiles = e.notInstrumentedFiles;
        refusedFiles = e.refusedFiles ?? [];
        hangRefusedFiles = e.hangRefusedFiles ?? [];
        declarativeSiteFiles = e.declarativeSiteFiles;
        preprocExcludedFiles = e.preprocExcludedFiles ?? [];
        excludedByOnly = e.excludedByOnly;
        excludedByExclude = e.excludedByExclude;
        excludedByOperator = e.excludedByOperator;
        excludedByLines = e.excludedByLines ?? 0;
        excludedByConfirm = e.excludedByConfirm ?? 0;
        sourceSha256 = e.sourceSha256;
        testSourceSha256 = e.testSourceSha256;
        bcBuild = e.bcBuild;
        controlVersion = e.controlVersion;
        testAlSetSha256 = e.testAlSetSha256;
        publishedTestAlSetSha256 = e.publishedTestAlSetSha256;
        v3Settings = e.v3Settings;
        // R565: written together by the producer, so a stream with only one is corrupt.
        if ((e.dependencyReportSources === undefined) !== (e.dependencySourceSha256 === undefined))
          throw new Error(
            "foldEvents: mutation-set-generated carries only one of dependencyReportSources and dependencySourceSha256 (R565). The producer writes both or neither.",
          );
        dependencyReportSources = e.dependencyReportSources;
        dependencySourceSha256 = e.dependencySourceSha256;
        {
          // R443: written together by the producer, so a stream with only some is corrupt.
          const { numberingDigest, twinSites, carryHidden } = e;
          if (
            numberingDigest !== undefined &&
            twinSites !== undefined &&
            carryHidden !== undefined
          ) {
            numbering = { numberingDigest, twinSites, carryHidden };
          } else if (
            numberingDigest !== undefined ||
            twinSites !== undefined ||
            carryHidden !== undefined
          ) {
            throw new Error(
              "foldEvents: mutation-set-generated carries only some of numberingDigest, twinSites and carryHidden (R443). The producer writes all three or none.",
            );
          }
        }
        break;
      case "unjudged-tests":
        unjudgedEvents.push(e);
        break;
      case "nearest-dotnet":
        nearestDotnet = mergeNearestDotnet(nearestDotnet, e);
        break;
      case "baseline-batch-finished":
        baselineEvents.push(e);
        sawBaselineBatchFinished = true;
        if (e.stoppedBudgetMs !== undefined) stoppedBudgetMs = e.stoppedBudgetMs;
        baselineWorkDate ??= e.workDate;
        // R106: a batch with at least one GREEN test is a batch that reaches the coverage filter.
        // A batch whose baseline is entirely red does not — `runSession` records every mutant
        // "no green baseline tests" and `continue`s BEFORE step 5 — so it owes no `coverage-split`
        // and must not be counted as evidence that one is missing.
        lastBaselineBatchIndex = e.batchIndex;
        if (e.verdicts.some((v) => v.outcome === "pass")) {
          sawGreenBaselineBatch = true;
          greenBatchIndexes.push(e.batchIndex);
        }
        for (const v of e.verdicts) {
          if (v.outcome !== "pass") baselineGreen = false;
          // Task 6 (spec §9): "did not pass at baseline" — fail/error only, the SAME predicate
          // `didNotPassAtBaseline` (orchestrator.ts) applies; deadline-exceeded/timeout are
          // infra/timing, not a test-type verdict, and skip/pass are legitimate.
          if (v.outcome === "fail" || v.outcome === "error") unsupportedTests.add(v.name);
          // PR-556: a pass whose flag state is unknown (R949) is not a known pass (spec amendment 2 item 1).
          if (v.outcome === "pass" && v.flaggedUnknown !== true) passedTests.add(v.name);
          else notPassedTests.add(v.name);
          // Classification is orthogonal to outcome (events.ts's own doc comment: computed over
          // ALL baseline verdicts, not just the non-passing ones) — read independently here.
          if (v.classification.includes("stale-test-app")) staleTestApp.add(v.name);
          if (v.classification.includes("tests-permission-refused")) {
            permissionsRefusedTests.add(v.name);
          }
          if (v.classification.includes("tests-testpage-unsupported")) {
            testPageUnsupportedTests.add(v.name);
            // The orchestrator's precedence (describeTestPageRefusal): the Windows TestPage text wins.
            if (
              describeTestPageUnsupported(v.failureMessage) === undefined &&
              describeRequestPageRefusal(v.failureMessage) !== undefined
            ) {
              requestPageTests.add(v.name);
            }
          }
          if (v.classification.includes("tests-testpage-refused")) {
            testPageRefusedTests.add(v.name);
          }
          if (v.classification.includes("tests-stale-part-refused")) {
            stalePartRefusedTests.add(v.name);
          }
          if (v.classification.includes("baseline-test-stopped")) baselineStoppedTests.add(v.name);
          // PR-381: refused (v3's NotRun text), timed out, or stopped. A fail or an error of the
          // test's own is not here: it is red on BC too.
          // A stopped test is `timeout` (`stoppedByUs`), so its classification needs no branch here.
          if (isNotRunBaselineRow(v)) {
            v3NotRunTests.add(v.name);
            v3NotRunMessages.set(v.name, [
              ...(v3NotRunMessages.get(v.name) ?? []),
              v.failureMessage ?? "",
            ]);
          }
          if (v.refused !== undefined) {
            v3Refused.add(v.name);
            if (v.refused === "unknown") v3RefusedWithoutReach.add(v.name);
            if (v.notTriedAlone === true) v3NotTriedAlone.add(v.name);
          } else if (v.failureMessage?.includes(V3_NOT_RUN_SUFFIX) === true) refusedNotSaid = true;
          if (isBcdevNotRunBaselineRow(v)) bcdevNotRunTests.add(v.name); // PR-387
          if (v.durationMs !== undefined) {
            baselineDurations.set(v.name, [...(baselineDurations.get(v.name) ?? []), v.durationMs]);
          }
          if (v.outcome === "pass" && v.flagged === true) baselineFlaggedTests.add(v.name); // R907
          if (v.outcome === "pass" && v.flaggedUnknown === true) {
            baselineFlaggedUnknownTests.add(v.name); // R949
          }
        }
        break;
      case "quarantined":
        sawQuarantined = true;
        quarantinedReason = e.reason;
        break;
      case "time-budget-reached":
        timeBudget = {
          budgetSeconds: e.budgetSeconds,
          unscheduledCount: e.unscheduledCount,
          batchesNotStarted: e.batchesNotStarted,
          ...(e.baselineStopped !== undefined ? { baselineStopped: e.baselineStopped } : {}),
          ...(e.stoppedBySignal === true ? { stoppedBySignal: true as const } : {}),
          ...(e.stoppedByMemory !== undefined ? { stoppedByMemory: e.stoppedByMemory } : {}),
          ...(e.stoppedByDaemonChurn !== undefined
            ? { stoppedByDaemonChurn: e.stoppedByDaemonChurn }
            : {}),
          ...(e.stoppedByTierSlowdown !== undefined
            ? { stoppedByTierSlowdown: e.stoppedByTierSlowdown }
            : {}),
          ...(e.afterMainPass === true ? { afterMainPass: true as const } : {}),
        };
        break;
      case "session-finished":
        sawSessionFinished = true;
        totalMs = e.elapsedMs;
        otherFiles = e.otherFiles;
        lethal = e.lethal;
        dependencyPackages = e.dependencyPackages;
        baselineCrossChecks = e.baselineCrossChecks;
        break;
      case "tests-testpage-refused":
        // R-236c: the session's scan. The Set means a baseline row naming the same test adds
        // nothing, so a test is counted once whether or not a baseline ran.
        for (const t of e.tests) testPageRefusedTests.add(t);
        // A refused test does not pass, so the baseline is not green, also on a resume whose
        // every batch carries and so runs no baseline (run 002, review r1 #3).
        if (e.tests.length > 0) baselineGreen = false;
        break;
      case "tests-stale-part-refused":
        // R1486: the session's scan, as `tests-testpage-refused` above.
        for (const t of e.tests) stalePartRefusedTests.add(t);
        if (e.tests.length > 0) baselineGreen = false;
        break;
      case "tests-restrictive-default-at-risk":
        // PR-36 (R1048): a label only. The baseline and every verdict stay as al-runner gave them.
        for (const t of e.tests) restrictiveDefaultTests.set(t.test, { ...t });
        break;
      case "tests-session-kind-sensitive":
        // PR-307 (R1168): a label only; no verdict reads it.
        sessionKindSensitive = {
          tests: e.tests.map((t) => ({ ...t })),
          backendSessionKind: e.backendSessionKind,
          ciSessionKind: e.ciSessionKind,
        };
        break;
      case "tests-discovered":
        discoveredTests = e.tests;
        baselineTests = e.tests.map((t) => ({
          codeunitName: t.codeunitName,
          ...(t.file !== undefined ? { file: t.file } : {}),
        }));
        // R403 phase C: absent on a stream written before it, and on a session with nothing to say.
        testBuildSymbols = e.testBuildSymbols ?? [];
        excludedTests = e.excludedTests ?? [];
        unverifiedTestFiles = e.unverifiedTestFiles ?? [];
        break;
      case "baseline-warm-up":
        // PR-583 (R1292): listed only; nothing that scores reads it.
        baselineWarmUps.push({
          batchIndex: e.batchIndex,
          test: e.test,
          outcome: e.outcome,
          durationMs: e.durationMs,
          ...(e.failureMessage !== undefined ? { failureMessage: e.failureMessage } : {}),
          ...(e.stopped === true ? { stopped: true as const } : {}),
          ...(e.stoppedByUs === true ? { stoppedByUs: true as const } : {}),
        });
        break;
      case "phase-entered":
        if (e.phase === "deploy") deployPhaseEntries += 1;
        break;
      case "batch-published": {
        batchPublishedCount += 1;
        if (publishedBatchIndexes.has(e.batchIndex)) {
          throw new Error(
            `foldEvents: batch ${e.batchIndex} published twice: a batchIndex must appear in at most one batch-published event per run.`,
          );
        }
        publishedBatchIndexes.add(e.batchIndex);
        const { artifactId, sha256, appVersion } = e;
        if ((artifactId === undefined) !== (sha256 === undefined)) {
          throw new Error(
            `foldEvents: batch-published for batch ${e.batchIndex} carries artifactId without sha256 (or the reverse): the backend must report both or neither.`,
          );
        }
        if (artifactId !== undefined && sha256 !== undefined) {
          if (appVersion === undefined) {
            throw new Error(
              `foldEvents: batch-published for batch ${e.batchIndex} carries an artifact identity with no appVersion: an artifact identity is not complete without it.`,
            );
          }
          artifactsByBatch.set(e.batchIndex, {
            batchIndex: e.batchIndex,
            artifactId,
            sha256,
            appVersion,
          });
        }
        break;
      }
      case "phase-left":
        // Per-batch phases (`deploy`, `baseline`) fire once per batch and SUM; `generate` fires
        // once for the whole session — see `SessionReport.timings`'s own doc comment on why a
        // single total cannot be extrapolated across these three.
        if (e.phase === "generate") generateMutationSetMs += e.elapsedMs;
        else if (e.phase === "deploy") deployMs += e.elapsedMs;
        else if (e.phase === "baseline") baselineMs += e.elapsedMs;
        break;
      case "changed-tests-planned":
        changedPlanned = e;
        break;
      case "changed-tests-checked":
        changedChecks.push(e);
        break;
      case "changed-tests-answer":
        changedAnswers.push(e);
        break;
      case "warning":
        // `checkBuildInputs` (orchestrator.ts) is the only one that says so, at each batch's build and at the end.
        if (e.code === "build-inputs-changed-during-run") buildChanged = true;
        break;
      case "hybrid-batch-gated": {
        // PR-556: one test table for the whole run (every batch carries v3's same list); a change is a broken producer.
        if (hybridTests !== undefined && JSON.stringify(hybridTests) !== JSON.stringify(e.tests)) {
          throw new Error(
            "foldEvents: hybrid-batch-gated carried two different test tables (PR-556)",
          );
        }
        hybridTests = e.tests;
        for (const d of e.decisions) hybridDecisions.push({ batchIndex: e.batchIndex, ...d });
        break;
      }
      case "hybrid-configured":
        // PR-558: the configuration and the test table, recorded before any batch (so an all-red run has both).
        if (hybridTests !== undefined && JSON.stringify(hybridTests) !== JSON.stringify(e.tests)) {
          throw new Error("foldEvents: hybrid-configured carried another test table (PR-558)");
        }
        hybridConfiguration = e.configuration;
        hybridTests = e.tests;
        break;
      case "coverage-split":
        sawCoverageSplit = true;
        untargetedTriggerCount += e.untargetedTriggerCount;
        for (const mutantCode of e.unplaceableMutants ?? []) {
          unplaceableMutants.push({ batchIndex: e.batchIndex, mutantCode });
        }
        break;
      case "permission-canary":
        permissionCanary = e.result;
        break;
      case "baseline-isolation-chosen":
        // Once per session; a second event (none is emitted) would add its rows, never drop any.
        isolationRows = [...(isolationRows ?? []), ...e.codeunits];
        break;
      case "group-call":
        groupedCalls += 1;
        break;
      case "resume-resolved":
        resumeFromRunId = e.fromRunId;
        resumePriorBcBuild = e.priorBcBuild; // PR-559
        resumePriorControlVersion = e.priorControlVersion;
        break;
      case "resume-baseline-drift":
        sawDrift = true;
        for (const t of e.tests) driftTests.push({ batchIndex: e.batchIndex, ...t });
        for (const m of e.mutants) driftMutants.add(m);
        for (const t of e.coverageUnknown) driftCoverageUnknown.add(t);
        for (const r of e.unknownRuns) driftUnknownRuns.add(r);
        if (e.chainCut) driftChainCut = true;
        break;
      case "stream-started":
        currentRunId = e.runId;
        break;
      case "test-costs":
        sawTestCosts = true;
        if (currentRunId !== undefined) runIdsWithTestCosts.add(currentRunId);
        for (const t of e.tests) testCostEntries.push(t);
        break;
      case "mutant-scored":
        outcomes.push({
          mutant: e.mutant,
          verdict: e.verdict,
          batchIndex: e.batchIndex,
          durationMs: e.durationMs,
          ...(e.costMs !== undefined ? { costMs: e.costMs } : {}), // PR-599
          ...(e.prune !== undefined ? { prune: e.prune } : {}), // PR-671 §9
          coveringTests: e.coveringTests,
          ...(e.coverageAttribution !== undefined
            ? { coverageAttribution: e.coverageAttribution }
            : {}),
          ...(e.coveredByStart !== undefined ? { coveredByStart: e.coveredByStart } : {}),
          ...(e.ranNothing === true ? { ranNothing: true as const } : {}),
          ...(e.guardObserved !== undefined ? { guardObserved: e.guardObserved } : {}),
          ...(e.guardReached !== undefined ? { guardReached: e.guardReached } : {}),
          ...(e.reachedBy !== undefined ? { reachedBy: e.reachedBy } : {}),
          ...(e.killingTest !== undefined ? { killingTest: e.killingTest } : {}),
          ...(e.failureNote !== undefined ? { failureNote: e.failureNote } : {}),
          ...(e.killingTestFailure !== undefined
            ? { killingTestFailure: e.killingTestFailure }
            : {}),
          ...(e.killPosition !== undefined ? { killPosition: e.killPosition } : {}),
          ...(e.stopEvidence !== undefined ? { stopEvidence: e.stopEvidence } : {}),
          ...(e.killReproduced === true ? { killReproduced: true as const } : {}),
          ...(e.reproducedFailure !== undefined ? { reproducedFailure: e.reproducedFailure } : {}),
          ...(e.cause !== undefined ? { cause: e.cause } : {}),
          ...(e.runner !== undefined ? { runner: e.runner } : {}),
          ...(e.measuredIn !== undefined ? { measuredIn: e.measuredIn } : {}), // R1550
        });
        // R1227: which stream position scored it, for `degraded-window`.
        for (const pushed of outcomes.slice(-1)) {
          scoredSeq.set(pushed, e.seq);
          if (e.pruneMarker?.prunedSurvivor === true) prunedSurvivors.add(pushed);
        }
        if (e.runnerDisagreementTest !== undefined) {
          runnerDisagreementTests.add(e.runnerDisagreementTest);
        }
        // R35: the OTHER source of a permissions refusal, alongside `baseline-batch-finished`'s
        // classification — a refusal found at KILL-CONFIRMATION time rather than at baseline. Both
        // feed the SAME `permissionsRefusedTests` set; a run can legitimately hit either or both.
        if (e.permissionRefusedTest !== undefined) {
          permissionsRefusedTests.add(e.permissionRefusedTest);
        }
        break;
      case "mutant-carried":
        carriedRows.push(e);
        outcomes.push({
          mutant: e.mutant,
          verdict: e.verdict,
          batchIndex: e.batchIndex,
          carried: true,
          // R54: NOT `durationMs` — this event has no such field (see the doc comment above), so
          // this run's own cost clock structurally cannot see it. `priorDurationMs` carries the
          // prior run's cost for DISPLAY only — see `SessionOutcome.priorDurationMs`.
          priorDurationMs: e.priorDurationMs,
          coveringTests: e.coveringTests,
          ...(e.coverageAttribution !== undefined
            ? { coverageAttribution: e.coverageAttribution }
            : {}),
          ...(e.coveredByStart !== undefined ? { coveredByStart: e.coveredByStart } : {}),
          ...(e.killingTest !== undefined ? { killingTest: e.killingTest } : {}),
          ...(e.failureNote !== undefined ? { failureNote: e.failureNote } : {}),
          ...(e.killingTestFailure !== undefined
            ? { killingTestFailure: e.killingTestFailure }
            : {}),
          ...(e.killPosition !== undefined ? { killPosition: e.killPosition } : {}),
          ...(e.stopEvidence !== undefined ? { stopEvidence: e.stopEvidence } : {}),
          ...(e.killReproduced === true ? { killReproduced: true as const } : {}),
          ...(e.reproducedFailure !== undefined ? { reproducedFailure: e.reproducedFailure } : {}),
          ...(e.runner !== undefined ? { runner: e.runner } : {}),
          // R1317: the carried reach and the run that measured it.
          ...(e.guardReached !== undefined ? { guardReached: e.guardReached } : {}),
          ...(e.reachedBy !== undefined ? { reachedBy: e.reachedBy } : {}),
          ...(e.reachMeasuredInRun !== undefined
            ? { reachMeasuredInRun: e.reachMeasuredInRun }
            : {}),
          ...(e.measuredIn !== undefined ? { measuredIn: e.measuredIn } : {}), // R1550
        });
        break;
      case "mutant-skipped-stranded":
        strandedSkipCount += 1;
        outcomes.push({
          mutant: e.mutant,
          verdict: "error",
          batchIndex: e.batchIndex,
          failureNote: e.note,
        });
        break;
      case "batch-invalidated":
        invalidations.push({ batchIndex: e.batchIndex, reason: e.reason });
        break;
      case "prune-qualification":
        sawPrune = true;
        for (const f of e.files) pruneQualification.push({ batchIndex: e.batchIndex, ...f });
        break;
      case "prune-audit":
        sawPrune = true;
        pruneAudits.push({ batchIndex: e.batchIndex, mutantId: e.mutantId, ...e.audit });
        break;
      case "prune-audit-mismatch":
        pruneUnchecked ??= pruneUncheckedNote(e);
        break;
      case "degraded-window":
        degradedWindows.push({ afterSeq: e.afterSeq, reason: e.reason });
        break;
      case "tier-slowdown-would-stop":
        // PR-466 (r5): the shadow monitor's one record. It moves no verdict, window or exit code.
        tierSlowdownWouldStop ??= {
          atMs: e.atMs,
          median: e.median,
          rows: e.rows,
          spanMs: e.spanMs,
          psi: e.psi,
          load1: e.load1,
          onsetMutantId: e.onsetMutantId,
          onsetSeq: e.onsetSeq,
          ...(e.droppedSuspended !== undefined ? { droppedSuspended: e.droppedSuspended } : {}),
          ...(e.droppedSleepUnknown !== undefined
            ? { droppedSleepUnknown: e.droppedSleepUnknown }
            : {}),
        };
        break;
      case "tier-slowdown-guarded":
        // PR-466 r5 amendment 1: an event only, never a report field: nothing to fold.
        break;
      case "recheck-baseline-finished":
        // PR-144: the recheck's own baseline. Deliberately read into NOTHING: the session's baseline
        // figures (`baselineGreen`, unsupported tests, timings) are the main pass's alone.
        break;
      case "mutant-rechecked": {
        // PR-144: the ONLY event that replaces an earlier row, by (batchIndex, mutantId). A row that is
        // not there, or is not a withheld kill, is a caller-contract violation, never a plausible default.
        const at = outcomes.findIndex(
          (o) => o.batchIndex === e.batchIndex && o.mutant.mutantId === e.mutant.mutantId,
        );
        const prior = at < 0 ? undefined : outcomes[at];
        if (
          prior === undefined ||
          withheldKillOf(prior.verdict, prior.cause, prior.failureNote) === undefined
        ) {
          throw new Error(
            `foldEvents: mutant-rechecked for ${e.mutant.mutantId} (batch ${e.batchIndex}) names no withheld-kill row of this session; refusing to replace another row (PR-144).`,
          );
        }
        if (e.recovery === undefined) {
          if (e.keptNote === undefined) {
            throw new Error(
              `foldEvents: mutant-rechecked for ${e.mutant.mutantId} carries neither a recovery nor a keptNote (PR-144).`,
            );
          }
          // After the whole old note, so it still ends with V3_NOT_RUN_SUFFIX where `withheldKillOf` looks.
          const kept: SessionOutcome = {
            ...prior,
            failureNote: `${prior.failureNote ?? ""} ${e.keptNote}`,
            durationMs: (prior.durationMs ?? 0) + e.durationMs,
          };
          replaceOutcome(outcomes, at, kept, scoredSeq, prunedSurvivors);
          break;
        }
        const r = e.recovery;
        const {
          cause: _cause,
          failureNote: _failureNote,
          killingTest: _killingTest,
          killingTestFailure: _killingTestFailure,
          killPosition: _killPosition,
          reproducedFailure: _reproducedFailure,
          stopEvidence: _stopEvidence,
          killingTestRef: _killingTestRef,
          coveredByStart: _coveredByStart,
          ...rest
        } = prior;
        const recovered: SessionOutcome = {
          ...rest,
          verdict: "killed",
          durationMs: (prior.durationMs ?? 0) + e.durationMs,
          coveringTests: r.coveringTests,
          ...recheckedByStart(prior, r.coveringTests, r.coveredByStart),
          killingTest: r.killingTest,
          killReproduced: true as const,
          ...(r.killingTestFailure !== undefined
            ? { killingTestFailure: r.killingTestFailure }
            : {}),
          ...(r.killPosition !== undefined ? { killPosition: r.killPosition } : {}),
          ...(r.reproducedFailure !== undefined ? { reproducedFailure: r.reproducedFailure } : {}),
          isolatedRecheck: r.isolatedRecheck,
        };
        replaceOutcome(outcomes, at, recovered, scoredSeq, prunedSurvivors);
        break;
      }
      case "mutant-shaped-rechecked": {
        // PR-537: replaces a SURVIVED row only, by (batchIndex, mutantId); any other row is a caller-contract violation.
        const at = outcomes.findIndex(
          (o) => o.batchIndex === e.batchIndex && o.mutant.mutantId === e.mutant.mutantId,
        );
        const prior = at < 0 ? undefined : outcomes[at];
        if (prior === undefined || prior.verdict !== "survived") {
          throw new Error(
            `foldEvents: mutant-shaped-rechecked for ${e.mutant.mutantId} (batch ${e.batchIndex}) names no survived row of this session; refusing to replace another row (PR-537).`,
          );
        }
        // The kills come before their one finished event, which counts them.
        if (shapedRecheck !== undefined)
          throw new Error(
            `foldEvents: mutant-shaped-rechecked for ${e.mutant.mutantId} after shaped-recheck-finished (PR-537).`,
          );
        shapedKills += 1;
        // The main-pass survivor's note is stale on a kill; the covering set keeps both passes' tests.
        const {
          cause: _cause,
          failureNote: _failureNote,
          killingTest: _killingTest,
          killingTestFailure: _killingTestFailure,
          killPosition: _killPosition,
          reproducedFailure: _reproducedFailure,
          stopEvidence: _stopEvidence,
          killingTestRef: _killingTestRef,
          coveredByStart: _coveredByStart,
          ranNothing: _ranNothing, // R1520: the recheck ran tests
          ...kept
        } = prior;
        let rest = kept;
        if (prior.carried === true) {
          // R1505: this run decided the verdict, so the row is no longer carried, and the earlier run's figures go.
          const {
            carried: _carried,
            priorDurationMs: _priorDurationMs,
            guardReached: _guardReached,
            reachedBy: _reachedBy,
            reachMeasuredInRun: _reachMeasuredInRun,
            measuredIn: _measuredIn,
            ...own
          } = kept;
          rest = own;
          const from = carriedRows.find(
            (r) => r.batchIndex === e.batchIndex && r.mutant.mutantId === e.mutant.mutantId,
          );
          if (from !== undefined) carriedThenKilled.add(from);
        }
        const coveringTests = [
          ...new Set([...(prior.coveringTests ?? []), ...e.coveringTests]),
        ].sort();
        const shaped: SessionOutcome = {
          ...rest,
          verdict: "killed",
          durationMs: (prior.durationMs ?? 0) + e.durationMs,
          coveringTests,
          ...recheckedByStart(prior, coveringTests, e.coveredByStart),
          killingTest: e.killingTest,
          killReproduced: true as const,
          ...(e.killingTestFailure !== undefined
            ? { killingTestFailure: e.killingTestFailure }
            : {}),
          ...(e.killPosition !== undefined ? { killPosition: e.killPosition } : {}),
          ...(e.reproducedFailure !== undefined ? { reproducedFailure: e.reproducedFailure } : {}),
          shapedRecheck: { shapedCodeunits: e.shapedCodeunits },
        };
        replaceOutcome(outcomes, at, shaped, scoredSeq, prunedSurvivors);
        break;
      }
      case "mutant-alone-rechecked": {
        // PR-538: marks the row its walk just recorded; it changes no field but the mark.
        const at = outcomes.findIndex(
          (o) => o.batchIndex === e.batchIndex && o.mutant.mutantId === e.mutant.mutantId,
        );
        const prior = at < 0 ? undefined : outcomes[at];
        if (prior === undefined || prior.aloneRecheck !== undefined) {
          throw new Error(
            `foldEvents: mutant-alone-rechecked for ${e.mutant.mutantId} (batch ${e.batchIndex}) names ${prior === undefined ? "no row of this session" : "a row already marked"} (PR-538).`,
          );
        }
        if (e.tests.length === 0) {
          throw new Error(
            `foldEvents: mutant-alone-rechecked for ${e.mutant.mutantId} names no test (PR-538).`,
          );
        }
        const alone: SessionOutcome = { ...prior, aloneRecheck: { tests: e.tests } };
        replaceOutcome(outcomes, at, alone, scoredSeq, prunedSurvivors);
        break;
      }
      case "shaped-recheck-finished": {
        // PR-537: once per session; a second one is a caller-contract violation, never merged.
        if (shapedRecheck !== undefined)
          throw new Error("foldEvents: a second shaped-recheck-finished event (PR-537).");
        if (e.killed !== shapedKills)
          throw new Error(
            `foldEvents: shaped-recheck-finished says ${e.killed} kill(s), the stream holds ${shapedKills} mutant-shaped-rechecked (PR-537).`,
          );
        shapedRecheck = {
          shapedCodeunits: e.shapedCodeunits,
          unparsed: e.unparsed,
          targets: e.targets,
          killed: e.killed,
          baselineTests: e.baselineTests,
          elapsedMs: e.elapsedMs,
          ...(e.skipped !== undefined ? { skipped: e.skipped } : {}),
          ...(e.onMethod !== undefined ? { onMethod: e.onMethod } : {}),
          ...(e.onMethodSurvivors !== undefined ? { onMethodSurvivors: e.onMethodSurvivors } : {}),
        };
        break;
      }
      default:
        break; // unknown event type — ignored, not fatal (forward compatibility, events.ts)
    }
  }

  if (!sawMutationSetGenerated) {
    throw new Error(
      "foldEvents: no mutation-set-generated event in this stream — a report cannot be built " +
        "without knowing what was generated (mutation-set-generated is mandatory).",
    );
  }
  // One escape besides `baseline-batch-finished`/`quarantined`: `batchPublishedCount === 0`.
  // Baseline runs immediately after a successful publish, unconditionally, so if no batch ever
  // published, baseline never got a chance to run and nothing ever latched unsafe either — a real,
  // successfully-COMPLETED session (`session-finished` still fires below), not a truncated stream.
  // Two real shapes collapse into this one check: a project with no mutable sites at all (
  // `planArtifacts` returns `[]`, so `batch-published` is structurally impossible to emit, not just
  // absent — `orchestrator.test.ts`'s "no mutable sites" test), and a project where every planned
  // batch's deploy failed (environmental, or a bisection that keeps reproducing regardless of
  // subset — the bisection/deploy-failure suite). An earlier version of this check ALSO required
  // `instrumentableFiles > 0` before treating a zero `batchPublishedCount` as suspicious; that
  // conjunct was redundant (zero instrumentable files already forces zero publishes, by
  // construction) and, worse, gave a hand-built event stream a way to claim `instrumentableFiles: 0`
  // while still emitting mutant events no real project with zero mutable sites could ever produce —
  // exactly the class of bug this task exists to close. Confirmed: dropping it changes nothing about
  // which real orchestrator scenarios pass (still 0 failures across the full suite).
  //
  // What must still throw: `batchPublishedCount > 0` (a batch WAS published) with neither
  // `baseline-batch-finished` nor `quarantined` — a published artifact's baseline outcome missing
  // from the stream is exactly the truncation this check exists to catch.
  if (!sawBaselineBatchFinished && !sawQuarantined && batchPublishedCount > 0) {
    throw new Error(
      "foldEvents: neither baseline-batch-finished nor quarantined arrived, and at least one batch " +
        "was published — the fold cannot tell whether that batch's baseline ran, or the session " +
        "quarantined before it could. One of the two is mandatory once a batch has published.",
    );
  }
  // R106. `untargetedTriggerCount` is summed from `coverage-split` events and used to be trusted
  // unconditionally — so a stream where those events were absent produced a plausible ZERO rather
  // than an error. That is the "absent tally read as a measured zero" shape the two checks above
  // exist to close, left open for this one field.
  //
  // The condition is NOT "a batch published", which is what the row proposing this assumed, and
  // getting that wrong would throw on real sessions. `runSession` emits `coverage-split` at step 5,
  // AFTER the step-4 early `continue` that fires when a batch has no green baseline test at all —
  // an all-red baseline is a legitimate, completed run (it records every mutant "no green baseline
  // tests") and it owes no split. So the debt is only incurred by a batch that actually had a green
  // test to filter on.
  //
  // `caps.coverage === "none"` owes nothing either: that branch gives every mutant every green test
  // by construction and never calls `coverageFilter`.
  // R955: a baseline the time budget stopped selects nothing, so THAT batch (the last one to finish a
  // baseline) owes no split; an earlier green batch still does.
  const owingGreenBatch = greenBatchIndexes.some(
    (i) => timeBudget?.baselineStopped === undefined || i !== lastBaselineBatchIndex,
  );
  if (
    statics.caps.coverage !== "none" &&
    sawGreenBaselineBatch &&
    owingGreenBatch &&
    !sawCoverageSplit
  ) {
    throw new Error(
      `foldEvents: a batch finished baseline with at least one green test under coverage mode "${statics.caps.coverage}", but no coverage-split event arrived — untargetedTriggerCount would be reported as a measured 0 when nothing measured it. One coverage-split per such batch is mandatory.`,
    );
  }
  if (!sawSessionFinished) {
    throw new Error(
      "foldEvents: no session-finished event in this stream — a truncated stream is not a report.",
    );
  }

  // See `applyBatchInvalidations`'s doc comment for the rule and why order-independence depends
  // on applying it in a second pass, after full accumulation.
  attachBatchEndAudits(outcomes, pruneAudits, scoredSeq, prunedSurvivors);
  applyPruneUnchecked(outcomes, prunedSurvivors, pruneUnchecked, scoredSeq); // first: the two below override it (spec r8)
  applyBatchInvalidations(outcomes, invalidations, scoredSeq);
  applyDegradedWindows(outcomes, scoredSeq, degradedWindows, invalidations); // R1358: the lost batch wins
  // R206: a warm kill is a kill whose position is KNOWN and greater than 1; a kill without a position is never counted
  // (it predates the field). R1507: counted from the final outcomes, so a kill that a pass above dropped is not in it.
  const warmKills = outcomes.filter(
    (o) => isKill(o.verdict) && o.killPosition !== undefined && o.killPosition > 1,
  ).length;
  // R1617: the same for a carried verdict and for a mutant that coverage could not place. A pass above makes its row an
  // `error`, and then it is no longer carried, and no longer counted in no-coverage.
  const finalRef = (o: SessionOutcome) => mutantRef(o.batchIndex, o.mutant.mutantId);
  const carriedRefs = new Set(outcomes.filter((o) => o.carried === true).map(finalRef));
  const noCoverageRefs = new Set(outcomes.filter((o) => o.verdict === "no-coverage").map(finalRef));
  const notKilled = carriedRows.filter((r) => !carriedThenKilled.has(r));
  const stillCarried = notKilled.filter((r) =>
    carriedRefs.has(mutantRef(r.batchIndex, r.mutant.mutantId)),
  );
  const carriedThenLost = notKilled.length - stillCarried.length;
  const carriedAcrossRestart = stillCarried.filter((r) => r.acrossRestart === true).length;
  const stillUnplaceable = unplaceableMutants.filter((m) =>
    noCoverageRefs.has(mutantRef(m.batchIndex, m.mutantCode)),
  );
  // R1365: counted here, by the window's own rule, while every outcome still maps to its seq.
  const tierSlow = timeBudget?.stoppedByTierSlowdown;
  const timeBudgetOut = (() => {
    if (timeBudget === undefined) return undefined;
    const { stoppedByTierSlowdown: _event, ...rest } = timeBudget;
    return {
      ...rest,
      ...(tierSlow !== undefined
        ? {
            stoppedByTierSlowdown: {
              ...tierSlow,
              rowsInWindow: rowsInTierWindow(outcomes, scoredSeq, tierSlow.afterSeq),
            },
          }
        : {}),
    };
  })();

  // The final sort — `orchestrator.ts` used to sort its in-memory `outcomes[]` before handing it to
  // `buildReport`; that array is gone, so this is where determinism now lives. Events arrive in
  // COMPLETION order once batches run concurrently (events.ts's own doc comment), not file order, so
  // without this the report's mutant ordering would depend on which worker finished first. Compare
  // (file, startIndex) as (string, number), not a colon-joined string: localeCompare on "file:1000"
  // vs "file:99" sorts ":1000" before ":99" (lexical compare of the numeric suffix), scrambling
  // report order for any file with 100+ mutable start offsets.
  // R766 (b): the mutant code is the last tie-break (two mutants may share a start offset), by code
  // point (R481), so the order does not depend on the order the events arrived in.
  outcomes.sort(
    (a, b) =>
      a.mutant.file.localeCompare(b.mutant.file) ||
      a.mutant.startIndex - b.mutant.startIndex ||
      (a.mutant.mutantId < b.mutant.mutantId ? -1 : a.mutant.mutantId > b.mutant.mutantId ? 1 : 0),
  );

  // R272, computed once: the section's `baselineMs` reads it too.
  const testMethods =
    discoveredTests !== undefined
      ? testMethodsOf(
          discoveredTests,
          baselineDurations,
          baselineFlaggedTests,
          baselineFlaggedUnknownTests,
        )
      : undefined;

  // R1461: the causes of the al-runner-v3 not-run list; a regrouping of the same names, checked to add up.
  const notRunList = [...v3NotRunTests];
  const notRunCauses =
    statics.caps.kind === "al-runner-v3" && notRunList.length > 0
      ? groupNotRunCauses(notRunList, v3NotRunMessages)
      : undefined;
  if (notRunCauses !== undefined) checkNotRunCausesSum(notRunCauses, notRunList);

  // R1583: last, after every pass above that changes a verdict.
  const unjudged = foldUnjudged(statics.caps.kind, baselineEvents, unjudgedEvents, outcomes);

  return {
    caps: statics.caps,
    baselineGreen,
    batches: deployPhaseEntries,
    outcomes: unjudged.outcomes,
    failedAtBaseline: unjudged.failedTests,
    survivorsWithoutDoubt: unjudged.noDoubt,
    unjudgedMismatch: unjudged.mismatches,
    plannedMutants,
    unsupportedTests: [...unsupportedTests].sort(),
    excludedSites: buildExcludedSites({
      skipped: notInstrumentedFiles,
      declarative: declarativeSiteFiles,
      preproc: preprocExcludedFiles,
      refused: refusedFiles,
      hangRefused: hangRefusedFiles,
      totalFiles,
    }),
    // R41: reunite the GIVEN patterns (statics) with the LEARNED exclusion count
    // (mutation-set-generated.excludedByOnly) — see `FoldStatics.only`'s doc comment. Same
    // condition orchestrator.ts used to gate this field: non-empty patterns, not just "defined".
    ...(statics.only !== undefined && statics.only.patterns.length > 0
      ? { only: { patterns: statics.only.patterns, excludedFileCount: excludedByOnly } }
      : {}),
    // R221: the same reunion for `--exclude`. Its own count, not `only`'s, so a run that used both
    // flags says which one dropped what -- a reader chasing a missing file needs to know which
    // pattern to edit.
    ...(statics.exclude !== undefined && statics.exclude.patterns.length > 0
      ? { exclude: { patterns: statics.exclude.patterns, excludedFileCount: excludedByExclude } }
      : {}),
    // R127: same reunion for the operator narrowing — GIVEN names, LEARNED site count.
    ...(statics.operators !== undefined && statics.operators.names.length > 0
      ? { operators: { names: statics.operators.names, excludedSiteCount: excludedByOperator } }
      : {}),
    ...(statics.lines !== undefined
      ? {
          lines: {
            ranges: statics.lines.ranges,
            excludedSiteCount: excludedByLines,
            ...(statics.lines.changedSince !== undefined
              ? { changedSince: statics.lines.changedSince }
              : {}),
          },
        }
      : {}),
    ...(statics.confirm !== undefined
      ? { confirm: { ...statics.confirm, excludedSiteCount: excludedByConfirm } }
      : {}),
    ...(changedPlanned !== undefined
      ? {
          changedTests: foldChangedTests({
            planned: changedPlanned.planned,
            older: changedPlanned.older,
            checks: changedChecks,
            answers: changedAnswers,
            invalidated: invalidations,
            buildChanged,
            outcomes,
          }),
        }
      : {}),
    ...(statics.hybrid !== undefined
      ? {
          hybrid: {
            ...statics.hybrid,
            ...(hybridConfiguration !== undefined ? { configuration: hybridConfiguration } : {}),
            tests: hybridTests ?? [],
            decisions: hybridDecisions,
          },
        }
      : {}),
    ...(sawPrune ? { prune: { qualification: pruneQualification, audits: pruneAudits } } : {}),
    ...(statics.testsOnly !== undefined && statics.testsOnly.length > 0
      ? { testsOnly: statics.testsOnly }
      : {}),
    ...(staleTestApp.size > 0 ? { staleTestApp: { missingTests: [...staleTestApp].sort() } } : {}),
    ...(permissionsRefusedTests.size > 0
      ? { permissionsRefusedTests: [...permissionsRefusedTests].sort() }
      : {}),
    ...(testPageUnsupportedTests.size > 0
      ? { testPageUnsupportedTests: [...testPageUnsupportedTests].sort() }
      : {}),
    ...(requestPageTests.size > 0 ? { requestPageTests: [...requestPageTests].sort() } : {}),
    ...(testPageRefusedTests.size > 0
      ? { testPageRefusedTests: [...testPageRefusedTests].sort() }
      : {}),
    ...(stalePartRefusedTests.size > 0
      ? { stalePartRefusedTests: [...stalePartRefusedTests].sort() }
      : {}),
    ...(restrictiveDefaultTests.size > 0
      ? {
          restrictiveDefaultTests: [...restrictiveDefaultTests.values()].sort((a, b) =>
            a.test.localeCompare(b.test),
          ),
        }
      : {}),
    ...(sessionKindSensitive !== undefined ? { sessionKindSensitive } : {}),
    notRunAtBaseline: [
      ...(isBcServer(statics.caps.kind) ? bcdevNotRunTests : v3NotRunTests),
    ].sort(),
    ...(notRunCauses !== undefined ? { notRunCauses } : {}),
    ...(nearestDotnet !== undefined ? { nearestDotnet } : {}),
    ...(refusedNotSaid
      ? {}
      : {
          refusedAtBaseline: {
            tests: v3Refused.size,
            withoutReach: v3RefusedWithoutReach.size,
            notTriedAlone: v3NotTriedAlone.size,
          },
        }),
    baselinePassed: [...passedTests].filter((t) => !notPassedTests.has(t)).sort(),
    ...(baselineStoppedTests.size > 0
      ? {
          baselineStopped: {
            tests: [...baselineStoppedTests].sort(),
            budgetMs: requireStoppedBudget(stoppedBudgetMs),
          },
        }
      : {}),
    ...(runnerDisagreementTests.size > 0
      ? { runnerDisagreementTests: [...runnerDisagreementTests].sort() }
      : {}),
    ...(testBuildSymbols.length > 0 ? { testBuildSymbols: [...testBuildSymbols] } : {}),
    ...(excludedTests.length > 0 ? { excludedTests } : {}),
    ...(baselineWarmUps.length > 0 ? { baselineWarmUps } : {}),
    ...(sawDrift
      ? {
          resumeBaselineDrift: {
            tests: driftTests,
            mutants: [...driftMutants].sort(),
            coverageUnknown: [...driftCoverageUnknown].sort(),
            unknownRuns: [...driftUnknownRuns].sort((a, b) => a - b),
            chainCut: driftChainCut,
          },
        }
      : {}),
    ...(unverifiedTestFiles.length > 0
      ? { testSymbolsUnverifiedFiles: [...unverifiedTestFiles] }
      : {}),
    ...(statics.stopHungSessions === true ? { stopHungSessions: true } : {}),
    // R47: `carriedMutants`/`skippedStranded` are counted from `mutant-carried` (less the rows the shaped recheck
    // killed, R1505, and the rows a lost batch made errors, R1617)/`mutant-skipped-stranded` events, NOT threaded through `resume-resolved` — see that event's
    // doc comment (events.ts) for why: it is emitted before any mutant event runs, so it can only
    // ever carry what --resume found CARRYABLE, never what this run actually carried.
    ...(resumeFromRunId !== undefined
      ? {
          resumedFrom: {
            runId: resumeFromRunId,
            carriedMutants: stillCarried.length,
            ...(carriedThenLost > 0 ? { carriedThenLost } : {}),
            skippedStranded: strandedSkipCount,
            ...(resumePriorBcBuild !== undefined ? { bcBuild: resumePriorBcBuild } : {}),
            ...(resumePriorControlVersion !== undefined
              ? { controlVersion: resumePriorControlVersion }
              : {}),
          },
        }
      : {}),
    ...(carriedAcrossRestart > 0 ? { carriedAcrossRestart } : {}),
    timings: { totalMs, generateMutationSetMs, deployMs, baselineMs },
    baselineTests,
    ...(testMethods !== undefined ? { testMethods } : {}),
    ...(sawTestCosts
      ? {
          costlyTests: buildCostlyTests(
            testCostEntries,
            outcomes,
            new Set(invalidations.map((i) => i.batchIndex)),
            carriedRows.filter((r) => !runIdsWithTestCosts.has(r.fromRunId)).length,
            testMethods,
          ),
        }
      : {}),
    untargetedTriggerCount,
    groupedCalls,
    warmKills,
    unplaceableCount: stillUnplaceable.length,
    unplaceableMutants: stillUnplaceable
      .sort((a, b) => a.batchIndex - b.batchIndex || a.mutantCode.localeCompare(b.mutantCode))
      .map((m) => mutantRef(m.batchIndex, m.mutantCode)),
    artifacts: [...artifactsByBatch.values()].sort((a, b) => a.batchIndex - b.batchIndex),
    ...(quarantinedReason !== undefined ? { quarantined: { reason: quarantinedReason } } : {}),
    ...(timeBudgetOut !== undefined ? { timeBudget: timeBudgetOut } : {}),
    ...(tierSlowdownWouldStop !== undefined ? { tierSlowdownWouldStop } : {}),
    ...(permissionCanary !== undefined ? { permissionCanary } : {}),
    ...(isolationRows !== undefined
      ? { isolation: { mode: "auto" as const, codeunits: isolationRows } }
      : {}),
    ...(shapedRecheck !== undefined ? { shapedRecheck } : {}),
    ...(numbering !== undefined ? { numbering } : {}),
    ...(sourceSha256 !== undefined ? { sourceSha256 } : {}),
    ...(testSourceSha256 !== undefined ? { testSourceSha256 } : {}),
    ...(otherFiles !== undefined ? { otherFiles } : {}),
    ...(lethal !== undefined ? { lethal } : {}),
    ...(dependencyPackages !== undefined ? { dependencyPackages } : {}),
    ...(baselineCrossChecks !== undefined ? { baselineCrossChecks } : {}),
    ...(bcBuild !== undefined ? { bcBuild } : {}),
    ...(controlVersion !== undefined ? { controlVersion } : {}),
    ...(testAlSetSha256 !== undefined ? { testAlSetSha256 } : {}),
    ...(publishedTestAlSetSha256 !== undefined ? { publishedTestAlSetSha256 } : {}),
    ...(v3Settings !== undefined ? { v3Settings } : {}),
    ...(dependencyReportSources !== undefined ? { dependencyReportSources } : {}),
    ...(dependencySourceSha256 !== undefined ? { dependencySourceSha256 } : {}),
    ...(baselineWorkDate !== undefined ? { baselineWorkDate } : {}),
  };
}

/** PR-247: how many rows `costlyTests.top` keeps. */
const COSTLY_TESTS_TOP = 20;

/** PR-247: the `costlyTests` section from the folded `test-costs` totals; see `SessionReport.costlyTests`. */
export function buildCostlyTests(
  entries: readonly TestCostEntry[],
  finalOutcomes: readonly SessionOutcome[],
  invalidatedBatches: ReadonlySet<number>,
  carriedMutants: number,
  testMethods: readonly TestMethodRecord[] | undefined,
): CostlyTests {
  // Time is summed over every batch (it was spent); survivor time only over batches no
  // `batch-invalidated` event took back (their mutants end as `error`, not as survivors).
  const costs = new Map<string, { runs: number; ownMs: number; msUnderSurvivors: number }>();
  for (const t of entries) {
    const acc = costs.get(t.test) ?? { runs: 0, ownMs: 0, msUnderSurvivors: 0 };
    acc.runs += t.runs;
    acc.ownMs += t.ownMs;
    if (!invalidatedBatches.has(t.batchIndex)) acc.msUnderSurvivors += t.msUnderSurvivors;
    costs.set(t.test, acc);
  }
  let totalOwnMs = 0;
  for (const c of costs.values()) totalOwnMs += c.ownMs;
  // The FINAL outcome per mutant (after rechecks and invalidations), one per mutant key; a carried
  // outcome is not this session's measurement.
  const finals = new Map<string, SessionOutcome>();
  for (const o of finalOutcomes) {
    if (o.carried === true) continue;
    const m = o.mutant;
    finals.set(
      `${m.file}\0${m.startIndex}\0${m.endIndex}\0${m.operatorName}\0${m.astHash}\0${m.mutantId}`,
      o,
    );
  }
  const scored = [...finals.values()];
  // A kill is credited only when exactly ONE covering test matches `killingTest` (a method name that two
  // codeunits' tests can share); otherwise nobody is credited and `ambiguousKills` counts it.
  let ambiguousKills = 0;
  const killerOf = new Map<SessionOutcome, string>();
  for (const o of scored) {
    if (!isKill(o.verdict) || o.killingTest === undefined) continue;
    const hits = (o.coveringTests ?? []).filter((t) => t.endsWith(`.${o.killingTest}`));
    const [only] = hits;
    if (hits.length === 1 && only !== undefined) killerOf.set(o, only);
    else if (hits.length > 1) ambiguousKills += 1;
  }
  const baselineOf = new Map((testMethods ?? []).map((t) => [t.name, t.baselineDurationMs]));
  const top = [...costs]
    .sort(([a, x], [b, y]) => y.ownMs - x.ownMs || compareCodeUnits(a, b))
    .slice(0, COSTLY_TESTS_TOP)
    .map(([test, c]): CostlyTestRow => {
      const coveredMutants = scored.filter((s) => (s.coveringTests ?? []).includes(test)).length;
      const kills = scored.filter((s) => killerOf.get(s) === test).length;
      const baselineMs = baselineOf.get(test);
      return {
        test,
        coveredMutants,
        runs: c.runs,
        ownMs: c.ownMs,
        share: totalOwnMs === 0 ? 0 : c.ownMs / totalOwnMs,
        meanMs: c.runs === 0 ? 0 : c.ownMs / c.runs,
        ...(baselineMs !== undefined ? { baselineMs } : {}),
        kills,
        killRate: coveredMutants === 0 ? 0 : kills / coveredMutants,
        msUnderSurvivors: c.msUnderSurvivors,
      };
    });
  return {
    scope: carriedMutants === 0 ? "whole-run" : "this-session",
    carriedMutants,
    totalOwnMs,
    ambiguousKills,
    top,
  };
}

/** PR-247: one entry of a `test-costs` event. */
type TestCostEntry = Extract<RunEvent, { type: "test-costs" }>["tests"][number];

/** R206: the two verdicts `killPosition` is defined on. */
function isKill(verdict: string): boolean {
  return verdict === "killed" || verdict === "timeout-killed";
}
