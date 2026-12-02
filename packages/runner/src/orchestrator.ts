import { createHash } from "node:crypto";
import { access, copyFile, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { hostname } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { clockSwapHangs, openItemHangRefuses, tier1Operators } from "@lethal/builtin-tier1";
import { tier2Operators } from "@lethal/builtin-tier2";
import {
  ALNodeKind,
  type ALSyntaxNode,
  type ArmEvaluation,
  type FileRefusalFields,
  FileRefusedError,
  type MutationOperator,
  type MutationSpec,
  type SemanticContext,
  buildSemanticContext,
  buildSpanIndex,
  caseLabelCollides,
  evaluateArms,
  formatRefusal,
  initParser,
  normalizeAlName,
  parseAL,
  procedureLikeNameNode,
  startsInInactiveArm,
  validateSpec,
  visit,
  wrapRoot,
} from "@lethal/engine";
import {
  CARRIER_KINDS,
  FLAT_NAMES_FILENAME,
  type FlatNames,
  IDENTITY_SCHEME,
  type IdentityEntry,
  type InstrumentedFile,
  type IsolatedOut,
  type MutantManifest,
  type MutantManifestEntry,
  SPLIT_TRIGGER_PREAMBLE,
  type SelectorConfig,
  type TierResolver,
  assignMutantIds,
  canCarryMutationSelectorVar,
  clipMutationText,
  coarseIdentityTupleOf,
  compareCodeUnits,
  dedupeSpecs,
  describeObjectKinds,
  flatNamesFor,
  flatNamesSidecar,
  identityEntriesOf,
  identityFieldsOf,
  identitySiteKey,
  isMutableSite,
  numberIdentityOrdinals,
  objectHeadersOf,
  parseIdRanges,
  planOneFile,
  reachLatchRefusedOwner,
  runIdentityEntries,
  runIdentityOrdinals,
  varSectionUnparsed,
  writeInstrumentedProject,
} from "@lethal/schemata";
import {
  AlRunnerV3ServeFallbackWarmupError,
  CARRY_WALK_ENV,
  REACH_PRUNE_ENV,
  V3_SINGLEINSTANCE_NOTE,
  readCarrySkip,
} from "./al-runner-v3-backend";
import {
  type AppJsonPathChange,
  caseChangeText,
  diskCaseResolver,
  normaliseAppJsonPaths,
} from "./app-json-paths";
import { listPackageEntries } from "./app-package";
import {
  UpgradeClashRefusedError,
  UpgradeNotRestoredError,
  bcClashText,
  clashRefusedWithoutRestore,
  confirmedDowngradeRefusal,
  nextAbove,
  parseVersionConflict,
  reserveAppVersion,
  restoreFailed,
} from "./app-version";
import type { PublishIdentity } from "./app-version";
import {
  AlcCompileError,
  ArtifactPrepareError,
  DeploymentError,
  InstalledArtifactError,
  UnmutatedBuildFailedError,
} from "./artifact";
import type { CompiledArtifact } from "./artifact";
import type {
  BackendCapabilities,
  BackendKind,
  CarryWalkResult,
  CoverageMap,
  CoverageMode,
  ExecutionBackend,
  PackageUnread,
  RunManyCause,
  RunManyOpts,
  RunManyResult,
  StopEvidence,
  StopState,
  TestMethodRef,
  TestVerdict,
} from "./backend";
import {
  STOP_HUNG_SESSIONS_OFF_TEXT,
  isBcServer,
  isBcdev,
  isBcdevClient,
  isClientFencedMode,
  isLocalRunner,
  isUnread,
  stopIsRetrySafe,
  weakerStopEvidence,
} from "./backend";
import {
  appContentIdentity,
  decodeSource,
  hashAlTree,
  hashPackage,
  hashSourceSnapshot,
  readTargetSource,
  snapshotApplies,
  targetAlFiles,
  testAppHashFor,
  testAppReadFor,
} from "./baseline-snapshot";
import type { BaselineObservation, BaselineSnapshot, TestAppRead } from "./baseline-snapshot";
import { assertUnderBcOperationLimit, bcBudgetCapMs } from "./bc-operation-limit";
import {
  BcReachPruneRefusedError,
  type BcReachPruneSettings,
  PRUNE_PLAN,
  PRUNE_RUN_MARKER,
  type ShadowMutant,
  type WalkStep,
  type WarmOutcome,
  capEdge,
  decideShadow,
  ineligibleBecause,
  layoutDeviation,
  pruneRowOf,
  pruneTestKey,
} from "./bc-reach-prune";
import {
  type LineEvidence,
  type ReplayBackend,
  type ReplayVerdict,
  assertReplayControlVersion,
  planCalls,
  replayAnswerOf,
  replaySequence,
} from "./bc-warm-evidence";
import { PublishFailedError } from "./bcdev-backend";
import {
  MAX_ISOLATION_COMPILES,
  guardGoverning,
  isolateBreakingMutants,
  parseAlcErrors,
} from "./bisect";
import {
  type IdRange,
  assertNoInterference,
  assertNoOnRunCode,
  assertNoUnmeasuredRoutes,
  checkRunCoverageNotEmpty,
  checkWitness,
  inRanges,
  targetRowsOnly,
  testMethodBodies,
} from "./client-coverage";
import {
  BcdevClientExperimentalError,
  ClientConfirmationFailedError,
  ClientModeRefusedError,
  ClientNeverMixedError,
  ClientSessionUnavailableError,
} from "./client-mode";
import { type ClientCodeunitResult, ClientRunFailure } from "./client-run";
import {
  type ClientCodeunit,
  type ClientCodeunitBaseline,
  clientCodeunitsOf,
  clientReach,
  confirmationFailures,
  firstScoredFailure,
  killReach,
  redBefore,
} from "./client-verdict";
import { createSuspendWatch, monoNow, suspendMessage } from "./clock";
import {
  type ClosedWorldResult,
  PENDING_SUFFIX,
  REVOKED_SUFFIX,
  closedWorldGuard,
  digestedAppOfPackage,
  guardedTestAppHash,
  isClosedIdentity,
  isClosedWorld,
  pendingIdentitiesOf,
  resumableTestApp,
  sameClosedWorld,
} from "./closed-world";
import { companyWriteLines, companyWriteMethods } from "./company-writes";
import {
  V3_NOCOV_REFUSAL_LEAD,
  assertSameScope,
  narrowToConfirmed,
  planConfirm,
  scopeOfReport,
  scopeOfRun,
} from "./confirm";
import { rewriteControlAddInPaths } from "./controladdin-paths";
import {
  type DependencyReportSourceRecord,
  dependencyReportReader,
  dependencySourceDigest,
  dependencySourceWarning,
} from "./dependency-report-source";
import { dependentsWarning, readDependents } from "./dependents-warning";
import type { PublishOutcome } from "./deployment-verifier";
import { describeThrown } from "./describe-error";
import {
  DependencyUnreadableError,
  type MicrosoftMode,
  appInputsOfPackage,
  checkInstalled,
  dependencyFingerprint,
  packageFolderReader,
  publishedPackageReader,
  readAppJsonInputs,
  sourceZipReader,
  targetOf,
} from "./digest-inputs";
import { type ArmAwareDiscovery, discoverTests, excludeNamedTests } from "./discovery";
import { EnvToolError, EnvToolNotStartedError } from "./env-tool";
import {
  type EquivalenceMark,
  marksSchemeWarning,
  marksSymbolsWarning,
  marksUnderOtherScheme,
  marksUnderOtherSymbols,
} from "./equivalence-marks";
import {
  type BaselineClassification,
  type EventSubscriber,
  type MutantCostMs,
  type RunEmitter,
  type RunEvent,
  STREAM_SCHEMA_VERSION,
  createEmitter,
} from "./events";
import type { HangRefusedFile, PreprocExcludedFile } from "./excluded-sites";
import { ActivationFailure } from "./failure-classes";
import { UnfilteredExtensionsQueryError } from "./harness";
import { homeDir } from "./home";
import { type HttpPolicySummary, httpPolicyOf } from "./http-policy";
import {
  BASE_APPLICATION_ID,
  HybridBackendNotBcdevError,
  type HybridRunFacts,
  checkBatchTests,
  checkHybridRun,
  provenConfiguration,
} from "./hybrid-gate";
import HYBRID_PROVEN_CONFIGS from "./hybrid-proven-configs.json";
import { gateBatch, planHybrid, v3FactsOf } from "./hybrid-run";
import {
  IsolationChoiceChangedError,
  type IsolationChoiceRow,
  chooseCodeunitIsolation,
  isZeroGreen,
  isolationCandidates,
  methodCodeunits,
  zeroGreenIsolationRow,
} from "./isolation-auto";
import type { TestCodeunitShape } from "./isolation-shape";
import {
  assertMethodGuards,
  largeMethodSuspect,
  largeMethodWarning,
  largeMethodsOf,
} from "./large-fold";
import {
  type BeginPublishRefusal,
  LeaseUnavailableError,
  MAX_ATTEMPT_ID_LENGTH,
  MAX_TTL_SECONDS,
  isRunOpKind,
} from "./lease";
import type { AcquireOutcome, Lease, LeaseApi } from "./lease";
import { discoveredRelPaths, isEnumeratedAl, normalizeRelPath, spanTouches } from "./line-filter";
import type { ChangedSinceSource, LineRange } from "./line-filter";
import {
  type AlSource,
  ManifestDeclarationError,
  type WrappedRule,
  activeObjectKeys,
  alRunnerAdmitsWrappedFile,
  bcWrappedShapeRefusal,
  coverageRefusedObjects,
  duplicateObjectRefusals,
  fileHoldsWrappedObject,
  wrappedRuleFor,
} from "./line-map";
import {
  type CostModel,
  DaemonChurnGuard,
  type DaemonChurnStop,
  ESTIMATE_NOT_A_BOUND,
  ESTIMATE_WARN_MS,
  TimeBudget,
  V3_MUTANT_CHURN_CAP_CAUSE,
  codeunitTotals,
  cutWindows,
  estimateCovered,
  formatEstimate,
  mutantCost,
  splitWindowCaps,
} from "./mutant-windows";
import { nestedProjectWarning } from "./nested-project";
import { checkObjectClashes, dependenciesOf } from "./object-clash";
import { isRetrySafe, requiresUnsafeLatch } from "./operation-outcome";
import {
  type LaneSink,
  type Latch,
  MAX_V3_WORKERS,
  OrderedCommit,
  ParallelStopError,
  asParallelOwner,
  lanesNotice,
  orderUnitsCostliestFirst,
  runScopeQueue,
  splitBackend,
} from "./parallel-queue";
import {
  type PermissionCanaryResult,
  describeTestPermissionsRefusal,
  permissionCanaryWarnings,
} from "./permission-canary";
import {
  type BuildBackend,
  BuildSymbolsDivergedError,
  effectiveBuildSymbols,
  sameBuildSymbols,
} from "./preprocessor-symbols";
import {
  assertUnderCeiling,
  batchCeilingWarning,
  clearCeilingCommand,
  guardsPerFile,
  knownCeiling,
  recordPublishOutcome,
} from "./publish-ceiling";
import {
  type PublishedApp,
  alSourceSetSha256,
  comparePublishedTestApp,
  isAlSourceEntry,
  parsePublishedApp,
  publishedAlSourceSetSha256,
  publishedAlSources,
  publishedTestAppWarning,
  readAppIdentity,
} from "./published-test-app";
import { QuarantineStore } from "./quarantine-store";
import { ReachTrace, ReachTraceError, reachSiteKey } from "./reach-trace";
import type { ReachNullCause } from "./reach-trace";
import { RENEW_UNANSWERED_REASON_PREFIX, buildReport, withheldKillOf } from "./report";
import type {
  Caveat,
  DeclarativeSiteFile,
  ExcludedTestRecord,
  MutantErrorCause,
  NotInstrumentedFile,
  SessionOutcome,
  SessionReport,
} from "./report";
import type { FoldStatics } from "./report-fold";
import { applyBatchInvalidations } from "./report-fold";
import { quarantineResourceKey } from "./resource-key";
import { restrictiveDefaultAtRisk, testAppInstallsPermissionsMock } from "./restrictive-default";
import {
  CARRYABLE_VERDICTS,
  STRANDED_NOTE_PREFIX,
  STRANDED_SKIP_NOTE,
  buildResumeIndex,
  carriedVerdictFor,
  recordedVerdictOf,
  sessionFingerprint,
  testDiscoveryMarker,
  wasStranded,
  withoutRefusedTests,
} from "./resume";
import type { CarriedVerdict, ResumeIndex, SessionFingerprintInput } from "./resume";
import { type PriorBaseline, baselineGradeFlips, driftAffected } from "./resume-baseline-drift";
import {
  type RestartBatchDecision,
  type RestartResume,
  assertRestartRowBatch,
  decideRestartBatch,
  restartResumeOf,
} from "./resume-restart";
import { CONTROL_DRAIN_MS, type FencedCoverageRow } from "./run-mutant-transport";
import { describeRunnerDisagreement, isHubCoverageMode } from "./runner-disagreement";
import {
  buildCoverageIndex,
  coverageFilter,
  filterHistory,
  identityKeyOf,
  isCarryDisabled,
  numberingDigestOf,
  numberingUnchanged,
  objectKeyOf,
  testKeyOf,
  twinSitesOf,
} from "./selection";
import type {
  CoverageAttribution,
  CurrentCarrySide,
  FacedTests,
  RecordedCarrySide,
} from "./selection";
import {
  SessionKindUnsetError,
  backendSessionKind,
  sessionKindSensitiveTests,
} from "./session-kind";
import type { SessionKind } from "./session-kind";
import { SessionSafety, SessionUnsafeError } from "./session-safety";
import { runShapedRecheck } from "./shaped-recheck";
import {
  type SleepVerdict,
  cachedSleepJudge,
  readSleepVerdict,
  suspendLogWarning,
} from "./sleep-log";
import {
  StaleDependencyMemberError,
  StaleTargetMemberError,
  baselineFoundNoneRefusal,
  describeStaleTestApp,
  groupedFoundNone,
  isRunMutantFoundNone,
  isRunMutantLineCountMessage,
  staleDependencyMember,
  staleTargetMember,
} from "./stale-test-app";
import {
  ISOLATION_AUTO_BUILD_TAG,
  type LendingSession,
  NO_KILL_LEDGER_BUILD_TAG,
  PRUNED_NOTE,
  sameHiddenFiles,
} from "./store";
import type { ResultsStore } from "./store";
import type {
  CarryHidden,
  MutantVerdict,
  ResumeInputs,
  RunRow,
  RunnerKind,
  TestAppIdentity,
} from "./store";
import { TestAppError } from "./test-app-publish";
import { TestDigestError, type TestDigestParts, testDigestsOfModel } from "./test-digest";
import {
  PublishAppUnreadableError,
  ServerGenerationChangedError,
  TestAppDriftedError,
  TestAppRepublishedError,
  type TestArmEvidence,
  assertTestMembership,
  chooseTestSuite,
  compiledMembershipOf,
  noTestArmEvidence,
} from "./test-membership";
import {
  type KillLedger,
  ledgerCrossedCodeunits,
  memberCountsByTest,
  newKillLedger,
  orderCoveringTests,
  procedureScopeOf,
  recordKill,
  seedKill,
} from "./test-order";
import {
  type ClosedWorld,
  OPEN_WORLD,
  type TestAppModel,
  buildTestAppModel,
  readTestAppSources,
  scanTestPageModel,
} from "./testpage-scan";
import {
  type FrameSourceLookup,
  REQUEST_PAGE_DIAGNOSIS,
  describeTestPageRefusal,
  frameSourceLookup,
  isTestPageNotRunMessage,
  testPageNotRunMessage,
} from "./testpage-unsupported";
import {
  TIER_SLOWDOWN_SLEEP_DROPPED_CODE,
  TierSlowdownMonitor,
  type TierSlowdownStop,
  readLoad1,
  readPsiCpuAvg60,
  storeReference,
  tierSlowdownNote,
  tierSlowdownWarning,
  tierSlowdownWouldStopLine,
} from "./tier-slowdown";
import { reachPruneMessage } from "./timing-summary";
import { AlRunnerV2RetiredError, RETIRED_V2_BACKEND, v2RetiredRun } from "./v2-retired";
import { onSkippedLinks, refuseProjectLinks, walkFiles } from "./walk";
import { WarmReplayCache, warmReplayKey } from "./warm-replay-cache";
import { describeWebServiceHttpText } from "./webservice-http-text";
import {
  type RecheckRunner,
  recheckSiteKey,
  runWithheldRecheck,
  shouldRunRecheck,
  stopNameOf,
} from "./withheld-recheck";

// C02-04b: named-mutants.ts is not part of the package's `export *` barrel (index.ts), so its
// public types are re-exported one by one from here, the module the barrel does list.
export type { InstalledArtifactRef, NamedMutantRequest } from "./named-mutants";
export { NamedMutantError } from "./named-mutants";
import {
  type InstalledArtifactRef,
  NamedMutantError,
  type NamedMutantRequest,
  type ResolvedNamedMutant,
  baselineTestsOf,
  loadInstalledArtifact,
  resolveNamedMutants,
} from "./named-mutants";

import { classify } from "./cli-envelope";
import { InstalledBundleError, readBatchBundle } from "./installed-bundle";

export const BASELINE_TIMEOUT_DEFAULT = 120_000;

/**
 * Floor for a mutant run's time budget.
 *
 * The budget is `2 x` the test's baseline duration, which is far too tight for a
 * fast test: measured live, the same test through the same fence took 1872ms on
 * its first (cold) call and ~95ms warm. A baseline measured warm yields a ~190ms
 * budget, so the first cold execution in the mutant loop aborts — and an abort is
 * not a retry here, it becomes an `in-flight-unknown`, a durable tier quarantine
 * and an aborted session.
 *
 * R91: 30s was not generous enough. Three consecutive live runs against DO codeunit
 * 6175297 each stranded and quarantined the tier, costing ~10 min of recycle +
 * force-reset-lease + clear-quarantine + resume EACH TIME. The stranding mutants were
 * `void-method-call` deleting a `SetCurrentKey` — which does not hang, it makes the
 * following filtered query pick a worse plan and scan. Slow, not hung.
 *
 * Adaptive/derived-from-baseline was considered and rejected as false precision: the
 * stranding mutants had a 0 ms baseline, because deleting a `SetCurrentKey` blows up
 * the *query plan*, not the covering test's own logic — no multiplier of that test's
 * baseline duration predicts a scan that only exists because of the mutation itself.
 * Only a generous absolute floor covers the class.
 *
 * The asymmetry decides the number: too low costs a strand (catastrophic — everything
 * behind it blocked). Too high costs the rare genuine hang taking longer to score
 * `timeout-killed` (bounded, linear). Measured p95 per-mutant on that codeunit was
 * 3.7s, so 180s is ~48x p95 — the budget's job is catching a runaway mutant, not
 * enforcing performance, so a floor that generous costs nothing real.
 */
export const MIN_MUTANT_BUDGET_MS = 180_000;
// The comment above argues for BC's floor, and it still is BC's. Since R954, `al-runner-v3` with no
// --mutant-timeout-ms uses the measured rule below instead; an explicit value wins everywhere.

/**
 * R954: al-runner-v3's default mutant stop, `max(60 s, 20 x the largest GREEN baseline test + 5 s)`, a
 * running maximum over the session's batches (each batch is judged with the value its runs were sent).
 * On v3 a stop below a mutant's real finish is a false `timeout-killed`, and R91's point still holds: no
 * multiple of a baseline predicts slowness the mutation itself causes. So the guard is the ABSOLUTE 60 s
 * floor, measured (`/coord/handoff/R-945/study/README.md`): 41,521 finished mutant calls over 60 v3
 * stores, none cut from F = 60 s, k = 20, while smaller floors cut real finishes. What v3 drops is BC's
 * publish and session latency, which is what the extra 120 s of the 180 s floor paid for.
 */
export const V3_MUTANT_STOP_MIN_MS = 60_000;
export const V3_MUTANT_STOP_FACTOR = 20;
export const V3_MUTANT_STOP_PAD_MS = 5_000;
export function v3MutantStopMs(largestGreenBaselineMs: number): number {
  return Math.max(
    V3_MUTANT_STOP_MIN_MS,
    V3_MUTANT_STOP_FACTOR * largestGreenBaselineMs + V3_MUTANT_STOP_PAD_MS,
  );
}

/**
 * R198: the whole of one `RunMutantMany` call must answer inside this, measured server-side from
 * phase 2; the server starts no method (after the first) whose budget plus the stop's grace would
 * not fit. 300 s sits under the 360 s the first field run measured as the hosted proxy's own
 * ceiling ("330 s aborted; 360 s is the hosting proxy's own ceiling"), with `STOP_GRACE_MS` on top
 * for the client's hard cap. Configurable with `--request-ceiling-ms`.
 */
export const REQUEST_CEILING_MS = 300_000;

/** R198: how long the held request is allowed to keep waiting after a stop was fired. */
export const STOP_GRACE_MS = 30_000;

/**
 * R48: how many executable mutants a session may schedule before it refuses to start unasked.
 *
 * `lethal run --project <a real app>` used to be all-or-nothing, and the all was enormous: Continia
 * Document Output generates 19,832 mutant sites. At the per-mutant cost measured on that project
 * against a hosted environment (~19.5 s mean, p95 43 s, under an all-tests baseline) a whole-app
 * run is measured in DAYS, and the first thing it does is publish an artifact carrying every guard
 * — which the hosting proxy severs at 362 s (R44). So the unscoped run does not merely take a long
 * time; on a real project it usually cannot succeed at all, and it fails after burning an hour.
 *
 * 1,000 sits above every fixture and every plausible "try one area" invocation (one DO codeunit is
 * 163 mutants; `Al/Codeunit/**` is 6,572 and is correctly refused) and below anything whose cost is
 * measured in hours. It is a guardrail on a FIRST run, not a policy: `--allow-large-run`
 * (`SessionConfig.allowLargeRun`) turns it off in full, and the refusal names that flag.
 *
 * Refusal rather than a warning is deliberate. A warning scrolls past in the first second of a run
 * whose cost lands hours later, which is the same as no warning at all.
 */
export const LARGE_RUN_MUTANT_THRESHOLD = 1_000;

/**
 * Every currently registered operator across all tiers, in registration order. The single source
 * both `operatorTiers` (below) and `generateMutationSet`'s tree walk read, so a Tier-2 operator
 * registered in `@lethal/builtin-tier2` needs no second wiring edit here — appending to that
 * package's own `tier2Operators` array is the whole change. Tier 2 holds four operators today
 * (`RemoveTestField`, `RemoveSetRange`, `RemoveCalcFields`, `SwapModifyFlag`).
 */
const allOperators: readonly MutationOperator[] = [...tier1Operators, ...tier2Operators];

/**
 * R856: the opt-in operators (`MutationOperator.optIn`). `operatorTiers` and `--operator` know
 * them; a walk includes one only when `--operator` names it, so a default run (and one under
 * `--exclude-operator`) never generates their specs: nothing is generated and filtered out.
 */
const optInOperatorNames: ReadonlySet<string> = new Set(
  allOperators.filter((op) => op.optIn === true).map((op) => op.name),
);

/**
 * PR-209: the two operators `--profile slim` leaves out (they became default operators, and slim is
 * the old default set). Under slim they are NOT WALKED, so their specs never enter `dedupeSpecs`
 * and the slim set is the old default set by construction.
 */
export const SLIM_LEFT_OUT: readonly string[] = ["lethal.condition-true", "lethal.blank-argument"];

/** What `--profile slim` hands `generateMutationSet`: the two names left out, and the profile that stops the walk. */
export const SLIM_OPTIONS = {
  excludeOperators: SLIM_LEFT_OUT,
  profile: "slim" as const,
} as const;

/** Profile names `--profile` knows. */
export const PROFILES: readonly string[] = ["slim"];

/** `--exclude-operator` names beyond slim's own two, with the optional `lethal.` prefix normalised. */
function exclusionsBeyondSlim(names: readonly string[] | undefined): string[] {
  return (names ?? []).filter(
    (n) => !SLIM_LEFT_OUT.includes(n.startsWith("lethal.") ? n : `lethal.${n}`),
  );
}

/** The operator names a slim run admits: every registered one but the two, and the opt-in ones. */
function slimOperatorNames(registered: readonly string[]): readonly string[] {
  return registered.filter((n) => !SLIM_LEFT_OUT.includes(n) && !optInOperatorNames.has(n)).sort();
}

/** R856: the one operator whose hang rule is read at the dispatch (see `clockSwapHangs`). */
const CLOCK_SWAP = "lethal.swap-workdate-today";

/**
 * Tier of every currently registered operator, keyed by name — the mapping
 * `writeInstrumentedProject` needs to resolve Tier-2 narrowings of a Tier-1
 * operator (`dedupeSpecs` in `@lethal/schemata`). `dedupeSpecs`'s `TierResolver`
 * throws on an unregistered operator by design (an unknown tier makes a
 * collision winner depend on registration order), so every operator whose specs
 * can reach dedup must have an entry here. Built once from the same
 * `allOperators` list `generateMutationSet` walks, so a mutant's identity after
 * dedup can never diverge between the two — see `manifestMutants` in
 * `orchestrator.test.ts` for a caller that leans on that parity.
 */
export const operatorTiers: ReadonlyMap<string, 1 | 2 | 3 | "custom"> = new Map(
  allOperators.map((op) => [op.name, op.tier]),
);

/** `TierResolver` bound to `operatorTiers` — the same lookup `writeInstrumentedProject` builds
 *  locally (project.ts) for the identical purpose, shared here so `runSession` can pre-compute a
 *  post-dedup mutant count (R92's `mutation-set-generated.deployedCount`) without redefining it. */
const tierOf: TierResolver = (name) => operatorTiers.get(name);

/**
 * Parse every `.al` file under `projectDir` (skipping emitted `Mutation*`
 * artifacts) and run every registered operator (all tiers) over each: parse the
 * whole project, build ONE semantic context across all of it, then walk each
 * file's tree collecting every spec each operator targets.
 *
 * The context is project-wide, not per-file, because that is the only shape in
 * which the Tier-2 shadowing guard can do its job. `claimsRecordMethod`
 * (`packages/builtin-tier2/src/receiver.ts`) refuses a call whose receiver's
 * table declares a procedure of that name "in the project" (design doc §4.1) —
 * with a per-file context and the normal one-object-per-file AL layout, the
 * table is never in the context, the guard never fires, and the site is claimed
 * as a builtin when it is really that table's own method. Measured both ways;
 * see `generateMutationSet: project-wide semantic context` in
 * `tests/orchestrator.test.ts`. Cost is nil: every root is retained afterwards
 * anyway (`InstrumentedFile.root`), and one table over N files is the same
 * total work as N tables over one file each.
 *
 * Mirrors the ops -> compile -> write pipeline exercised by
 * `packages/builtin-tier1/tests/end-to-end.test.ts`.
 * Overlap resolution isn't needed here (or anywhere downstream
 * post-Layer-4.3): overlapping mutants coalesce into one flat dispatch chain
 * at compile time (`compileSchemataForFile`), so every spec this returns runs
 * behind its own guard in the same single instrumented artifact.
 *
 * Files whose object kind cannot carry the selector var are dropped here, with one warning per
 * run. A mutation guard is a bare `MutationSelector.Active(...)` call, which needs a
 * `var MutationSelector: Codeunit "Mutation Selector";` in scope, and only the kinds in
 * `CARRIER_KINDS` can carry that declaration (`canCarryMutationSelectorVar` /
 * `injectMutationSelectorVar` in @lethal/schemata) — eight today, `query` being the kind that
 * still holds code and still cannot. A real project routinely holds one, and the tier-1
 * operators target its trigger bodies happily — so without this filter one such file aborts the
 * whole session at compile time. Dropping the specs costs only those mutants:
 * `prepareBatchProject` copies every project `.al` file the instrumented write did not produce
 * into the batch dir verbatim, so the page still reaches the server, byte-identical to source.
 *
 * R5: the console warning alone left no trace in the REPORT — a page-heavy project got a
 * confident-looking mutation score computed over whatever fraction of its code happened to be
 * codeunits/tables, with nothing in the output saying so. The skipped-file list and the total
 * `.al` file count scanned are now returned alongside `files` so `runSession` can thread them
 * into `SessionReport.notInstrumented` (report.ts) — present in both the console render and the
 * `--out` JSON, not just stderr.
 */
/**
 * R307: one file refused whole by `generateMutationSet`'s per-file trial. It deploys no mutant and
 * is published uninstrumented. The fields are the `FileRefusedError`'s own (no source text),
 * except its `site` (R-307 O2), which names LethAL code and stays out of the report.
 */
export interface RefusedFile extends Omit<FileRefusalFields, "site"> {
  /** Object kind(s) the file declares, from `describeObjectKinds` (the same text `skipped` rows carry). */
  readonly kinds: string;
  /** Its post-filter, deduped site count: the mutants it would have deployed. */
  readonly sites: number;
  /**
   * Only when the header rule refused it (no object name to reserve an exact entry under): the
   * `coarseIdentityTupleOf` of each deduped site (R442). Absent for an exact refusal, whose sites
   * are reserved in the set's `reservedIdentityEntries` instead.
   */
  readonly coarseTuples?: readonly string[];
  /**
   * R307 section 3 (fail closed): how many of this run's deployed mutants share a coarse tuple with
   * this file's `coarseTuples`, and so carry no verdict across runs this session (history, resume,
   * equivalence marks). Present only when `coarseTuples` is and the count is above zero.
   */
  readonly carryDisabled?: number;
}

export interface MutationSetResult {
  readonly files: readonly InstrumentedFile[];
  /**
   * R-300b (C1): object keys declared, in an arm this build compiles, by more than one of the
   * project's files (every parsed file, `--only` or not) -> the refusal sentence
   * (`duplicateObjectRefusals`, the function the al-runner index uses). `runSession` refuses them
   * in selection on the al-runner path. Usually empty: alc rejects such a project.
   */
  readonly duplicateObjects: ReadonlyMap<string, string>;
  /** Files with >=1 spec that no selector var could be injected into — see doc comment above. */
  readonly skipped: readonly NotInstrumentedFile[];
  /** Every `.al` source file scanned (excluding emitted `Mutation*` artifacts) — the denominator
   *  for judging how much of the project `skipped` represents. */
  readonly totalFiles: number;
  /**
   * R41: `.al` files a `--only` glob excluded from spec generation. 0 when no `only` was given.
   *
   * A FILE count, not a site count, and deliberately so: knowing how many mutation sites the
   * excluded files hold would mean generating their specs, which is the work `--only` exists to
   * avoid. The report says "N files were not considered", never a number it did not measure.
   */
  readonly excludedByOnly: number;
  /**
   * R221: files `--exclude` removed from mutation. A FILE count, like `excludedByOnly` and for the
   * same reason: the sites in an excluded file are never generated, so their number is not
   * something this run measured.
   */
  readonly excludedByExclude: number;
  /**
   * R127: mutation SITES an `--operator` filter excluded. 0 when no operator filter was given.
   *
   * A SITE count, not a file count, and the asymmetry with `excludedByOnly` above is real rather
   * than an inconsistency. `--only` skips files before their specs exist, so their site count is
   * genuinely unmeasured. An operator filter runs every operator over every admitted file exactly
   * as an unfiltered run does and then drops the specs it was not asked for — so the number
   * dropped IS measured, and reporting a file count here would throw away a fact the run holds.
   *
   * Counted post-dedup and across every file that produced specs, including files no selector var
   * can be injected into (those specs would not have deployed either way, but they were still
   * considered and dropped by this filter, and a count that silently skipped them would not add
   * up against a full run's site count).
   */
  readonly excludedByOperator: number;
  /** Issue #19: post-dedup sites the line filter dropped. 0 when no line filter was given. */
  readonly excludedByLines: number;
  /**
   * R144: per file, the sites an operator matched that are not inside executable AL — an AL page or
   * report property is declarative and has no statement to wrap, so there is nothing to mutate.
   * Empty when the project has no such surface, and that empty list is a MEASURED zero, not an
   * absent one: before this, the count reached a single `warn(...)` on stderr and a reader of a
   * report could not tell "no declarative surface" from "154 sites silently declined".
   *
   * The drop is R135's ruling (LethAL does not mutate declarative surfaces, measured at ~163x the
   * per-mutant publish cost for the second deployment path it would need). This is the half of that
   * ruling the report owes a reader.
   *
   * Scoped by `--only` like everything else here: a file the `only` filter excluded is never walked,
   * so its declarative sites are not counted — the same "never measured" honesty `excludedByOnly`
   * keeps.
   */
  readonly declarativeSites: readonly DeclarativeSiteFile[];
  /** R447: per file, the sites a hang check refused (R196's `MutationOperator.refusesHangCapable`,
   *  or R501's dispatch-level `openItemHangRefuses`), after the `--operator` and `--lines` filters and outside inactive `#if` arms. */
  readonly hangRefused: readonly HangRefusedFile[];
  /**
   * R307: the exact identity entries of every file the trial refused (empty for a header-rule
   * refusal, which has `looseTuples` instead). They take a run-wide ordinal and get no row.
   * The ordinals themselves are NOT numbered here (R400): `identityOrdinalsOf` numbers them where
   * they are consumed, so a dry run never builds them and the loop holds no per-mutant entry.
   */
  readonly reservedIdentityEntries: readonly IdentityEntry[];
  /** R307: files the per-file trial refused, in path order. Empty when none was. */
  readonly refusedFiles: readonly RefusedFile[];
  /** R214: files whose sites the build's preprocessor symbols decided: sites in an arm the build
   *  compiles out, and files whose directives could not be evaluated as alc does. */
  readonly preprocExcluded: readonly PreprocExcludedFile[];
  /** R214: the effective set generation used. */
  readonly buildSymbols: readonly string[];
  /**
   * R442: what this run numbered no ordinal for, stored on the run row (`runs.carry_hidden`) so a
   * later run can tell which of its keys may have moved. `tuples`: the coarse tuples of sites the
   * run generated but numbered nothing for (header-rule refusals, sites a line filter dropped).
   * `files`: sorted paths of files hidden whole, whose sites cannot be listed exactly (outside
   * `--only`/`--exclude`, `preproc-undecided`, no selector var fits).
   */
  readonly carryHidden: CarryHidden;
  /** R565: every dependency report lookup and every package that could not be used, sorted. */
  readonly dependencyReportSources: readonly DependencyReportSourceRecord[];
  /** R565: `dependencySourceDigest` over `dependencyReportSources`. */
  readonly dependencySourceSha256: string;
}

export interface MutationSetOptions {
  /**
   * R41: glob patterns naming which project files may contribute mutants. Absent (or empty) means
   * the whole project, the behaviour before `--only` existed.
   *
   * Matched against each file's project-relative path with FORWARD slashes, whatever the
   * platform's own separator is, so one pattern works from a config file or a CI script on any
   * host. A pattern matching no file throws (see `generateMutationSet`) rather than quietly
   * selecting nothing.
   */
  readonly only?: readonly string[];
  /**
   * R221: glob patterns naming project files that must NOT contribute mutants. Absent (or empty)
   * excludes nothing.
   *
   * The complement of `only`, and applied AFTER it: `--only src/** --exclude src/Upgrade/**` means
   * what it reads like. Matched the same way, against project-relative paths with forward slashes.
   * A pattern matching no file throws, and for a sharper reason than `only`'s does: see
   * `excludedByPatterns`.
   *
   * Excluded from MUTATION only. The file is still parsed into the semantic context, still
   * compiled and still published, exactly as an `--only`-excluded file is, so excluding a file
   * cannot change what a mutant elsewhere does.
   */
  readonly exclude?: readonly string[];
  /**
   * R127: operator names allowed to contribute mutants. Absent (or empty) means every registered
   * operator, the behaviour before `--operator` existed.
   *
   * Matched against `MutationSpec.operatorName`. A name may be given with or without the builtin
   * `lethal.` prefix; an unregistered name throws, and so does a registered one that contributes
   * no deployable mutant to this project — see `resolveOperatorNames` and `generateMutationSet`.
   *
   * Filters AFTER per-file dedup, not before, and that ordering is load-bearing. `dedupeSpecs`
   * drops a Tier-1 spec when a Tier-2 operator emits byte-identical AL at the same node (§3.2
   * precedence). Filtering first would hide the Tier-2 winner from dedup and RESURRECT the Tier-1
   * mutant that a full run deletes, so an operator-scoped run would deploy a mutant the project's
   * real mutant set does not contain. Filtering afterwards makes the result a strict subset of
   * what an unfiltered run would deploy, which is what "narrowing cannot change a verdict" means
   * here.
   */
  readonly operators?: readonly string[];
  /** R832: operators that contribute NO mutants (`--exclude-operator`). Refused beside `operators`. */
  readonly excludeOperators?: readonly string[];
  /** PR-209: `--profile slim`. The CLI also puts the two operators in `excludeOperators`; this one makes the walk skip them. */
  readonly profile?: "slim";
  /**
   * Issue #19: line ranges a mutant must touch (`--lines`, `--changed-since`). Absent means no line
   * filter. Applied after per-file dedup and after `operators`, for the same reason `operators` is:
   * the result is a strict subset of what an unfiltered run deploys. A spec is kept when its span
   * shares a line with a range in its own file. A range naming no project `.al` file throws, and
   * so does a filter that keeps nothing.
   */
  readonly lines?: readonly LineRange[];
  /**
   * PR-144: exact sites, as `recheckSiteKey` values (file, span, operator, mutated text). When present, only
   * a spec with one of these keys is kept, after `lines`. Used by the withheld-kill recheck, which re-runs
   * those mutants and no other on their lines.
   */
  readonly exactSites?: ReadonlySet<string>;
  /**
   * When present, this function's four `console.warn` calls emit `{ type: "warning" }` events on
   * it instead — `runSession` always passes one (defaulting to a no-op emitter). Absent for the
   * other ~15 call sites across scripts/itests/`cli.ts --dry-run` that call `generateMutationSet`
   * with no event stream of their own: those keep printing to the console exactly as before, so
   * this task does not have to change their unrelated call sites to carry a real-or-no-op emitter
   * just to preserve their existing console output.
   */
  readonly emit?: RunEmitter;
  /**
   * C02-06: a `readTargetSource` snapshot to parse instead of reading the disk. `runSession`
   * passes the snapshot it hashed, so the recorded source hash is of exactly the bytes generation
   * consumed. The `.al` set is the snapshot's keys; absent, the disk is enumerated and read.
   */
  readonly source?: ReadonlyMap<string, Buffer>;
  /**
   * R214: the build's preprocessor symbols as the config gives them (C02-06), the list the compile
   * step receives. `app.json`'s own `preprocessorSymbols` are added (`effectiveBuildSymbols`), because
   * alc unions the two (measured, alc 18.0.41), and each file's `#define` / `#undef` apply. A site in
   * an arm that build compiles out is not generated, and a file whose directives cannot be evaluated
   * as alc does is not mutated. Absent means `[]`: what alc builds with no `/define`, not "keep every
   * arm", which would re-open R214 for any caller that forgets it.
   */
  readonly preprocessorSymbols?: readonly string[];
  /**
   * R377: the compiler the build is for; absent means `bcdev`, i.e. alc, which predefines
   * nothing. Neither of today's backends predefines a symbol (R654 removed the .NET al-runner's).
   */
  readonly backend?: BuildBackend;
  /**
   * R421: the platform whose path rules apply to the discovered file names (`discoveredRelPaths`).
   * Absent means `process.platform`, which is what every production caller wants; tests pass
   * `"win32"` to simulate a Windows readdir on any host.
   */
  readonly platform?: NodeJS.Platform;
  /**
   * R565: the folders whose `.app` packages are searched, in order, for a report the project calls
   * through `Report X` but does not declare (`dependency-report-source.ts`). al-runner: the pinned
   * platform-apps folder, then `packagesDir`; bcdev and envtool: `packageCachePath`. Absent or
   * empty: nothing is found, and each such report is named in a warning.
   */
  readonly dependencyPackageDirs?: readonly string[];
}

/**
 * R41: which project-relative paths a `--only` pattern set admits, with the "matches nothing"
 * refusal. Separated from `generateMutationSet` so the decision is testable without parsing AL,
 * and so the refusal happens BEFORE any file is read.
 *
 * Refusing an unmatched pattern is not pedantry. A typo'd `--only` that silently matched zero
 * files would produce a run with 0 mutants, a null score and no failures — which reads as
 * "nothing to fix" rather than "you named a directory that does not exist". Empty-vs-empty
 * agreement is this project's signature silent-wrong-answer shape.
 */
/**
 * R221: the files `--exclude` removes from MUTATION, refusing a pattern that matches nothing.
 *
 * The refusal direction is the opposite of a matter of taste. A typo'd `--only` selects fewer
 * files than asked for and the run reports a smaller scope; a typo'd `--exclude` selects MORE,
 * and mutates the very files the caller said to leave alone while telling them it did not. So a
 * pattern matching no file is refused here for a stronger reason than `--only` refuses one:
 * silence there under-reports, silence here misreports.
 */
function excludedByPatterns(
  relPaths: readonly string[],
  exclude: readonly string[],
): ReadonlySet<string> {
  if (exclude.length === 0) return new Set();
  const excluded = new Set<string>();
  const unmatched: string[] = [];
  for (const pattern of exclude) {
    const glob = new Bun.Glob(pattern);
    let matchedAny = false;
    for (const rel of relPaths) {
      if (glob.match(rel.replaceAll("\\", "/"))) {
        excluded.add(rel);
        matchedAny = true;
      }
    }
    if (!matchedAny) unmatched.push(pattern);
  }
  if (unmatched.length > 0) {
    throw new Error(
      `--exclude matched no .al file for ${unmatched.length === 1 ? "pattern" : "patterns"} ${unmatched.map((p) => `"${p}"`).join(", ")}. Patterns are matched against project-relative paths using forward slashes (e.g. "src/Upgrade/**"). Refusing rather than running as if the exclusion applied: a pattern that matches nothing would leave those files MUTATED while the caller believes they were left alone.`,
    );
  }
  return excluded;
}

function admittedByOnly(
  relPaths: readonly string[],
  only: readonly string[],
): ReadonlySet<string> | undefined {
  if (only.length === 0) return undefined;
  const admitted = new Set<string>();
  const unmatched: string[] = [];
  for (const pattern of only) {
    const glob = new Bun.Glob(pattern);
    let matchedAny = false;
    for (const rel of relPaths) {
      if (glob.match(rel.replaceAll("\\", "/"))) {
        admitted.add(rel);
        matchedAny = true;
      }
    }
    if (!matchedAny) unmatched.push(pattern);
  }
  if (unmatched.length > 0) {
    throw new Error(
      `--only matched no .al file for ${unmatched.length === 1 ? "pattern" : "patterns"} ${unmatched.map((p) => `"${p}"`).join(", ")}. Patterns are matched against project-relative paths using forward slashes (e.g. "Al/Codeunit/**"). Refusing rather than running with an empty mutant set, which would report a null score and read as "nothing to fix".`,
    );
  }
  return admitted;
}

/**
 * R127: turns the `--operator` names a caller asked for into the exact registered operator names
 * `generateMutationSet` will admit, or throws naming what is registered.
 *
 * Separated from `generateMutationSet` for the same reason `admittedByOnly` is: the refusal is
 * testable without parsing AL, and it happens BEFORE any file is read.
 *
 * The `lethal.` prefix is optional on the way in. Every builtin operator is named
 * `lethal.<something>`, so requiring the prefix would make the common invocation
 * `--operator lethal.swap-call-arguments` and buy nothing; resolution is still exact, because an
 * unprefixed name is only accepted when `lethal.<name>` is registered and the bare name is not.
 * A name that resolves to nothing is refused rather than ignored — an ignored name would run
 * every OTHER operator the caller asked for and report the result as the scope they requested.
 */
export function resolveOperatorNames(
  requested: readonly string[],
  registered: readonly string[],
  flag = "--operator",
): ReadonlySet<string> | undefined {
  if (requested.length === 0) return undefined;
  const known = new Set(registered);
  const resolved = new Set<string>();
  const unknown: string[] = [];
  for (const name of requested) {
    if (known.has(name)) {
      resolved.add(name);
      continue;
    }
    const prefixed = `lethal.${name}`;
    if (known.has(prefixed)) {
      resolved.add(prefixed);
      continue;
    }
    unknown.push(name);
  }
  if (unknown.length > 0) {
    const named = unknown.map((n) => `"${n}"`).join(", ");
    const registeredList = [...known]
      .sort()
      .map((n) => `"${n}"`)
      .join(", ");
    throw new Error(
      `${flag} named ${unknown.length === 1 ? "an operator" : "operators"} this build does not register: ${named}. Registered operators are ${registeredList} (the "lethal." prefix is optional). Refusing rather than running with the remaining names, which would report a different scope than the one asked for.`,
    );
  }
  return resolved;
}

/**
 * R832: the operators a run admits, from `--operator` or `--exclude-operator`. `undefined` means
 * every operator. Both flags together are refused: which one wins is a guess the user can avoid.
 */
export function admittedOperatorNames(
  options: {
    readonly operators?: readonly string[];
    readonly excludeOperators?: readonly string[];
    readonly profile?: "slim";
  },
  registered: readonly string[],
): ReadonlySet<string> | undefined {
  const { operators = [] } = options;
  // PR-209: slim's exclusion is derived here from the profile, so no caller can get the walk
  // without the warning and the slim fingerprint. Adding the two again is harmless (a set).
  const excludeOperators = [
    ...(options.excludeOperators ?? []),
    ...(options.profile === "slim" ? SLIM_LEFT_OUT : []),
  ];
  if (operators.length > 0 && excludeOperators.length > 0) {
    throw new Error(
      "--operator and --exclude-operator cannot be combined. Name the operators to run, or the ones to leave out.",
    );
  }
  const left = resolveOperatorNames(excludeOperators, registered, "--exclude-operator");
  if (left === undefined) return resolveOperatorNames(operators, registered);
  // R856: an opt-in operator is not admitted by exclusion; only naming it admits it.
  return new Set(registered.filter((n) => !left.has(n) && !optInOperatorNames.has(n)));
}

/**
 * Sol run 002: on al-runner the index can refuse an ADMITTED wrapped file's objects after deploy
 * (its instrumented text re-parses undecided), which the source read here cannot see. So no
 * verdict is carried for such a file's mutants before that (known-survivor, full-batch resume);
 * the ordinary resume carry runs after the post-deploy split and is safe. R497: the same holds
 * on bcdev, whose line map applies the shape rule to the instrumented text.
 *
 * R654 S1 (plan r1 I1, r2 D-m2): extracted from `runSession` unchanged, and keyed on the session's
 * `WrappedRule` instead of its backend kind. `bcArms` holds the build's arms per file on bcdev and
 * is empty otherwise. R602: v3 now runs the `"al-runner-index"` rule, so it bars an admitted
 * wrapped file from carry (the safe direction); a `"refuse-wrapped"` session would bar none.
 * Returns the barred files' paths, forward slashes.
 */
export function carryBarredFiles(
  files: readonly { readonly path: string; readonly root: ALSyntaxNode }[],
  rule: WrappedRule,
  bcArms: ReadonlyMap<ALSyntaxNode, ArmEvaluation>,
): Set<string> {
  const admittedOnBc = (f: { readonly root: ALSyntaxNode }): boolean => {
    const arms = bcArms.get(f.root);
    return (
      fileHoldsWrappedObject(f.root) &&
      arms !== undefined &&
      bcWrappedShapeRefusal(f.root, arms) === undefined
    );
  };
  return new Set(
    files
      .filter((f) =>
        rule === "al-runner-index" ? alRunnerAdmitsWrappedFile(f.root) : admittedOnBc(f),
      )
      .map((f) => f.path.replaceAll("\\", "/")),
  );
}

/**
 * A member name for the `reach-latch-refused` warning when `procedureLikeNameNode`/the trigger's
 * own `name` field gives no single name: every arm's own name, so the reader sees WHY there is no
 * one name instead of a bare "<unnamed>". Only a split-header shape (R301's `preproc_split_procedure`
 * or R309's `preproc_split_procedure_preamble`) can have more than one `name`-field child; a plain
 * procedure or trigger always has exactly one, so this only differs from "<unnamed>" there.
 */
function unnamedMemberLabel(owner: ALSyntaxNode): string {
  const raw = owner.children.filter((c) => c.fieldName === "name").map((c) => c.text);
  // Same key `procedureLikeNameNode` compares by: quotes stripped, case-insensitive. A blank
  // (missing) arm name is dropped rather than joined as an empty entry.
  const key = (t: string): string => t.replace(/^"|"$/g, "").toLowerCase();
  const seen = new Set<string>();
  const names: string[] = [];
  for (const t of raw) {
    if (t === "") continue;
    const k = key(t);
    if (seen.has(k)) continue;
    seen.add(k);
    names.push(t);
  }
  // Fewer than two real names left after dropping blanks and duplicates is not a rename: it is
  // either nothing to report or one arm's own name standing alone, and "renamed" would mislead.
  return names.length > 1 ? `<renamed per #if arm: ${names.join(", ")}>` : "<unnamed>";
}

/**
 * The members of one file the writer declares no reach latch in (`reachLatchRefusedOwner`), each
 * with its site count and why, in source order. `cause` is `"unparsed"` for a var section that
 * did not parse cleanly (R313, `varSectionUnparsed`, checked first for every member kind),
 * `"preamble"` for a split-header procedure whose arms each hold their own var section and whose
 * arm header ends `preambleArmHeaderEnds` could not all find (R316), else `"split-var"` for a var
 * section split by `#if` in a shape `splitVarHoistAnchor` does not cover (R303). Named per member
 * by `generateMutationSet`'s `reach-latch-refused` warning, and counted by scripts.
 */
export function reachLatchRefusals(specs: readonly MutationSpec[]): {
  member: string;
  start: number;
  sites: number;
  cause: "preamble" | "trigger-preamble" | "unparsed" | "split-var";
}[] {
  const byStart = new Map<
    number,
    {
      member: string;
      start: number;
      sites: number;
      cause: "preamble" | "trigger-preamble" | "unparsed" | "split-var";
    }
  >();
  for (const spec of specs) {
    const owner = reachLatchRefusedOwner(spec.before);
    if (owner === null) continue;
    const known = byStart.get(owner.startIndex);
    if (known !== undefined) {
      known.sites++;
      continue;
    }
    const nameNode =
      owner.kind === ALNodeKind.trigger
        ? owner.childForFieldName("name")
        : procedureLikeNameNode(owner);
    const splitTrigger = owner.rawKind === SPLIT_TRIGGER_PREAMBLE;
    const member = `${owner.kind === ALNodeKind.trigger || splitTrigger ? "trigger" : "procedure"} ${nameNode?.text ?? unnamedMemberLabel(owner)}`;
    byStart.set(owner.startIndex, {
      member,
      start: owner.startIndex,
      sites: 1,
      cause: splitTrigger
        ? "trigger-preamble"
        : varSectionUnparsed(owner)
          ? "unparsed"
          : owner.rawKind === "preproc_split_procedure_preamble"
            ? "preamble"
            : "split-var",
    });
  }
  return [...byStart.values()].sort((x, y) => x.start - y.start);
}

/**
 * R374: the run-wide identity ordinals of a generated set: every deployed mutant plus the reserved
 * entries of refused files, numbered ONCE. Called where the ordinals are consumed (`runSession`,
 * before any batch is written; scripts that write a set), never inside `generateMutationSet`, so
 * a dry run never builds them (R400). The sort in `numberIdentityOrdinals` is global and stable,
 * and ties come from one file only, so this numbers exactly as the in-loop numbering did.
 */
export function identityOrdinalsOf(
  set: Pick<MutationSetResult, "files" | "reservedIdentityEntries">,
): Map<string, number> {
  return runIdentityOrdinals(set.files, operatorTiers, set.reservedIdentityEntries);
}

export async function generateMutationSet(
  projectDir: string,
  options: MutationSetOptions = {},
): Promise<MutationSetResult> {
  await initParser();
  // See `MutationSetOptions.emit`'s doc comment: only the `runSession` call site ever passes a
  // real emitter here, so every OTHER caller (scripts, itests, `cli.ts --dry-run`) keeps printing
  // to the console exactly as before.
  const emitOpt = options.emit;
  const warn = (code: string, message: string): void => {
    if (emitOpt !== undefined) {
      emitOpt({ type: "warning", code, message });
    } else {
      console.warn(message);
    }
  };
  const files: InstrumentedFile[] = [];
  /** Files with >=1 spec that no selector var can be injected into — reported once, below. */
  const skipped: NotInstrumentedFile[] = [];
  const snapshot = options.source;
  // R421: every discovered name is normalised to `/` HERE, once, and sorted in that form, so file
  // order, mutant ids, batches and every written `file` are the same on every platform. Reads go
  // through the RAW name (`readKeyOf`): a snapshot taken on Windows is keyed with `\`.
  const listed =
    snapshot !== undefined
      ? [...snapshot.keys()]
      : (await walkFiles(projectDir, { links: "refuse" })).files;
  // The `.al` / generated-file filter reads each name the way its platform does: only win32 treats
  // `\` as a separator. Off win32 `x\MutationFoo.al` is ONE name, not a generated `MutationFoo.al`,
  // so it reaches `discoveredRelPaths` and is refused by name instead of skipped without a word.
  const platform = options.platform ?? process.platform;
  const discovered = discoveredRelPaths(
    listed.filter((e) => isEnumeratedAl(e, platform)),
    platform,
  );
  const readKeyOf = new Map(discovered.map((d) => [d.rel, d.raw]));
  const entries = discovered.map((d) => d.rel);
  // R41: resolved BEFORE any file is read, so a typo'd pattern fails immediately rather than
  // after a full parse. `undefined` means "no narrowing" — distinct from an empty set, which
  // `admittedByOnly` refuses outright.
  const onlyAdmitted = admittedByOnly(entries, options.only ?? []);
  // R221: `--exclude` is SUBTRACTIVE and applied after `--only`, so the two compose in the one
  // order that reads the way people say it: "this subtree, except that folder". Resolved before
  // any file is read, exactly as `--only` and `--operator` are, so a typo fails immediately
  // rather than after a full parse.
  const excludedFiles = excludedByPatterns(entries, options.exclude ?? []);
  const admitted =
    onlyAdmitted === undefined && excludedFiles.size === 0
      ? undefined
      : new Set(
          (onlyAdmitted === undefined ? entries : [...onlyAdmitted]).filter(
            (rel) => !excludedFiles.has(rel),
          ),
        );
  if (admitted !== undefined && admitted.size === 0) {
    throw new Error(
      'every .al file was excluded from mutation, so there is nothing to measure. Refusing rather than reporting a null score, which reads as "nothing to fix".',
    );
  }
  // R127: resolved before any file is read too, so an unregistered operator name fails as
  // immediately as a typo'd `--only` pattern does. `undefined` means "every operator".
  const admittedOperators = admittedOperatorNames(options, [...operatorTiers.keys()]);
  const excludingOperators =
    (options.excludeOperators?.length ?? 0) > 0 || options.profile === "slim";
  const beyondSlim = exclusionsBeyondSlim(options.excludeOperators);
  // PR-209: `--profile slim` alone admits exactly what its walk produces, so its specs need no
  // narrowing pass and stay as the older default run left them (raw, deduped later per file).
  const slimAlone =
    options.profile === "slim" &&
    admittedOperators !== undefined &&
    JSON.stringify([...admittedOperators].sort()) ===
      JSON.stringify(slimOperatorNames([...operatorTiers.keys()]));
  const narrowsSpecs = admittedOperators !== undefined && !slimAlone;
  // R856: the operators this run WALKS. Opt-in ones only when `--operator` named them.
  // PR-209: under `--profile slim` the two default operators it leaves out are not walked either.
  const walkedOperators = allOperators.filter(
    (op) =>
      (op.optIn !== true || admittedOperators?.has(op.name) === true) &&
      !(options.profile === "slim" && SLIM_LEFT_OUT.includes(op.name)),
  );
  // Issue #19: a range naming no project `.al` file is refused before any file is read, like a
  // typo'd `--only` pattern: it would otherwise silently select nothing in that file.
  const lineRanges = options.lines;
  if (lineRanges !== undefined) {
    const known = new Set(entries.map((e) => normalizeRelPath(e).toLowerCase()));
    const unknown = [...new Set(lineRanges.map((r) => r.file))].filter(
      (f) => !known.has(f.toLowerCase()),
    );
    if (unknown.length > 0) {
      throw new Error(
        `the line filter names ${unknown.length} file(s) that are not .al files in this project: ${unknown.map((f) => `"${f}"`).join(", ")}. Paths are project-relative.`,
      );
    }
  }
  // Pass 1: parse every file — INCLUDING files `--only` excluded. Pass 2 (below) walks them
  // against ONE context built over all of them; see this function's doc comment for why the
  // context must be project-wide, and note that narrowing the PARSE set instead of the
  // spec-generation set would make `--only` change verdicts rather than just how many run.
  const parsed = await Promise.all(
    // Already sorted by `discoveredRelPaths`, in the `/` form.
    entries.map(async (rel) => {
      const raw = readKeyOf.get(rel);
      if (raw === undefined) {
        throw new Error(`generateMutationSet: ${rel} has no discovered file name to read`);
      }
      const bytes = snapshot?.get(raw);
      if (snapshot !== undefined && bytes === undefined) {
        throw new Error(`generateMutationSet: ${raw} is not in the source snapshot`);
      }
      // Buffer's decode, as `readFile(..., "utf8")` does: a BOM is kept, not stripped. The same
      // `decodeSource` `lethal explain --project` renders with (R274).
      const source =
        bytes !== undefined ? decodeSource(bytes) : await readFile(join(projectDir, raw), "utf8");
      return { path: rel, source, root: wrapRoot(parseAL(source)) };
    }),
  );
  const buildSymbols = await effectiveBuildSymbols(
    projectDir,
    options.preprocessorSymbols ?? [],
    snapshot,
    options.backend ?? { kind: "bcdev" },
  );
  // R378: every parsed file's arms, evaluated ONCE, before the context, so analyses that read
  // another file (a receiver table's trigger) see that file's arms too. The R214 loop below reads
  // the same map.
  const armsByRoot = new Map<ALSyntaxNode, ArmEvaluation>(
    parsed.map(({ source, root }) => [root, evaluateArms(root, source, buildSymbols)]),
  );
  // R565: a report outside the project is read from the dependency packages, lazily, by the hang
  // refusal (`crossWriters`); the reader keeps what it looked up for the report and the digest.
  const depReader = dependencyReportReader(options.dependencyPackageDirs ?? []);
  const ctx: SemanticContext = {
    ...buildSemanticContext(
      parsed.map(({ path, root }) => ({ path, root })),
      armsByRoot,
    ),
    dependencyReport: depReader.lookup,
  };
  const preprocExcluded: PreprocExcludedFile[] = [];
  const symbolsDetail = `symbols: ${buildSymbols.length > 0 ? buildSymbols.join(", ") : "none"}`;

  let excludedByOnly = 0;
  let excludedByExclude = 0;
  // R127: post-dedup sites the `--operator` filter dropped, and which admitted operators actually
  // contributed something. `producedAnywhere` counts a contribution in ANY considered file;
  // `producedInstrumentable` only in a file that can carry the selector var. The two are separate
  // so the "this operator deploys nothing" refusal below can tell "no sites at all" from "sites
  // only in files nothing can be injected into", which are different mistakes with different fixes.
  let excludedByOperator = 0;
  let excludedByLines = 0;
  const producedAnywhere = new Set<string>();
  const producedInstrumentable = new Set<string>();
  // R307: which operators found sites in a skipped file, and in each file refused whole, so the
  // barren-operator message names only the reasons that apply.
  const producedInSkipped = new Set<string>();
  const producedInRefused = new Map<string, Set<string>>();
  // Sites an operator claimed that are not inside executable AL — see the drop below. The total
  // feeds the warning; the per-file rows feed `SessionReport.declarativeSites` (R144), because a
  // bare total cannot tell a reader whether the refusal touched anything they care about.
  let nonExecutableSites = 0;
  const declarativeSites: DeclarativeSiteFile[] = [];
  // R447: hang-refused sites per file, and per admitted operator per file for the barren message.
  const hangRefused: HangRefusedFile[] = [];
  const hangRefusedByOperator = new Map<string, Map<string, number>>();
  // R307: the exact entries of refused files only. A deployed file's entries are built when the
  // ordinals are numbered (`identityOrdinalsOf`), not held across this loop (R400).
  const reservedIdentityEntries: IdentityEntry[] = [];
  const refusedFiles: RefusedFile[] = [];
  // R442: what the run numbers no ordinal for (`MutationSetResult.carryHidden`).
  const hiddenTuples: string[] = [];
  const hiddenFiles: string[] = [];
  const coarseOf = (spec: MutationSpec): string =>
    coarseIdentityTupleOf(identityFieldsOf(spec, ""));
  for (const { path: rel, source, root } of parsed) {
    // R41: excluded from MUTATION, not from the context above and not from the published app —
    // `prepareBatchProject` still copies this file into the batch dir verbatim.
    if (admitted !== undefined && !admitted.has(rel)) {
      hiddenFiles.push(rel); // R442: never walked, so its sites cannot be listed
      // R221: attributed to the flag that actually dropped it. One counter could not tell a caller
      // using BOTH flags which one removed a file, and the report reunites these with the patterns
      // that were given -- a count attributed to the wrong flag would send someone editing the
      // wrong pattern.
      if (excludedFiles.has(rel)) excludedByExclude++;
      else excludedByOnly++;
      continue;
    }
    // Built once per file (not per spec): a per-spec tree walk here would be
    // O(specs x nodes) on a file with many mutation sites. See
    // `buildSpanIndex`'s doc comment in @lethal/engine.
    const spanIndex = buildSpanIndex(root);
    // R214: sites in an arm this build compiles out are not generated, and a file whose directives
    // cannot be evaluated exactly as alc does is not mutated at all: no known-uncertain arm is scored.
    const arms = armsByRoot.get(root);
    if (arms === undefined) throw new Error(`R378: no arm evaluation for ${rel}`);
    const inactive = arms.kind === "decided" ? arms.inactive : [];
    let compiledOutHere = 0;
    const specs: MutationSpec[] = [];
    let declarativeInThisFile = 0;
    let caseLabelCollisionsHere = 0;
    const hangRefusedHere = new Map<string, number>();
    const carrierFile = canCarryMutationSelectorVar(root);
    visit(root, (node) => {
      for (const op of walkedOperators) {
        const targeted = op.targets(node, ctx);
        // R501: ONE dispatch-level hang refusal for every operator in `allOperators`, no exemption:
        // a site in open report-data-item code, or one that deletes or alters a bounded item's only
        // bound. Only a MUTABLE site: a declarative one (a report column's source) keeps its normal
        // path below, dropped and tallied as non-executable, so it is never counted here.
        // R500: not in a file whose kind cannot carry the selector var (an XMLport): its specs go to
        // the `skipped` row below, and a refusal here would drop them from both rows.
        const r501 =
          carrierFile &&
          targeted &&
          isMutableSite(node) &&
          (openItemHangRefuses(node, ctx, op.name) ||
            (op.name === CLOCK_SWAP && clockSwapHangs(node, ctx)));
        if (!targeted || r501) {
          // R447: a site a hang check refused (R196's loop-condition write, or R501 above), counted
          // only where this run would have mutated it: not compiled out, and admitted by
          // `--operator` and `--lines`.
          if (
            (r501 || op.refusesHangCapable?.(node, ctx) === true) &&
            !startsInInactiveArm(inactive, node.startIndex) &&
            (admittedOperators === undefined || admittedOperators.has(op.name)) &&
            (lineRanges === undefined ||
              spanTouches(lineRanges, rel, node.startPosition.row + 1, node.endPosition.row + 1))
          ) {
            hangRefusedHere.set(op.name, (hangRefusedHere.get(op.name) ?? 0) + 1);
          }
        } else {
          for (const spec of op.generate(node, ctx)) {
            if (startsInInactiveArm(inactive, spec.before.startIndex)) {
              compiledOutHere++;
              continue;
            }
            // Reject specs whose `before` isn't a real node in this file's
            // tree — coalescing (Layer 4.3) relies on mutation sites being
            // laminar, which a synthetic multi-node span could violate.
            const validation = validateSpec(spec, root, spanIndex);
            if (validation.ok && !isMutableSite(spec.before)) {
              // The node matched an operator's pattern but is not inside executable AL — an AL
              // page/report property (`SubPageLink`, a filter) parses as a comparison expression
              // while being declarative. Nothing can wrap it, and before this guard one such site
              // aborted the entire session at `buildComponents`. Dropped, and tallied so a silent
              // shrink of the mutant set is impossible.
              nonExecutableSites++;
              declarativeInThisFile++;
            } else if (validation.ok && caseLabelCollides(spec.before, spec.after.text)) {
              // R732: the mutated label would equal a sibling label (AL0402), which fails the
              // whole batch. Counted and named below, never a silent shrink.
              caseLabelCollisionsHere++;
            } else if (validation.ok) {
              specs.push(spec);
            } else {
              warn(
                "mutation-spec-rejected",
                `[lethal] rejected mutation spec from operator "${spec.operatorName}" ` +
                  `(before span ${spec.before.startIndex}..${spec.before.endIndex}): ${validation.error}`,
              );
            }
          }
        }
      }
    });
    if (caseLabelCollisionsHere > 0) {
      warn(
        "case-label-collision",
        `[lethal] ${rel}: ${caseLabelCollisionsHere} mutation(s) not generated: the changed case label would equal another label of the same case statement (alc AL0402). R732.`,
      );
    }
    // R144: recorded BEFORE the `specs.length === 0` bail below, deliberately. A page whose only
    // matched sites are declarative produces no spec at all, and that is exactly the file a reader
    // most needs named — dropping the row with the file would report zero for the project that has
    // the most of them.
    if (declarativeInThisFile > 0) {
      declarativeSites.push({
        file: rel,
        kinds: describeObjectKinds(root),
        sites: declarativeInThisFile,
      });
    }
    // R447: like R144's row, BEFORE every bail below, so a file whose only sites were refused is
    // still named. Not for an undecided file: its `preproc-undecided` row stands for every site in
    // it, and with its arms unknown a count would be a guess.
    if (hangRefusedHere.size > 0 && arms.kind !== "undecided") {
      let sites = 0;
      for (const [name, n] of hangRefusedHere) {
        sites += n;
        const perFile = hangRefusedByOperator.get(name) ?? new Map<string, number>();
        perFile.set(rel, n);
        hangRefusedByOperator.set(name, perFile);
      }
      hangRefused.push({ file: rel, kinds: describeObjectKinds(root), sites });
    }
    // R214: after the declarative row (so a refused file's declarative sites stay in that row,
    // counted once) and BEFORE the bail below (so a file whose only sites were compiled out or
    // refused is still recorded).
    if (arms.kind === "undecided") {
      warn(
        "preproc-arms-undecided",
        `[lethal] ${rel}: a preprocessor directive could not be evaluated exactly as alc does (${arms.reason}), so no mutant is generated in this file (${specs.length} site(s)). It is still compiled and published unchanged. R214.`,
      );
      // r3, I5: recorded even at 0 sites, so a refused file never vanishes from the report.
      preprocExcluded.push({
        file: rel,
        kinds: describeObjectKinds(root),
        sites: specs.length,
        reason: "preproc-undecided",
        detail: arms.reason,
      });
      // R442: walked under an undecided context, so a decided build may emit sites this walk
      // missed: hidden whole, not by tuple.
      hiddenFiles.push(rel);
      continue;
    }
    if (compiledOutHere > 0) {
      preprocExcluded.push({
        file: rel,
        kinds: describeObjectKinds(root),
        sites: compiledOutHere,
        reason: "compiled-out",
        detail: symbolsDetail,
      });
    }
    if (specs.length === 0) continue;
    // R127: narrow to the requested operators AFTER per-file dedup — see
    // `MutationSetOptions.operators` for why filtering first would resurrect a Tier-1 mutant that
    // a full run deletes. `dedupeSpecs` returns the surviving spec OBJECTS, so reference identity
    // is the join (the same technique `cli.ts`'s dry-run summary already uses).
    let fileSpecs = specs;
    if (admittedOperators !== undefined && narrowsSpecs) {
      const survivedDedup = new Set(dedupeSpecs(specs, tierOf));
      const selected: MutationSpec[] = [];
      for (const spec of specs) {
        if (!survivedDedup.has(spec)) continue; // a full run does not deploy this one either
        if (admittedOperators.has(spec.operatorName)) selected.push(spec);
        else excludedByOperator++;
      }
      fileSpecs = selected;
    }
    // Issue #19: after dedup and after the operator filter, so both stay strict subsets. Dedup is
    // re-run only when the operator filter has not already reduced to dedup survivors.
    if (lineRanges !== undefined) {
      const survivedDedup = narrowsSpecs ? undefined : new Set(dedupeSpecs(fileSpecs, tierOf));
      const selected: MutationSpec[] = [];
      for (const spec of fileSpecs) {
        if (survivedDedup !== undefined && !survivedDedup.has(spec)) continue;
        const first = spec.before.startPosition.row + 1;
        const last = spec.before.endPosition.row + 1;
        if (spanTouches(lineRanges, rel, first, last)) selected.push(spec);
        else {
          excludedByLines++;
          hiddenTuples.push(coarseOf(spec)); // R442: generated, numbered nothing
        }
      }
      fileSpecs = selected;
    }
    // PR-144: the withheld-kill recheck keeps exactly its own sites, after the line filter (which has
    // already reduced to dedup survivors); the others on those lines are numbered nothing, as above.
    if (options.exactSites !== undefined) {
      const exact = options.exactSites;
      const selected: MutationSpec[] = [];
      for (const spec of fileSpecs) {
        const key = recheckSiteKey({
          file: rel,
          startIndex: spec.before.startIndex,
          endIndex: spec.before.endIndex,
          operatorName: spec.operatorName,
          mutatedText: clipMutationText(spec.after.text),
        });
        if (exact.has(key)) selected.push(spec);
        else hiddenTuples.push(coarseOf(spec));
      }
      fileSpecs = selected;
    }
    if (fileSpecs.length === 0) continue;
    for (const spec of fileSpecs) producedAnywhere.add(spec.operatorName);
    if (!canCarryMutationSelectorVar(root)) {
      for (const spec of fileSpecs) producedInSkipped.add(spec.operatorName);
      skipped.push({ file: rel, kinds: describeObjectKinds(root), sites: fileSpecs.length });
      hiddenFiles.push(rel); // R442: numbered nothing; flips only with the object's kind
      continue;
    }
    // R307: the writer's own per-file PLAN (R-307 O6: `planOneFile`, every decision and every
    // throw, and no instrumented text), run once here as a trial. A `FileRefusedError` refuses
    // THIS file whole; anything else is a LethAL bug and still aborts the run. Only a refused file
    // has its exact identity entries computed here, to reserve them: a header-rule refusal (no
    // object name) has none, and records loose tuples instead (fail closed, I3). The trial runs
    // the same header rule (`objectHeadersOf` + `attributeHeader`), so a file it accepts always
    // has entries (R400: they are built at numbering time, not here).
    const deduped = dedupeSpecs(fileSpecs, tierOf);
    try {
      planOneFile(
        { path: rel, source, root },
        deduped,
        assignMutantIds(new Map([[rel, deduped]])).get(rel) ?? [],
      );
    } catch (e) {
      if (!(e instanceof FileRefusedError)) throw e;
      const { file, shape, objects, lines } = e;
      let entries: IdentityEntry[] | undefined;
      try {
        entries = identityEntriesOf(rel, source, deduped);
      } catch (err) {
        if (!(err instanceof FileRefusedError)) throw err;
        if (err.shape !== "no-header" && err.shape !== "site-before-header") throw err;
      }
      producedInRefused.set(file, new Set(fileSpecs.map((spec) => spec.operatorName)));
      if (entries !== undefined) reservedIdentityEntries.push(...entries); // a number, no row
      refusedFiles.push({
        file,
        shape,
        ...(objects !== undefined ? { objects } : {}),
        ...(lines !== undefined ? { lines } : {}),
        kinds: describeObjectKinds(root),
        sites: deduped.length,
        ...(entries === undefined ? { coarseTuples: deduped.map(coarseOf) } : {}),
      });
      if (entries === undefined) hiddenTuples.push(...deduped.map(coarseOf));
      continue;
    }
    // Only AFTER the trial: an operator whose only sites sit in refused files deploys nothing.
    for (const spec of fileSpecs) producedInstrumentable.add(spec.operatorName);
    files.push({ path: rel, source, root, specs: fileSpecs });
    for (const r of reachLatchRefusals(fileSpecs)) {
      warn(
        "reach-latch-refused",
        r.cause === "trigger-preamble"
          ? `[lethal] ${rel}: ${r.member}'s header and var section are both split by #if (preproc_split_trigger_preamble), and no reach latch is placed in that shape, so its ${r.sites} site(s) carry no reach marker (reachGrain "unplaced", reach not-decided, never unreached). R877.`
          : r.cause === "preamble"
            ? `[lethal] ${rel}: ${r.member}'s var section is split together with its header (preproc_split_procedure_preamble: each #if arm holds its own procedure header and its own var section, if any, and one body follows the #endif), and not every arm's header end (its parameter list's ")", the return type, or a ";" after either) was found, so no reach latch is declared there: its ${r.sites} site(s) carry no reach marker (reachGrain "unplaced", reach not-decided, never unreached). R316.`
            : r.cause === "unparsed"
              ? `[lethal] ${rel}: ${r.member}'s var section did not parse cleanly (tree-sitter-al left an ERROR or missing node between the header and begin), so no reach latch is declared there: its ${r.sites} site(s) carry no reach marker (reachGrain "unplaced", reach not-decided, never unreached). R313.`
              : `[lethal] ${rel}: ${r.member}'s var section is split by #if (preproc_conditional_var_block), and the token before that #if is not the end of its header (the parameter list's ")", the return type, or a ";" after either), so no reach latch is declared there: its ${r.sites} site(s) carry no reach marker (reachGrain "unplaced", reach not-decided, never unreached). R303.`,
      );
    }
  }
  // R307 section 5: refusing only when nothing is left to measure. A plain Error (exit 1).
  if (refusedFiles.length > 0 && files.length === 0) {
    // R399: files left out for an undecided `#if` (R214) are named too, so the message covers
    // everything that left nothing to measure. An undecided-ONLY project does not reach here.
    const undecided = preprocExcluded.filter((f) => f.reason === "preproc-undecided");
    throw new Error(
      `nothing is left to measure: no file with mutation sites could be instrumented, and ${refusedFiles.length} file(s) were refused whole at instrumentation (R307): ${refusedFiles.map(formatRefusal).join(" | ")}${
        undecided.length > 0
          ? `; ${undecided.length} more file(s) were left out for an undecided #if (R214): ${undecided.map((f) => f.file).join(", ")}`
          : ""
      }`,
    );
  }
  // R127: an operator that contributes no deployable mutant is refused, for the same reason a
  // `--only` pattern matching no file is. A run that quietly dropped it would publish, run a whole
  // baseline and report a null score with no failures — "nothing to fix" rather than "that
  // operator finds nothing here". Empty-vs-empty agreement is this project's signature bug.
  // R832: `--exclude-operator` admits every other operator, so one with no site here is normal.
  // Only a run left with nothing at all is refused. Leaving out an operator with no site loses
  // nothing, so unlike `--exclude` that is not refused.
  // PR-209: not under `--profile slim`, which IS the older default run, and that run never refused
  // an empty set here (the run itself refuses one later, as it always did). Exclusions beyond
  // slim's own still refuse an empty set.
  if (
    excludingOperators &&
    (options.profile !== "slim" || beyondSlim.length > 0) &&
    producedInstrumentable.size === 0
  ) {
    throw new Error(
      `no deployable mutation site is left in this scope with --exclude-operator ${options.excludeOperators?.join(", ")}.`,
    );
  }
  if (admittedOperators !== undefined && !excludingOperators) {
    const barren = [...admittedOperators].filter((n) => !producedInstrumentable.has(n)).sort();
    if (barren.length > 0) {
      const named = barren.map((n) => `"${n}"`).join(", ");
      const uninstrumentableOnly = barren.filter((n) => producedAnywhere.has(n)).sort();
      // R307: each reason only when a file of that kind held one of these operators' sites. A
      // refused file is named HERE: the run stops before its warning or any report exists.
      const where: string[] = [];
      if (uninstrumentableOnly.some((n) => producedInSkipped.has(n))) {
        where.push("files no selector var can be injected into (see the skip list above)");
      }
      const refusedHere = refusedFiles.filter((r) =>
        uninstrumentableOnly.some((n) => producedInRefused.get(r.file)?.has(n) === true),
      );
      if (refusedHere.length > 0) {
        where.push(
          `files refused whole at instrumentation (R307): ${refusedHere.map((r) => `${r.file} (${r.shape})`).join(", ")}`,
        );
      }
      const nuance =
        uninstrumentableOnly.length > 0
          ? ` ${uninstrumentableOnly.map((n) => `"${n}"`).join(", ")} DID find sites, but only in ${where.join(" or in ")}, so nothing would deploy.`
          : "";
      // R447: an operator whose sites a hang check refused (R196 or R501) DID find sites; say
      // where, as R307 does.
      const hangNuance = barren
        .flatMap((n) => {
          const perFile = hangRefusedByOperator.get(n);
          if (perFile === undefined) return [];
          const where = [...perFile].map(([f, c]) => `${f} (${c})`).join(", ");
          return [
            ` "${n}" had site(s) refused as hang-capable (each writes a variable an enclosing loop's condition reads, R196, is a call that loop's progress may rest on, R830, or is code of an unbounded report data item or a bounded item's only bound, R487/R501): ${where}.`,
          ];
        })
        .join("");
      throw new Error(
        `--operator ${barren.length === 1 ? "matched no deployable mutation site for operator" : "matched no deployable mutation site for operators"} ${named} in this project${admitted !== undefined ? " (within the --only scope)" : ""}.${nuance}${hangNuance} Refusing rather than running with a smaller mutant set than asked for, which would report a score for a scope that was never measured.`,
      );
    }
  }
  // Issue #19: a line filter that keeps nothing is refused, like an operator that finds nothing: a
  // run would otherwise publish and baseline to report a null score for lines that hold no mutant.
  if (lineRanges !== undefined) {
    if (files.length === 0) {
      // Exit 8 says "nothing to mutate", which CI reads as a pass. It must not cover lines whose
      // sites LethAL refused: `hangRefused` and `skipped` are already cut to the given lines; an
      // undecided `#if` file is cut to the files the ranges name.
      const refusedOnLines: string[] = [];
      const hangSites = hangRefused.reduce((n, h) => n + h.sites, 0);
      if (hangSites > 0) refusedOnLines.push(`${hangSites} hang-capable site(s) refused`);
      for (const s of skipped) refusedOnLines.push(`${s.file} cannot carry the selector`);
      for (const f of preprocExcluded) {
        if (f.reason === "preproc-undecided" && spanTouches(lineRanges, f.file, 1, 1e9)) {
          refusedOnLines.push(`${f.file} left out for an undecided #if`);
        }
      }
      if (refusedOnLines.length > 0) {
        throw new Error(
          `the line filter (${lineRanges.length} range(s)) kept no deployable mutation site, but LethAL refused code on those lines: ${refusedOnLines.join("; ")}. These lines were NOT measured, so this is not "nothing to mutate".`,
        );
      }
      // R1079: exit 8 and its own envelope code, so CI can read "nothing to mutate" as a pass.
      throw classify(
        new NoMutableLinesError(
          `the line filter (${lineRanges.length} range(s)) kept no deployable mutation site${admitted !== undefined ? " within the --only scope" : ""}: none of the given lines holds a mutant. Refusing rather than reporting a score for nothing.`,
        ),
        {
          code: "NO_MUTABLE_LINES",
          category: "validation",
          nextSteps: [
            "Nothing in the selected lines can be mutated, so there is nothing to score: in CI, treat exit 8 as a pass. To test more, widen --lines or --changed-since.",
          ],
        },
      );
    }
    warn(
      "line-narrowed-run",
      `[lethal] the line filter narrowed this run to ${lineRanges.length} line range(s); ${excludedByLines} mutation site(s) on other lines were excluded. The score below covers those lines ONLY — it is not a project score.`,
    );
  }
  // R307 section 3 (fail closed, I3): a header-rule refusal reserved no exact entry, so a deployed
  // mutant sharing one of its coarse tuples (R442) may hold a key a prior run gave a site of the
  // refused file. Counted here, per refused file; `runSession` turns carry off for each such mutant.
  if (refusedFiles.some((r) => r.coarseTuples !== undefined)) {
    const deployedCoarse = files.flatMap((f) => dedupeSpecs(f.specs, tierOf).map(coarseOf));
    for (const [i, r] of refusedFiles.entries()) {
      if (r.coarseTuples === undefined) continue;
      const coarse = new Set(r.coarseTuples);
      const count = deployedCoarse.filter((t) => coarse.has(t)).length;
      if (count === 0) continue;
      refusedFiles[i] = { ...r, carryDisabled: count };
      warn(
        "identity-carry-disabled",
        `[lethal] ${r.file} was refused (${r.shape}) and has no object name to reserve its sites under, so ${count} mutant(s) elsewhere that share a site shape with it carry no verdict from an earlier run this session: --skip-known-survivors does not skip them, --resume does not carry them, and no equivalence mark applies. A mutant an earlier run stranded on is still skipped (R53), so nothing that hung before runs again. This run records the refused file's site shapes, so the next run without this refusal re-measures these mutants once more (their keys here may name another mutant there), and only the run after that carries them (R442). Keep any equivalence mark that reads stale this run: the marks file is untouched and the mark applies again once the refusal is gone (R307).`,
      );
    }
  }
  if (refusedFiles.length > 0) {
    const where = refusedFiles.map((r) => `${r.file} (${r.shape}, ${r.sites} site(s))`).join(", ");
    warn(
      "instrumentation-refused-files",
      `[lethal] refused ${refusedFiles.length} file(s) whole at instrumentation; they run unmutated and the score covers the other files only: ${where}.`,
    );
  }
  if (skipped.length > 0) {
    const total = skipped.reduce((n, s) => n + s.sites, 0);
    const detail = skipped.map((s) => `${s.file} (${s.kinds}, ${s.sites} site(s))`).join(", ");
    // The carrier list is READ from @lethal/schemata, never restated here. This message said
    // "only a codeunit or a table" for two releases after R40 added page/report and R30 added the
    // two extension kinds, so a user hitting it was told a reason that was no longer true.
    const carriers = CARRIER_KINDS.map((k) => k.replace(/_declaration$/, "")).join(", ");
    const why = `only ${carriers} can carry the injected \`var MutationSelector: Codeunit "Mutation Selector";\` declaration, so a guard in any other object kind cannot compile (AL0118). Not mutated; published unchanged`;
    warn(
      "not-instrumentable-files-skipped",
      `[lethal] skipped ${skipped.length} file(s) holding ${total} mutation site(s): ${why}: ${detail}.`,
    );
  }
  const compiledOut = preprocExcluded.filter((f) => f.reason === "compiled-out");
  if (compiledOut.length > 0) {
    const total = compiledOut.reduce((n, f) => n + f.sites, 0);
    const listed = compiledOut.slice(0, 5).map((f) => `${f.file} (${f.sites})`);
    warn(
      "compiled-out-sites",
      `[lethal] ${total} site(s) in ${compiledOut.length} file(s) sit in #if arms this build compiles out (${symbolsDetail}), so no mutant was generated there (R214): ${listed.join(", ")}${compiledOut.length > 5 ? ", ..." : ""}.`,
    );
  }
  if (nonExecutableSites > 0) {
    const where = declarativeSites.map((d) => `${d.file} (${d.kinds}, ${d.sites} site(s))`);
    warn(
      "non-executable-sites-dropped",
      `[lethal] dropped ${nonExecutableSites} matched site(s) that are not inside executable AL (declarative page/report properties, which parse as the same expression shapes statements do). They cannot be wrapped and are not mutants: ${where.join(", ")}.`,
    );
  }
  if (excludedByOnly > 0) {
    // R221: NAME the flag that actually narrowed. One counter serves both because both mean the
    // same thing to a reader of the score -- this file contributed no mutants because the caller
    // said so -- but a message crediting `--only` for an `--exclude` narrowing would send someone
    // looking at the wrong flag, and the whole point of the sentence is to say why the score is
    // not a project score.
    const usedOnly = (options.only ?? []).length > 0;
    const usedExclude = (options.exclude ?? []).length > 0;
    const flag =
      usedOnly && usedExclude ? "--only with --exclude" : usedExclude ? "--exclude" : "--only";
    warn(
      "only-narrowed-run",
      `[lethal] ${flag} narrowed this run to ${entries.length - excludedByOnly}/${entries.length} .al file(s); ${excludedByOnly} file(s) contributed no mutants. The score below covers the narrowed set ONLY — it is not a project score.`,
    );
  }
  if (admittedOperators !== undefined) {
    warn(
      "operator-narrowed-run",
      options.profile === "slim"
        ? `[lethal] --profile slim left out ${SLIM_LEFT_OUT.join(", ")} (default operators since PR-209; not walked at all${beyondSlim.length > 0 ? `, and --exclude-operator left out more: ${excludedByOperator} mutation site(s) excluded` : ""}). The score below does not cover them — it is not a full-default score.`
        : excludingOperators
          ? `[lethal] --exclude-operator left out ${options.excludeOperators?.join(", ")}: ${excludedByOperator} mutation site(s) were excluded. The score below does not cover them — it is not a project score.`
          : `[lethal] --operator narrowed this run to ${[...admittedOperators].sort().join(", ")}; ${excludedByOperator} mutation site(s) from other operators were excluded. The score below covers those operators ONLY — it is not a project score.`,
    );
  }
  // R565: read once every lookup this generation made is done.
  const dependencyReportSources = depReader.records();
  for (const r of dependencyReportSources)
    if (r.outcome !== "ok")
      warn("dependency-report-source-unavailable", dependencySourceWarning(r));
  return {
    dependencyReportSources,
    dependencySourceSha256: dependencySourceDigest(dependencyReportSources),
    files,
    duplicateObjects: duplicateObjectRefusals(
      parsed.map(({ path, root }) => {
        const arms = armsByRoot.get(root);
        return { path, keys: arms === undefined ? [] : activeObjectKeys(root, arms) };
      }),
    ),
    skipped,
    totalFiles: entries.length,
    excludedByOnly,
    excludedByExclude,
    excludedByOperator,
    excludedByLines,
    declarativeSites,
    hangRefused,
    reservedIdentityEntries,
    refusedFiles,
    preprocExcluded,
    buildSymbols,
    carryHidden: { tuples: [...new Set(hiddenTuples)].sort(), files: hiddenFiles.sort() },
  };
}

export interface SessionConfig {
  readonly backend: ExecutionBackend;
  readonly store: ResultsStore;
  readonly projectDir: string; // target AL project (source of truth)
  /**
   * R205: the `readTargetSource` snapshot `runFromCli` took before any other reader, so the
   * `--changed-since` lines, the coverage guard and the build all see one source. Absent, the
   * session reads its own before its first reader.
   */
  readonly source?: ReadonlyMap<string, Buffer>;
  readonly testDir: string;
  readonly instrumentedDir: string; // scratch output dir for schemata writes
  /**
   * R363: the run's own output files (the results database with its `-wal`, `-shm` and `-journal`
   * sidecars, `--out`, `--progress-out`), which `prepareBatchProject` must not copy into a batch
   * dir when they sit inside the project. Absent means none.
   */
  readonly excludeOutputs?: readonly string[];
  /**
   * R668: the run's `--config` file. A project file that IS this file (same device and inode,
   * whatever its name or path) is never copied into a batch. Absent means none.
   */
  readonly configPath?: string;
  readonly selectorIds: SelectorConfig;
  readonly baselineTimeoutMs?: number; // default 120000
  readonly skipKnownSurvivors?: boolean;
  /**
   * R41: glob patterns naming which project files may contribute mutants (`--only`). Absent means
   * the whole project. See `MutationSetOptions.only` — the narrowing applies to spec generation
   * only; every file is still parsed into the semantic context, still compiled, still published.
   */
  readonly only?: readonly string[];
  /** R221 — glob patterns whose files contribute NO mutants. See `MutationSetOptions.exclude`. */
  readonly exclude?: readonly string[];
  /** R832: `--exclude-operator`. See `MutationSetOptions.excludeOperators`. */
  readonly excludeOperators?: readonly string[];
  /** PR-209: `--profile slim`. See `MutationSetOptions.profile`. */
  readonly profile?: "slim";
  /**
   * R127: operator names allowed to contribute mutants (`--operator`). Absent means every
   * registered operator. See `MutationSetOptions.operators`.
   *
   * Like `only` and unlike `testsOnly`, this narrows the MUTANT SET and cannot change a verdict:
   * it is applied after per-file dedup, so what it deploys is a strict subset of what an
   * unfiltered run would deploy, mutant for mutant.
   */
  readonly operators?: readonly string[];
  /** Issue #19: line ranges a mutant must touch. See `MutationSetOptions.lines`; like `operators`,
   *  this narrows the mutant set and cannot change a verdict. */
  readonly lines?: readonly LineRange[];
  /** GH-25: where `--changed-since`'s part of `lines` came from. Present exactly when
   *  `--changed-since` was given; it does not select anything by itself, `lines` does. */
  readonly changedSince?: ChangedSinceSource;
  /**
   * R45: glob patterns naming which TEST files may run (`--tests-only`). Absent means the whole
   * suite. Narrows the baseline — the phase `only` does not touch and where a real project's run
   * time goes. See `DiscoverOptions.only` for why this one can change verdicts and `only` cannot.
   */
  readonly testsOnly?: readonly string[];
  /**
   * R745: `Codeunit.Method` names of single tests to leave out of the run (`--exclude-test`), bcdev
   * only. They never run, at baseline or against a mutant, so a mutant only they kill reads
   * `survived` or `no-coverage`; the report says so (`tests-narrowed`, `excludedTests`).
   */
  readonly excludeTests?: readonly string[];
  /**
   * PR-583 (R1292): `--bcdev-warm-up <Codeunit.Method>`, bcdev only. Before each baseline that runs live, this one test
   * runs once, unmutated, as a throwaway: no baseline row, no verdict reads it, not in the resume fingerprint. Resolved
   * against the suite before `--exclude-test`, so an excluded test may serve. Logged (`baseline-warm-up`) and listed in
   * the report (`baselineWarmUps`). Spec docs/superpowers/specs/2026-12-01-pr583-bcdev-warm-up.md.
   */
  readonly bcdevWarmUp?: string;
  /**
   * PR-307 (R1168): the session kind the user's CI runs (`lethal.config.json`'s `ciSessionKind`, validated at load). NO
   * DEFAULT: unset, a run whose FINAL test list holds a session-kind-sensitive test is refused (`SessionKindUnsetError`).
   * Set, such tests are labelled in the report (`sessionKindSensitiveTests`) and `session-kind-mismatch` marks a backend of
   * the other kind. Labels only.
   */
  readonly ciSessionKind?: SessionKind;
  /**
   * PR-212 (R1113): run the test methods that write the Company table. By default a bcdev run (envtool too) LEAVES
   * THEM OUT by name (`excludedTests`, reason `company-write`; `tests-narrowed`), and a no-coverage mutant in an
   * object they name is `error` / `left-out-test-reach`. al-runner-v3 never leaves them out.
   */
  readonly keepCompanyTests?: boolean;
  /**
   * PR-479: the experimental opt-in. `runSession` refuses a bcdev-client backend unless this is `true`, so a caller
   * that builds the backend by hand cannot skip the `--experimental-client-mode` gate (`BcdevClientExperimentalError`).
   */
  readonly experimentalClientMode?: boolean;
  /**
   * PR-144, the withheld-kill recheck's nested session only: `Codeunit.Method` names; the suite is cut to
   * exactly these, after `--tests-only`. Sound only where each test runs alone, so it is refused unless the
   * backend runs method isolation. A name matching no test is refused.
   */
  readonly keepOnlyTests?: readonly string[];
  /** PR-144, the nested session only: see `MutationSetOptions.exactSites`. */
  readonly exactSites?: ReadonlySet<string>;
  /**
   * PR-171 (R1122, `--confirm-from`): deploy only the mutants a v3 report selected (its noted
   * survivors, its R609 no-coverage rows, and a seeded sample of unnoted survivors). The CLI reads the
   * file; this holds its parsed JSON and the sha256 of its bytes. The filter runs after identity
   * ordinals are numbered over the full set (see `narrowToConfirmed`), and every refusal is made
   * before anything is deployed. Refused beside `skipKnownSurvivors`, `resume` and `exactSites`.
   */
  readonly confirm?: {
    readonly inputPath: string;
    readonly input: unknown;
    readonly inputSha256: string;
    readonly sample?: number;
    readonly seed?: string;
  };
  /**
   * PR-556 (R1279, `--hybrid-from`): EXPERIMENTAL, non-authoritative. Deploy the full set as usual; after each batch's
   * baseline and coverage split, gate every mutant against this al-runner-v3 report (`hybrid-gate.ts`) and run on BC
   * only the rows the gate does not trust, plus the seeded audit draw. Trusted rows are never recorded (no verdict, no
   * store row); the `hybrid-batch-gated` event records each decision for `lethal hybrid-merge`. Refused beside
   * `confirm`, `skipKnownSurvivors` and `exactSites`, and on any backend but bcdev.
   */
  readonly hybrid?: {
    readonly inputPath: string;
    readonly input: unknown;
    readonly inputSha256: string;
    readonly audit: number;
    readonly seed: string;
    /** TESTS ONLY: replaces the committed proven list (`hybrid-proven-configs.json`). The CLI never sets it. */
    readonly proven?: readonly string[];
  };
  /**
   * PR-144 (`alRunnerV3.recheckWithheldKills`): after the main pass, re-run this session's withheld-kill
   * rows through `runner` (a nested session on a method-isolation backend) as its own step, with its own
   * budget, and replace each by a `mutant-rechecked` event. Absent: no recheck.
   */
  readonly recheck?: { readonly budgetSeconds: number; readonly runner: RecheckRunner };
  /**
   * PR-537 (R1269 (b)), al-runner v3 only: after the main pass (and `recheck`), re-run each `survived` row whose covering
   * codeunits include a shaped test codeunit (`shaped`, from `isolation-shape.ts`) in a nested `method` session
   * (`runner`, the same kind as `recheck`'s), and turn a nested kill into `killed`, marked. `skipped`: why it does not run
   * (an explicit `"isolation": "test"` or `"method"`), reported. Absent: no recheck and no report field.
   */
  readonly shapedRecheck?: {
    readonly shaped: ReadonlyMap<string, TestCodeunitShape>;
    readonly unparsed: readonly string[];
    readonly budgetSeconds: number;
    readonly runner: RecheckRunner;
    readonly skipped?: string;
  };
  /**
   * R44: maximum injected guards per published artifact — see `PlanOptions.maxGuardsPerBatch`.
   * Absent means one artifact for everything, which is not publishable for a real app.
   */
  readonly maxGuardsPerBatch?: number;
  /**
   * R47: floor for a mutant run's time budget, in milliseconds. Absent means
   * `MIN_MUTANT_BUDGET_MS`.
   *
   * The effective budget stays `max(2 x that test's baseline duration, this value)` — this raises
   * the FLOOR, it does not cap anything. A test whose baseline is already slow keeps its generous
   * `2 x`; what this fixes is the fast-baseline/slow-mutant pair, where `2 x` is tiny and the
   * hardcoded 30 s floor was the only thing standing between a real suite and an aborted session.
   */
  readonly mutantTimeoutMs?: number;
  /**
   * R912 (`--time-budget <seconds>`): once this many seconds of the session are used, no new window
   * or mutant is scheduled; work in flight ends, and the report is written without the mutants not
   * reached. The run is not finished, so `--resume` continues it. Checked before each window and each
   * live mutant. Only a prefetch request's deadline is clamped to the time left; a live request never
   * is. A positive integer.
   */
  readonly timeBudgetSeconds?: number;
  /**
   * R955, test seam: registers the handler that spends the time budget on SIGTERM or SIGINT and
   * returns its remover (called when the session ends). Defaults to `registerProcessStopSignal`.
   * PR-277: `again` is the second signal's action (abandon the recheck, close the daemons).
   */
  readonly registerStopSignal?: (stop: () => void, again: () => void) => () => void;
  /** R912, test seam: the clock `timeBudgetSeconds` reads. Defaults to the monotonic `monoNow` (PR-252). */
  readonly clockMs?: () => number;
  /**
   * R53 (`--stop-hung-sessions`), OPT-IN, default off.
   *
   * A mutant that makes a test never terminate cannot be scored today: the client aborts at its
   * budget, and an abort is ambiguous (BC may still be executing), so it quarantines the tier and
   * blocks every mutant behind it — 125 of 138 on Document Output.
   *
   * With this on, the request is held open at the budget and the server is asked to STOP THE
   * SESSION running that mutant; BC then answers the held request with a 408 naming the stop, and
   * that answer — not the stop call's own return value — is what makes the run scoreable
   * (`timeout-killed`).
   *
   * It is opt-in because it ENDS A SESSION ON THE USER'S BC SERVER. LethAL only ever targets a
   * session id its own run recorded for its own attempt, under the lease fence and behind a
   * server-side tombstone check — but the id cannot be independently verified (`Active Session` is
   * unusable from a web-service session, measured), so accepting that residual risk is the user's
   * call, not the tool's.
   *
   * R658: the flag governs MUTANT runs only. An UNMUTATED run (a baseline test, a kill confirm, a
   * warm replay) that overruns is stopped regardless: abandoned, it keeps running on the server
   * and its op blocks the lease until an NST restart (measured), which is worse for the user than
   * the same residual risk.
   */
  readonly stopHungSessions?: boolean;
  /**
   * PR-472 (R197, R1174), `--no-kill-ledger`, OPT-IN, bcdev only. `false` turns the kill ledger's
   * test order off for the run: every mutant's covering tests go in the no-ledger order, so R1174's
   * re-walk is never asked for. Verdicts may differ from the default in either direction: the flag
   * uses one fixed order (narrowest first, then name), the same for every mutant and free of earlier
   * kills; the default reorders by earlier kills. `killingTest` and the cost also move. Such a run neither lends to nor
   * borrows from a default run (history, resume). Absent: today's ledger order. Any other backend
   * refuses it by name.
   */
  readonly killLedger?: false;
  /**
   * PR-466 (R1228, r5), `--tier-slowdown-stop`, OPT-IN, bcdev only. `true`: a tier-slowdown trigger STOPS the session
   * (a spent budget, the window dropped, resumable). Absent: the monitor only SHADOWS (an event and a report field,
   * nothing else). In the run's identity only when on, and a `--resume` across the flag is refused by name. Any other
   * backend refuses it by name.
   */
  readonly tierSlowdownStop?: true;
  /**
   * R198: how a mutant's covering tests are dispatched on a backend that has `runMany`.
   * `maxMethodsPerCall` caps one call (default unbounded; the gates force chunking with 2);
   * `requestCeilingMs` bounds one call (default `REQUEST_CEILING_MS`). `enabled: false` keeps
   * the sequential loop byte-for-byte. Absent means enabled with the defaults.
   */
  readonly groupRuns?: {
    readonly enabled?: boolean;
    readonly maxMethodsPerCall?: number;
    readonly requestCeilingMs?: number;
  };
  /** PR-606: `LETHAL_BC_REACH_PRUNE` plan or shadow (bc-reach-prune.ts), already refused where it cannot run. */
  readonly bcReachPrune?: BcReachPruneSettings;
  /**
   * R172 proposal 3: the reader's equivalence rulings, already parsed and validated by the caller.
   *
   * Carried here ONLY so the report can match them against the finished verdicts. Nothing in the
   * run reads them: a mark must never change what is executed or how anything is scored, or a JSON
   * file a reader edits would be able to move a measurement.
   */
  readonly equivalenceMarks?: readonly EquivalenceMark[];
  /**
   * R101(c): the AL preprocessor symbols the backends were built with, carried here ONLY so the
   * report can say which branch of the target it measured.
   *
   * `runSession` does not use them for anything — the compile paths already have them
   * (`ArtifactCompilerConfig.preprocessorSymbols`, `AlRunnerConfig.preprocessorSymbols`). Passing
   * them again looks redundant and is not: the report is the only artifact anyone reads afterwards,
   * and a report that cannot say which symbols were defined cannot say which program was scored.
   * Measured 2026-08-09: an undefined symbol does not fail the compile, it silently selects the
   * other branch.
   */
  readonly preprocessorSymbols?: readonly string[];
  /**
   * R900: the assembly probing paths the backends' alc was given. Like `preprocessorSymbols`, the
   * compile paths already have them; carried here for the resume fingerprint only (when non-empty).
   */
  readonly assemblyProbingPaths?: readonly string[];
  /**
   * R19: work that must happen AFTER the lease is held and before anything is measured.
   *
   * Today that is exactly one thing — publishing the target's test apps (`envTool.publishApps`).
   * Pre-lease, a concurrent LethAL session can republish one mid-run, and nothing detects it: the
   * attestation fence covers the TARGET artifact, not the test app, so the swap is invisible to
   * every verdict the run produces.
   *
   * Deliberately a HOOK rather than a `publishApps` field on this config: `runSession` has no
   * business knowing what an env tool is, and the env-tool session already owns the publisher, its
   * credentials and its serializer. This is the seam, not the implementation.
   *
   * Absent on every path that has no such work (bcdev without an env tool, al-runner, every unit
   * test), and absent is not the same as "nothing to publish" — the env-tool session always
   * supplies the callback, which is a no-op when no apps are configured.
   */
  readonly afterLeaseAcquired?: () => Promise<void>;
  /**
   * R403 phase B: the local `.app` files `afterLeaseAcquired` publishes, in publish order
   * (`envTool.publishApps`). The one whose manifest names the test app (name and publisher, against
   * the test `app.json`) is the test app the session RUNS, so its compiled membership decides the
   * suite and is checked after the hook, under the lease. Absent, or no file matching: the
   * pre-lease R139 download is the package that runs. Set by `afterLeaseAcquiredFor` (cli.ts).
   */
  readonly afterLeaseAcquiredPublishes?: readonly string[];
  /**
   * R48: opt out of the large-run pre-flight refusal — see `LARGE_RUN_MUTANT_THRESHOLD`.
   */
  readonly allowLargeRun?: boolean;
  /**
   * R47: resume an aborted prior run in this same database, skipping the EXECUTION of mutants it
   * already scored. `"last"` selects the most recent unfinished run matching this session's
   * configuration fingerprint; a number names one explicitly. Absent means a fresh run.
   *
   * Parse and instrument still happen for every batch. A batch with at least one mutant left to
   * execute is deployed; its baseline is re-run unless a prior run's COMPLETED baseline for the
   * same instrumented source and the same test app is on record (`baseline-snapshot.ts`), in
   * which case that baseline's verdicts, coverage and durations are reused. A batch whose every
   * mutant carries a prior verdict WITH its persisted coverage facts is recorded from the
   * database instead, with no deploy and no baseline (R192). See `resume.ts`.
   */
  readonly resume?: "last" | number;
  /**
   * R565: dependency package folders the config names (bcdev and envtool: `packageCachePath`),
   * searched after al-runner's provisioned platform apps and the backend's own
   * (`ExecutionBackend.dependencyPackageDirs`). See `MutationSetOptions.dependencyPackageDirs`.
   */
  readonly dependencyPackageDirs?: readonly string[];
  /**
   * R53: re-run mutants a prior run stranded the tier on, instead of skipping them.
   *
   * Off by default because the measured cause is a NON-TERMINATING mutant, which reproduces every
   * time and blocks every mutant behind it. Worth turning on when the strand is believed to have
   * been environmental (a network blip, a restarted container) rather than the mutant itself.
   */
  readonly retryStranded?: boolean;
  // createRun placeholder only. For an authoritative (publishing) backend, a successful deploy
  // corrects the run row via store.recordArtifact with the version actually compiled
  // (reserveAppVersion) — this value never survives past that point. For a deploy:"none" backend
  // (al-runner), deploy() never returns a CompiledArtifact (see AlRunnerBackend.deploy's doc
  // comment), so recordArtifact never fires and THIS is what durably lands in the row;
  // runSession falls back to the project's own app.json version for that case when unset (see
  // readAppVersionBestEffort) rather than the meaningless "0.0.0.0" default.
  readonly appVersion?: string;
  /** Default 1. R671: more than 1 is refused by name for every backend (no fan-out exists). */
  readonly workers?: number;
  /** PR-466: where the tier-slowdown monitor's session-end arming line goes (a console line, not an event). Default `console.warn`. */
  readonly tierSlowdownLine?: (line: string) => void;
  /** PR-466: test seam for the host readers (`/proc/pressure/cpu` some avg60, `/proc/loadavg` load1). `null` is "unreadable". */
  readonly tierSlowdownHost?: {
    readonly psi?: () => number | null;
    readonly load1?: () => number | null;
    /** PR-589 (R1293): the suspend log's verdict on a wall-clock window (default: `cachedSleepJudge()`). */
    readonly sleep?: (startWallMs: number, endWallMs: number) => SleepVerdict | undefined;
    /** PR-589: the wall clock for the suspend log (default `Date.now`). */
    readonly wallNow?: () => number;
  };
  /** Machine-local durable-quarantine base directory (spec §9). Defaults to
   *  `~/.lethal/quarantine` via `defaultQuarantineDir()` when omitted; tests inject a scratch dir
   *  so quarantine state never leaks across test runs or into the real user's home directory. */
  readonly quarantineDir?: string;
  /** Test seam: the quarantine store itself, in place of one made from `quarantineDir` (a test
   *  that needs a WRITE to fail injects a store whose `record()` throws). Production omits it. */
  readonly quarantineStore?: QuarantineStore;
  /**
   * Physical BC service-tier identity for the quarantine consult (spec §9) — the server + server
   * instance the AUTHORITATIVE (bcdev) backend targets, sourced from the bcdev config section
   * (tenant deliberately excluded — see `quarantineResourceKey`, which scopes quarantine to the
   * shared tier, not any one tenant on it). The consult only runs when the backend reports
   * `capabilities().authoritative` AND both fields are present: al-runner (non-authoritative) has
   * no shared server-side tier to strand and legitimately omits them, and an authoritative caller
   * that omits them (e.g. a unit test exercising an in-memory stub) silently skips the consult
   * rather than crashing on an incomplete tier identity.
   */
  readonly resourceServer?: string;
  readonly resourceServerInstance?: string;
  /**
   * Layer 5C-B1 (design §6): the machine-global lease this session runs under. Present for an
   * authoritative (bcdev) session against a `LethAL Control` v2 harness; absent for al-runner and
   * for every in-memory-backend unit test, which then behave exactly as they did in 5C-A.
   *
   * When present, `runSession` acquires before deploying, fences the publish, heartbeats at
   * ttl/3, binds the tuple into the backend so every `RunMutant` is fenced, and releases
   * (op-gated) at session end.
   */
  readonly lease?: LeaseSessionConfig;
  /**
   * R26: the once-per-session permission canary (`permission-canary.ts`). Present only for an
   * authoritative (bcdev) session — `cli.ts`'s `permissionCanaryFor` wires it to the real
   * `LethALControl_PermissionCanary` OData action; absent for al-runner and for every in-memory
   * unit test, which have no fenced test path to characterise.
   *
   * Invoked EXACTLY ONCE, after the lease is acquired (it drives the platform test runner, which
   * is precisely what the lease serialises) and before any mutant runs — never per mutant. Its
   * verdict lands on `SessionReport.permissionCanary` and is printed twice (here, and again after
   * the score via `renderConsole`).
   *
   * The production implementation never throws; this call site treats a throw from ANY
   * implementation as `"inconclusive"` anyway, because a canary that could abort a session would
   * be a strictly worse failure than not measuring at all.
   */
  readonly permissionCanary?: () => Promise<PermissionCanaryResult>;
  /** Injectable ISO-timestamp source for durable quarantine records (Task 12). Production code
   *  freely uses `Date`/`Date.now()` (only workflow SCRIPTS forbid them — see design notes);
   *  this exists purely so tests can assert against a fixed, deterministic `recordedAtIso`
   *  instead of racing the real clock. Defaults to `() => new Date().toISOString()`. */
  readonly nowIso?: () => string;
  /**
   * Subscribers spliced into the event stream (spec 2026-08-05 §A, events.ts). Optional at this
   * level ONLY — a caller that does not care about events (every test that predates this field,
   * a one-off script) pays nothing. Once inside `runSession`, `record()`'s own `emit` parameter is
   * REQUIRED: `runSession` builds ONE canonical emitter at the top of the function, so every
   * internal call site always has a real (if inert) emitter to pass — there is no second place in
   * this file where "no emitter configured" can be rediscovered and quietly skipped.
   *
   * An ARRAY, not one subscriber (R104). It was one, and `cli.ts` carried a `fanOutEmit` helper
   * whose only job was pre-combining the stderr progress renderer with the `--progress-out` NDJSON
   * sink into the single slot — which `runSession` then unwrapped again by splicing that
   * combination into its own `createEmitter([...])`. Two fan-out implementations, one of them
   * existing solely because of this type's width. `createEmitter` already isolates a throwing
   * subscriber from its siblings, which is the whole behaviour `fanOutEmit` reimplemented, so
   * widening here deleted it outright rather than moving it.
   *
   * Typed `EventSubscriber`, not `RunEmitter`: `runSession` splices these in as ADDITIONAL
   * SUBSCRIBERS of its own canonical, seq-stamped stream (see the `emit` construction below), so
   * they receive fully-stamped `RunEvent`s, never a bare `RunEventInput`. `RunEvent extends
   * RunEventInput` and both are plain arrow-function types, so parameter checking is contravariant
   * and a caller passing a `createEmitter(...)`-returned `RunEmitter` (callable with a
   * `RunEventInput`, a supertype of `RunEvent`) remains valid under this narrower type. This is the
   * general `RunEmitter` alias's one exception — `MutationSetOptions.emit`/`PlanOptions.emit` above
   * are real construct-and-stamp call sites and stay `RunEmitter`.
   */
  readonly emit?: readonly EventSubscriber[];
  /**
   * PR-298: the raw-reach trace. Default: `LETHAL_REACH_TRACE=<file>` from the environment, else none.
   * Refused with `resume`. `null`: never trace and ignore the environment (the withheld-kill recheck's
   * nested session, which must not truncate the main run's file). Production otherwise leaves it unset.
   */
  readonly reachTrace?: ReachTrace | null;
  /**
   * PR-303: `false`: never prune and ignore `LETHAL_V3_REACH_PRUNE` (the withheld-kill recheck's nested
   * session, which must run every covering test). Unset: the environment decides.
   */
  readonly reachPrune?: false;
}

/** Alias kept for readability at call sites within this module. */
type SessionVerdict = MutantVerdict;

/**
 * Splits the full set of instrumented files into compile artifacts. Layer
 * 4.3 collapsed overlap batching, so today this is trivial — one artifact
 * holding everything, since overlapping mutants coalesce into flat dispatch
 * chains at compile time instead of needing separate compiles. Kept as a
 * single named seam (rather than inlined at each call site) so a future
 * size-budget split has exactly one place to change, and so `cli.ts`'s
 * dry-run batch count can never drift from what `runSession` actually
 * deploys.
 *
 * Compile-failure bisection (Task 6, design spec §6) did NOT end up needing
 * this to return more than one artifact: a bad spec is narrowed down WITHIN
 * a single artifact's deploy-failure handler (see `narrowFilesToSubset` and
 * the `bisectFailingMutant` call in `runSession`'s deploy catch), by
 * re-instrumenting a scratch directory holding a subset of that artifact's
 * specs, not by asking `planArtifacts` to pre-split anything.
 *
 * Zero files (no mutable sites anywhere in the project) yields zero
 * artifacts, not one empty artifact — there is nothing to compile or deploy,
 * so `runSession`'s artifact loop must never execute in that case (no
 * pointless deploy, no baseline run, no app.json requirement).
 */
export interface PlanOptions {
  /**
   * R44: maximum injected guards in one batch's artifact. Absent means no limit — every mutant in
   * one artifact, the behaviour before this existed and the one the frozen live gates run.
   *
   * Exists because publish cost scales with GUARD COUNT: BC recompiles the extension server-side
   * on a dev publish, so the guards are the cost. Measured against a hosted Continia BC 28
   * environment, same app and publish path, only the guard count differing — 163 guards published
   * in 28 s (HTTP 200); 11,777 guards were severed by the hosting proxy at 362 s (nginx 504). An
   * unbounded artifact is therefore not publishable for a real app at all.
   *
   * Costed against the OTHER phases before choosing a value: each batch pays its own deploy AND
   * its own baseline (the baseline sits inside the batch loop), so halving the budget doubles both.
   * On Document Output that is ~40 s deploy + 25 s baseline per batch once `--tests-only` (R45)
   * has narrowed the suite — tolerable at ~15 batches, ruinous at 15 x the unnarrowed 745 s.
   */
  readonly maxGuardsPerBatch?: number;
  /** Same rule as `MutationSetOptions.emit`: only the `runSession` call site passes a real one;
   *  every other caller (tests, `cli.ts --dry-run`) keeps its existing console output. */
  readonly emit?: RunEmitter;
}

/**
 * Groups instrumented files into batches, one compiled+published artifact each.
 *
 * Splits at FILE granularity, which is the long-standing contract `narrowFilesToSubset` and
 * bisection are written against. A single file whose own guard count exceeds the budget therefore
 * cannot be subdivided here: it becomes its own oversized batch and says so, because the only
 * alternative at this granularity is to drop it, and silently losing a file would remove its
 * mutants from the run with nothing in the report to explain the smaller total.
 *
 * Greedy first-fit in declaration order, deliberately not bin-packed for optimality: batch order
 * stays predictable across runs, which matters because a batch boundary is where mutant ids
 * restart (`assignMutantIds`) and where a `--out` report's `batchIndex` comes from.
 */
export function planArtifacts(
  files: readonly InstrumentedFile[],
  options: PlanOptions = {},
): readonly (readonly InstrumentedFile[])[] {
  if (files.length === 0) return [];
  const budget = options.maxGuardsPerBatch;
  if (budget === undefined || budget <= 0) return [files];

  const batches: InstrumentedFile[][] = [];
  let current: InstrumentedFile[] = [];
  let currentGuards = 0;
  const oversized: string[] = [];

  for (const f of files) {
    const guards = f.specs.length;
    if (guards > budget) {
      // Cannot be split further at this granularity. Flush what is open, ship it alone, and
      // report it rather than pretending the budget held.
      if (current.length > 0) {
        batches.push(current);
        current = [];
        currentGuards = 0;
      }
      batches.push([f]);
      oversized.push(`${f.path} (${guards} guards)`);
      continue;
    }
    if (currentGuards + guards > budget && current.length > 0) {
      batches.push(current);
      current = [];
      currentGuards = 0;
    }
    current.push(f);
    currentGuards += guards;
  }
  if (current.length > 0) batches.push(current);

  if (oversized.length > 0) {
    const message = `[lethal] ${oversized.length} file(s) exceed --max-guards-per-batch=${budget} on their own and were each published as a single oversized batch (batches split at file granularity): ${oversized.join(", ")}. If such a batch fails to publish, lower the budget for the rest or split the file.`;
    if (options.emit !== undefined) {
      options.emit({ type: "warning", code: "oversized-batch", message });
    } else {
      console.warn(message);
    }
  }
  return batches;
}

/**
 * Rebuilds an artifact's `InstrumentedFile[]` restricted to a subset of
 * manifest entries. `planArtifacts` only ever splits at FILE granularity —
 * every mutant in an artifact shares one `InstrumentedFile[]` — but a compile
 * failure is usually one bad spec in one file, so `bisectFailingMutant`
 * (halving `MutantManifestEntry[]`) needs to halve a single file's *specs*,
 * not whole files. This is that regrouping: it does not derive from
 * `assignMutantIds` (which would renumber ids for a narrower set and drift
 * from the ids `subset` actually names), it matches each entry back to its
 * originating `MutationSpec` structurally, via (file, before span, operator)
 * — the same triple `writeInstrumentedProject` used to produce `subset`'s
 * entries in the first place, so a match is unambiguous within one artifact.
 *
 * A file whose specs all fall outside `subset` is dropped from the result
 * entirely (matching `writeInstrumentedProject`'s own "only write files with
 * >=1 spec" behavior) — `prepareBatchProject` still copies it into the
 * artifact dir verbatim, uninstrumented, same as any other no-mutant file.
 *
 * The (file, span, operator) key has no STRUCTURAL uniqueness guarantee — it
 * holds today only because every Tier 1 operator emits at most one spec per
 * node. If an operator ever emits two variants for the same node, the two
 * specs collide on this key and a subset entry meant to name ONE of them
 * silently matches both, coarsening bisection. Assert loudly instead.
 */
export function narrowFilesToSubset(
  files: readonly InstrumentedFile[],
  subset: readonly MutantManifestEntry[],
): InstrumentedFile[] {
  const specKey = (file: string, spec: MutationSpec) =>
    identitySiteKey(file, spec.before.startIndex, spec.before.endIndex, spec.operatorName);
  const wanted = new Set(
    subset.map((m) => identitySiteKey(m.file, m.startIndex, m.endIndex, m.operatorName)),
  );
  const seen = new Set<string>();
  const out: InstrumentedFile[] = [];
  for (const f of files) {
    for (const spec of f.specs) {
      const key = specKey(f.path, spec);
      if (seen.has(key)) {
        throw new Error(
          `narrowFilesToSubset: duplicate spec key — two specs collide on (${f.path}, ${spec.before.startIndex}..${spec.before.endIndex}, ${spec.operatorName}); the (file, span, operator) triple can no longer identify a single mutant, so bisection narrowing would silently include both`,
        );
      }
      seen.add(key);
    }
    const specs = f.specs.filter((spec) => wanted.has(specKey(f.path, spec)));
    if (specs.length > 0) out.push({ ...f, specs });
  }
  return out;
}

/** R734: each mutant's id, keyed by its site, for `writeInstrumentedProject`'s `fixedIds`. */
function fixedIdsOf(mutants: readonly MutantManifestEntry[]): ReadonlyMap<string, string> {
  return new Map(
    mutants.map((m) => [
      identitySiteKey(m.file, m.startIndex, m.endIndex, m.operatorName),
      m.mutantId,
    ]),
  );
}

/**
 * 128 cryptographically random bits as 32 lowercase hex characters — the ONLY id shape
 * `DeploymentVerifier.verify` accepts (it throws on anything else, by design). Generated fresh
 * per artifact write, never derived from `runId` or any other session state, never reused: two
 * artifacts sharing an id would make identity verification unable to tell them apart, which is
 * the entire failure mode Layer 5A exists to close.
 */
function newArtifactId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Uniform error-message extraction: `parseVersionConflict` must see BC's text whether the
 *  backend threw a `DeploymentError` (whose message embeds the publish error verbatim), a
 *  plain `Error`, or a bare string. */
function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** R738: every object id the target's `.al` sources declare (any type: BC's stale-member message
 *  names the id alone). A file `objectHeadersOf` refuses (an interface, a permissionset, an
 *  enumextension, an empty file: no header kind it reads) declares no id a member is called on
 *  here, and is skipped, never fatal. */
function targetObjectIdsOf(sources: Iterable<readonly [string, string]>): ReadonlySet<number> {
  const ids = new Set<number>();
  for (const [path, text] of sources) {
    if (!path.toLowerCase().endsWith(".al")) continue;
    try {
      for (const h of objectHeadersOf(text, path)) ids.add(h.id);
    } catch (e) {
      if (!(e instanceof FileRefusedError)) throw e;
    }
  }
  return ids;
}

/** R709: the named refusal when a failed publish says BC could not restore the previous target
 *  (`restoreFailed`); undefined otherwise, and always for a compile verdict (its text is alc's
 *  output, R461). */
export function upgradeNotRestored(
  err: unknown,
  /** The installed dependents listed before the publish ("name version" each); undefined: unread. */
  dependents: readonly string[] | undefined,
): UpgradeNotRestoredError | UpgradeClashRefusedError | undefined {
  if (err instanceof AlcCompileError) return undefined;
  const text = messageOf(err);
  if (restoreFailed(text)) return new UpgradeNotRestoredError(text);
  // R845 (U3): a clash with an app that is not a dependent: BC made no restore attempt, and said so
  // by saying nothing. The target and its dependents are gone all the same.
  return clashRefusedWithoutRestore(text)
    ? new UpgradeClashRefusedError(text, dependents)
    : undefined;
}

/**
 * Writes one instrumented artifact into `targetDir`. Shared by the initial
 * per-artifact write (step 1 below) and by every bisection attempt
 * (sequential and per-shard) — one artifact-preparation sequence, not
 * several that can drift apart.
 *
 * Always `rm`s `targetDir` first: bisection reuses the SAME scratch
 * directory across many candidate subsets, and a file that dropped out of a
 * narrower subset would otherwise leave its previous, more-instrumented
 * write behind — a stale compile input the next `compiles()` check never
 * actually asked for. Harmless for the initial write too, since `targetDir`
 * there is always a fresh `run-<runId>-batch-<batchIdx>` path.
 *
 * `subset` omitted means "every spec in `files`" (the artifact's initial,
 * unnarrowed write); given, `files` is regrouped down to just those specs
 * via `narrowFilesToSubset` before writing.
 */
/**
 * The target project's own app.json `id`, used as `targetAppId` — the first element of the
 * (targetAppId, artifactId, mutantId) tuple the LethAL Control extension keys state on (Layer
 * 5C-A). A target with no string `id` is structurally uncompilable and cannot register its
 * artifact, so this fails loudly rather than baking an empty first tuple element into every
 * guard (an empty-vs-empty match is this project's signature silent-wrong-verdict shape).
 *
 * Exported so `scripts/campaign/compile-only.ts` shares this exact check instead of its own
 * `String(appManifest.id)`, which would silently coerce a missing id into the literal string
 * "undefined" — precisely the plausible-empty-default shape this function exists to refuse.
 */
export function targetAppIdOf(projectManifest: Readonly<Record<string, unknown>>): string {
  const id = projectManifest.id;
  if (typeof id !== "string" || id === "") {
    throw new Error(
      `target app.json has no non-empty string "id" (got ${JSON.stringify(id)}) — required as targetAppId for the LethAL Control registry`,
    );
  }
  return id;
}

/** C02-06: `hashTargetSource` plus the snapshot it hashed, or the reason the tree could not be
 *  read. R205: only the last-batch re-read uses it, which is diagnostic: an unread tree never
 *  matches, so it records no hash rather than a wrong one, and the warning can say which of
 *  "edited" and "unreadable" happened. */
async function readTargetSourceHash(
  projectDir: string,
  symbols: readonly string[],
): Promise<
  | { readonly hash: string; readonly snapshot: ReadonlyMap<string, Buffer> }
  | { readonly unreadable: string }
> {
  try {
    const snapshot = await readTargetSource(projectDir);
    return { hash: hashSourceSnapshot(snapshot, symbols), snapshot };
  } catch (err) {
    return { unreadable: messageOf(err) };
  }
}

/** R205: the paths two source snapshots differ in, named for `source-changed-during-run`. */
function sourceChanges(
  before: ReadonlyMap<string, Buffer>,
  after: ReadonlyMap<string, Buffer>,
): string {
  const names = (keys: readonly string[]) =>
    keys
      .map((k) => k.replaceAll("\\", "/"))
      .sort()
      .join(", ");
  const added = [...after.keys()].filter((k) => !before.has(k));
  const removed = [...before.keys()].filter((k) => !after.has(k));
  const changed = [...before].filter(([k, b]) => after.get(k)?.equals(b) === false).map(([k]) => k);
  return (
    [
      ["added", added],
      ["removed", removed],
      ["changed", changed],
    ] as const
  )
    .filter(([, keys]) => keys.length > 0)
    .map(([what, keys]) => `${what}: ${names(keys)}`)
    .join("; ");
}

export async function prepareArtifactDir(args: {
  readonly targetDir: string;
  readonly files: readonly InstrumentedFile[];
  readonly subset?: readonly MutantManifestEntry[];
  /** R734: ids a narrowed write keeps; see `writeInstrumentedProject`. */
  readonly fixedIds?: ReadonlyMap<string, string>;
  /** R734: the mutants this narrowed artifact leaves out because they broke the compile. */
  readonly isolatedOut?: readonly IsolatedOut[];
  /** R374: the run-wide ordinals from `identityOrdinalsOf`. */
  readonly identityOrdinals: ReadonlyMap<string, number>;
  readonly selectorIds: SelectorConfig;
  readonly projectDir: string;
  readonly projectManifest: Readonly<Record<string, unknown>>;
  readonly appVersion: string;
  readonly artifactId: string;
  /** C02-06: the generation snapshot to copy the uninstrumented files from; see `prepareBatchProject`. */
  readonly source: ReadonlyMap<string, Buffer> | undefined;
  /** R363: the run's own output files, never copied into the batch; see `prepareBatchProject`. */
  readonly excludeOutputs: readonly string[];
  /** R668: the run's `--config` file, never copied into the batch; see `prepareBatchProject`. */
  readonly configPath: string | undefined;
  /** R739: the session's emitter, for the rebase-collision warning. */
  readonly emit?: RunEmitter;
}): Promise<readonly AppJsonPathChange[]> {
  await rm(args.targetDir, { recursive: true, force: true });
  const files =
    args.subset === undefined ? args.files : narrowFilesToSubset(args.files, args.subset);
  // R219: ONE flat-name map over the whole project, for both writers: built over the batch's own
  // files, a duplicate whose twin is not instrumented here would get another name than its copy.
  const flatNames = await batchFlatNames(args.projectDir, args.source);
  await writeInstrumentedProject({
    targetDir: args.targetDir,
    files,
    selectorIds: args.selectorIds,
    artifactId: args.artifactId,
    targetAppId: targetAppIdOf(args.projectManifest),
    operatorTiers,
    identityOrdinals: args.identityOrdinals,
    flatNames,
    ...(args.fixedIds !== undefined ? { fixedIds: args.fixedIds } : {}),
    ...(args.isolatedOut !== undefined ? { isolatedOut: args.isolatedOut } : {}),
  });
  return await prepareBatchProject(
    args.projectDir,
    args.targetDir,
    args.projectManifest,
    args.appVersion,
    args.source,
    args.excludeOutputs,
    flatNames,
    args.configPath,
    args.emit,
  );
}

/**
 * R461: compile LethAL's staged copy of the UNMUTATED target: the batch layout (`prepareBatchProject`)
 * with no `writeInstrumentedProject`, so no selector, install/upgrade codeunits or guards. The
 * scratch dir is cleared first, since `prepareBatchProject` keeps a file already there. Only an
 * `AlcCompileError` becomes `UnmutatedBuildFailedError`; a preparation or spawn failure propagates
 * as itself. Cleanup is best-effort, so it never masks the compile's answer.
 */
async function checkPlainBuild(args: {
  readonly scratchDir: string;
  readonly projectDir: string;
  readonly projectManifest: Readonly<Record<string, unknown>>;
  readonly appVersion: string;
  readonly source: ReadonlyMap<string, Buffer> | undefined;
  readonly excludeOutputs: readonly string[];
  readonly configPath: string | undefined;
  readonly compilePlainCheck: (dir: string) => Promise<void>;
  /** R739: the session's emitter, for the rebase-collision warning. */
  readonly emit?: RunEmitter;
}): Promise<void> {
  await rm(args.scratchDir, { recursive: true, force: true });
  await mkdir(args.scratchDir, { recursive: true });
  try {
    await prepareBatchProject(
      args.projectDir,
      args.scratchDir,
      args.projectManifest,
      args.appVersion,
      args.source,
      args.excludeOutputs,
      undefined,
      args.configPath,
      args.emit,
    );
    try {
      await args.compilePlainCheck(args.scratchDir);
    } catch (err) {
      if (err instanceof AlcCompileError) throw new UnmutatedBuildFailedError(err);
      throw err;
    }
  } finally {
    await rm(args.scratchDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * R461: `start` runs at the FIRST call only. Every later call, concurrent or after it settled, gets
 * that same promise, so a success is not re-checked and a failure is not retried.
 */
export function firstCallOnly<A>(start: (arg: A) => Promise<void>): (arg: A) => Promise<void> {
  let started: Promise<void> | undefined;
  return (arg) => {
    started ??= start(arg);
    return started;
  };
}

/**
 * Distinguishes "preparing the candidate artifact failed" (a filesystem/
 * instrumentation problem on OUR side) from "the candidate artifact failed
 * to compile" — only the latter may steer the bisection search. Without
 * this, an fs error inside `prepareArtifactDir` is indistinguishable from
 * a compile failure and silently corrupts the narrowing.
 */
class BisectPrepareError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause));
    this.name = "BisectPrepareError";
  }
}

/**
 * R734: what isolation decided about a failed batch compile.
 * - `none`: nobody can be named (no repro, environmental, a candidate could not be prepared, or a
 *   singleton failed with no alc diagnostic): every mutant is `error` with `note`.
 * - `isolated`: `removed` (culprits and pair members, each with its own note) are `error`.
 *   When `unresolved` is empty, `clean` compiled and may be redeployed; otherwise `clean` and
 *   `unresolved` are unknown and are `error` with `unresolvedNote`.
 */
export type IsolationPlan =
  | { readonly kind: "none"; readonly note: string; readonly compiles: number }
  | {
      readonly kind: "isolated";
      /** R735: compile-only runs spent, and how many mutants were named alone / in pairs. */
      readonly compiles: number;
      readonly culprits: number;
      readonly grouped: number;
      readonly removed: ReadonlyMap<MutantManifestEntry, string>;
      readonly clean: readonly MutantManifestEntry[];
      readonly unresolved: readonly MutantManifestEntry[];
      readonly unresolvedNote: string;
    };

/** R734 A6: an alc rejection with no `error AL<nnnn>` line is not a verdict on a mutant. */
const ALC_ERROR_LINE = /^(.*?)\((\d+),\d+(?:,\d+,\d+)?\):\s*error\s+(AL\d{4})\b/;

/** Codes and positions alc named, never its message text (that can quote source). */
function alcCodesOf(text: string): string {
  const seen = new Set<string>();
  for (const raw of text.split(/\r?\n/)) {
    const m = ALC_ERROR_LINE.exec(raw.trim());
    if (m !== null) {
      seen.add(
        `${m[3]} (instrumented ${(m[1] ?? "").replaceAll("\\", "/").split("/").pop()} line ${m[2]})`,
      );
    }
  }
  return [...seen].slice(0, 5).join(", ");
}

/** Raised inside the isolation compile when a singleton fails with no alc error line. */
class NoDiagnosticError extends Error {}

/**
 * Isolates the mutants of `subsetMutants` that break the compile (R734), against a compile-only
 * check, reusing `scratchDir` for every candidate via `prepareArtifactDir`. Every candidate is
 * written under the ids the failed artifact gave its mutants (`fixedIds`, A9).
 *
 * `scratchDir` is removed once isolation finishes, win or lose — a failed
 * batch must not leave a scratch artifact behind on disk indefinitely.
 */
export async function isolateAndNote(args: {
  readonly subsetMutants: readonly MutantManifestEntry[];
  readonly scratchDir: string;
  readonly batchFiles: readonly InstrumentedFile[];
  readonly identityOrdinals: ReadonlyMap<string, number>;
  readonly selectorIds: SelectorConfig;
  readonly projectDir: string;
  readonly projectManifest: Readonly<Record<string, unknown>>;
  readonly appVersion: string;
  readonly artifactId: string;
  // Compile-only (Task 7b, spec §8): bisection's only question is whether alc accepts a
  // source subset. Must never publish — candidates share one appVersion/artifactId across a
  // whole search (see prepareArtifactDir's `args.artifactId`/`args.appVersion` above), so a
  // publishing backend would reject every candidate after the first as a version conflict, and
  // publishing a narrowed candidate to a live server violates spec §8 regardless.
  readonly compileCheck: (dir: string) => Promise<void>;
  readonly originalErr: unknown;
  readonly source: ReadonlyMap<string, Buffer> | undefined;
  readonly excludeOutputs: readonly string[];
  readonly configPath: string | undefined;
  /** R739: the session's emitter, for the rebase-collision warning. */
  readonly emit?: RunEmitter;
  /** R955: checked before each candidate compile; spent (budget or stop signal) ends the search with no verdict. */
  readonly timeBudget?: TimeBudget;
}): Promise<IsolationPlan> {
  const fixedIds = fixedIdsOf(args.subsetMutants);
  const singletonText = new Map<MutantManifestEntry, string>();
  const byId = new Map(args.subsetMutants.map((m) => [m.mutantId, m]));
  let compiles = 0;
  try {
    const outcome = await isolateBreakingMutants(args.subsetMutants, async (subset) => {
      // R955: out of time, or a stop signal (which also kills alc): no further compile, no verdict.
      if (args.timeBudget?.exhausted === true) {
        throw new BisectPrepareError(
          new Error("the time budget is spent or a stop signal arrived; no verdict (R955)"),
        );
      }
      compiles++;
      try {
        await prepareArtifactDir({
          targetDir: args.scratchDir,
          files: args.batchFiles,
          subset,
          fixedIds,
          identityOrdinals: args.identityOrdinals,
          selectorIds: args.selectorIds,
          projectDir: args.projectDir,
          projectManifest: args.projectManifest,
          appVersion: args.appVersion,
          artifactId: args.artifactId,
          source: args.source,
          excludeOutputs: args.excludeOutputs,
          configPath: args.configPath,
          ...(args.emit !== undefined ? { emit: args.emit } : {}),
        });
      } catch (err) {
        // NOT a compile answer — abort the search rather than feeding it a
        // false "this subset doesn't compile".
        throw new BisectPrepareError(err);
      }
      try {
        await args.compileCheck(args.scratchDir);
        return true;
      } catch (err) {
        // Only a deterministic alc rejection may be read as "this subset does not compile".
        // A publish/verification failure (DeploymentError), an fs/spawn problem
        // (ArtifactPrepareError), or anything else propagating out of `compileCheck` here is NOT
        // a compile answer — resolving `false` for it would send the search halving the mutant
        // set chasing a problem that has nothing to do with any mutant, and could converge on
        // (and name) an innocent one. Let it abort the search instead.
        if (!(err instanceof AlcCompileError)) throw err;
        // A6: a lone mutant is named only when alc says WHY (an `error AL<nnnn>` line).
        const [only] = subset;
        if (subset.length === 1 && only !== undefined) {
          if (!err.message.split(/\r?\n/).some((l) => ALC_ERROR_LINE.test(l.trim()))) {
            throw new NoDiagnosticError(err.message);
          }
          singletonText.set(only, err.message);
        }
        // R735: map each diagnostic to the mutant whose branch holds its line. The staged copy
        // alc compiled has the same bytes as `scratchDir`, which holds THIS subset until the next
        // `prepareArtifactDir`, so it is read here, never later. Names, never paths: R219 keeps
        // batch basenames unique.
        const texts = new Map<string, string | undefined>();
        const suspects: MutantManifestEntry[] = [];
        for (const d of parseAlcErrors(err.message)) {
          if (!texts.has(d.file)) {
            texts.set(
              d.file,
              await readFile(join(args.scratchDir, d.file), "utf8").catch(() => undefined),
            );
          }
          const text = texts.get(d.file);
          const id = text === undefined ? undefined : guardGoverning(text, d.line);
          const hit = id === undefined ? undefined : byId.get(id);
          if (hit !== undefined && !suspects.includes(hit)) suspects.push(hit);
        }
        return suspects;
      }
    });
    const site = (m: MutantManifestEntry) =>
      `${m.mutantId} (${m.file}:${m.startLine} ${m.operatorName})`;
    const notAttributable = (why: string) =>
      `deploy failed for a reason that is not attributable to any SINGLE mutant (${why}) — either environmental (e.g. app-version monotonicity, transport, licence) or MORE THAN ONE mutant breaks the compile, which isolation could not separate; read the compiler output below for the sites it names: ${String(args.originalErr)}`;
    switch (outcome.kind) {
      case "no-repro":
        return { kind: "none", note: String(args.originalErr), compiles };
      case "environmental":
        return { kind: "none", note: notAttributable(outcome.detail), compiles };
      case "isolated": {
        const removed = new Map<MutantManifestEntry, string>();
        for (const m of outcome.culprits) {
          removed.set(
            m,
            `compile failed; mutant ${site(m)} fails to compile on its own: ${alcCodesOf(singletonText.get(m) ?? "")}`,
          );
        }
        for (let i = 0; i < outcome.groupErrors.length; i += 2) {
          const a = outcome.groupErrors[i];
          const b = outcome.groupErrors[i + 1];
          if (a === undefined || b === undefined) continue;
          const note = `compile failed; mutants ${site(a)} and ${site(b)} fail to compile only together (each compiles alone)`;
          removed.set(a, note);
          removed.set(b, note);
        }
        const gone = new Set<MutantManifestEntry>([...removed.keys(), ...outcome.unresolved]);
        return {
          kind: "isolated",
          compiles,
          culprits: outcome.culprits.length,
          grouped: outcome.groupErrors.length,
          removed,
          clean: args.subsetMutants.filter((m) => !gone.has(m)),
          unresolved: outcome.unresolved,
          unresolvedNote: notAttributable(
            `isolation stopped with ${outcome.unresolved.length} mutant(s) unresolved: the compile budget of ${MAX_ISOLATION_COMPILES} was spent, or more than two mutants break it together`,
          ),
        };
      }
    }
  } catch (err) {
    if (err instanceof BisectPrepareError) {
      return {
        kind: "none",
        note: `${String(args.originalErr)} (isolation aborted: preparing a candidate artifact failed — ${err.message})`,
        compiles,
      };
    }
    if (err instanceof NoDiagnosticError) {
      return {
        kind: "none",
        note: `deploy failed, and a lone mutant failed with no alc error line, so no mutant is blamed (not attributable to any SINGLE mutant): ${err.message}`,
        compiles,
      };
    }
    throw err;
  } finally {
    await rm(args.scratchDir, { recursive: true, force: true }).catch(() => {});
  }
}

type DeployAttempt = { readonly alc: AlcCompileError } | { readonly done: CompiledArtifact | null };

/**
 * R734: rewrites the batch with only the `clean` mutants, under the ids they had (`original`), and
 * deploys it. Returns the attempt, or a `note` when it cannot be trusted (the rewritten manifest is
 * not exactly the clean set, or alc rejects the clean set too). The manifest is checked BEFORE
 * anything is published, and `adopt` runs before the deploy so the deploy's bookkeeping sees the
 * redeployed set. A non-alc failure from `deploy` throws, as it does for the first deploy.
 */
export async function redeployClean(args: {
  readonly clean: readonly MutantManifestEntry[];
  readonly removed: ReadonlyMap<MutantManifestEntry, string>;
  readonly original: readonly MutantManifestEntry[];
  readonly prepare: (
    subset: readonly MutantManifestEntry[],
    fixedIds: ReadonlyMap<string, string>,
    isolatedOut: readonly IsolatedOut[],
  ) => Promise<unknown>;
  readonly readManifest: () => Promise<MutantManifest>;
  readonly adopt: (manifest: MutantManifest) => void;
  readonly deploy: () => Promise<DeployAttempt>;
}): Promise<{ readonly note: string } | { readonly attempt: DeployAttempt }> {
  const count = `${args.removed.size} breaking mutant(s) isolated`;
  await args.prepare(
    args.clean,
    fixedIdsOf(args.original),
    [...args.removed.keys()].map((m) => ({
      mutantId: m.mutantId,
      file: m.file,
      startIndex: m.startIndex,
      endIndex: m.endIndex,
      operatorName: m.operatorName,
    })),
  );
  const next = await args.readManifest();
  const site = (m: MutantManifestEntry) =>
    `${m.mutantId}|${identitySiteKey(m.file, m.startIndex, m.endIndex, m.operatorName)}`;
  const want = new Set(args.clean.map(site));
  const got = new Set(next.mutants.map(site));
  if (want.size !== got.size || [...want].some((s) => !got.has(s))) {
    return {
      note: `${count}, but the rewritten manifest does not hold exactly the clean set under its original ids, so nothing was redeployed and no mutant is scored (R734)`,
    };
  }
  args.adopt(next);
  const attempt = await args.deploy();
  if ("alc" in attempt) {
    return {
      note: `${count}, but alc rejected the clean set too, so no mutant is scored (R734): ${attempt.alc.message}`,
    };
  }
  return { attempt };
}

/** Production default for `SessionConfig.quarantineDir` (spec §9). Kept as a named helper (rather
 *  than inlined `?? ...`) so tests can assert against it and so there is exactly one place that
 *  decides what "no quarantineDir configured" means. Exported so `cli.ts`'s `clear-quarantine`
 *  command opens the SAME store `runSession` durably writes to — a second, drifting default here
 *  would silently target the wrong directory and never actually clear anything. */
export function defaultQuarantineDir(): string {
  return join(homeDir(), ".lethal", "quarantine");
}

/**
 * Latch the session unsafe and durably quarantine the tier when a run's server-side fate is
 * unknown (spec §8/§12). Shared by every call site that inspects a `TestVerdict`/confirm
 * result's `.operation` — the baseline loop, the mutant-loop covering-test run, and the
 * kill-confirmation rerun — so the latch+record semantics live in exactly one place. Records
 * only when the store+key exist (al-runner has no tier, and an authoritative caller that
 * omitted `resourceServer`/`resourceServerInstance` is tolerated the same way — see
 * `runSession`'s `resourceKey`/`quarantineStore` doc comment); the latch itself always trips
 * regardless.
 */
async function quarantineInFlight(args: {
  readonly safety: SessionSafety;
  readonly quarantineStore: QuarantineStore | undefined;
  readonly resourceKey: string | undefined;
  readonly nowIso: () => string;
  readonly detail: string;
}): Promise<void> {
  // R875: a dying tier strands its run here; a batch with a very large method names it as a suspect.
  const suspect = args.safety.suspect;
  const detail = suspect !== undefined ? `${args.detail}; ${suspect}` : args.detail;
  args.safety.latchUnsafe(detail);
  if (args.quarantineStore !== undefined && args.resourceKey !== undefined) {
    await args.quarantineStore.record({
      resourceKey: args.resourceKey,
      opKind: "test-run",
      detail,
      recordedAtIso: args.nowIso(),
    });
  }
}

/**
 * Best-effort app.json version lookup for `runSession`'s `createRun` call. Layer 5A already
 * derives the version a PUBLISHING run's row ends up recording from the project's own app.json
 * (via `readProjectManifest`/`reserveAppVersion` in the batch loop below, corrected into the run
 * row by step 3d's `recordArtifact` call) — but a `deploy: "none"` backend's `deploy()` always
 * returns `null` (nothing compiled, see `AlRunnerBackend.deploy`'s doc comment), so that
 * correction never fires for it, and `createRun`'s placeholder is whatever durably lands in the
 * row. Read the SAME source (the project's raw app.json `version` field — not
 * `reserveAppVersion`'s clock-derived reservation, since al-runner never publishes and so has
 * nothing to keep monotonic) so a deploy:none run's row records real metadata instead of a
 * meaningless "0.0.0.0".
 *
 * Deliberately tolerant of a missing/malformed app.json (returns `undefined`, letting the caller
 * fall back to the old placeholder) rather than `readProjectManifest`'s loud-throw contract: this
 * runs BEFORE `generateMutationSet`/`planArtifacts` decide whether the session has any mutable
 * sites at all, and a project with none is documented to reach no app.json requirement whatsoever
 * (see `planArtifacts`'s doc comment) — this lookup must not turn that into a hard requirement.
 */
function readAppVersionBestEffort(source: ReadonlyMap<string, Buffer>): string | undefined {
  // R205: from the session's source snapshot, so the row records the version that was built.
  try {
    const raw = source.get("app.json")?.toString("utf8");
    if (raw === undefined) return undefined;
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === "string" ? parsed.version : undefined;
  } catch {
    return undefined;
  }
}

// ————————————————————————————————————————————————————————————————————————
// Layer 5C-B1 (design §4/§5/§6/§8): the machine-global lease session.
//
// A session acquires the lease before it deploys, fences its publish behind the server's
// operation marker, heartbeats the lease at ttl/3, carries the lease tuple into every
// `RunMutant`, and releases (op-gated) at the end. Losing the lease mid-session means this
// session can no longer PROVE the container it is measuring is still its own — so it latches
// `SessionSafety`, stops scheduling, and discards the current batch's verdicts.
// ————————————————————————————————————————————————————————————————————————

/**
 * The renew heartbeat's timer seam. Production passes the real `setInterval`/`clearInterval`;
 * tests inject a fake and fire ticks deterministically, so heartbeat behaviour (single-flight,
 * stop-on-loss, no dangling timer) is asserted with call counters instead of wall-clock delays.
 */
export interface LeaseTimers {
  readonly setInterval: (fn: () => unknown, ms: number) => unknown;
  readonly clearInterval: (handle: unknown) => void;
}

const REAL_TIMERS: LeaseTimers = {
  setInterval: (fn, ms) => setInterval(fn, ms),
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
};

/** PR-108 (R1057): the non-replay hang that ENDS a mutant's walk, as a natural end does (addendum 2). */
const WALK_HANG_CAP = 3;

/**
 * PR-108: the note of a walk the 3rd hang ended. `k`: the ordered covering refs after the 3rd hang's
 * ref, minus the codeunits in `skip`. A ref missing from `ordered` throws: never a silent k.
 */
export function cappedWalkNote(
  ordered: readonly TestMethodRef[],
  capRef: TestMethodRef,
  skip: ReadonlySet<number>,
  mutantId: string,
): { readonly k: number; readonly note: string } {
  const capKey = testKeyOf(capRef);
  const at3 = ordered.findIndex((r) => testKeyOf(r) === capKey);
  if (at3 < 0)
    throw new Error(
      `walk cap: the 3rd hang's test ${capKey} (mutant ${mutantId}) is not in the ordered covering list — caller-contract violation (PR-108)`,
    );
  const k = ordered.slice(at3 + 1).filter((r) => !skip.has(r.codeunitId)).length;
  return {
    k,
    note: `the walk stopped after ${WALK_HANG_CAP} timeouts (PR-108, R1057's cap); ${k} covering test(s) after them were not run`,
  };
}

/** Bounded acquire retry budget (design §6 step 1: backoff-with-jitter is the default, not optional). */
const LEASE_ACQUIRE_ATTEMPTS_DEFAULT = 6;
const LEASE_BACKOFF_BASE_MS = 500;
const LEASE_BACKOFF_CAP_MS = 8_000;
/** How long an `op-in-flight` (this caller's OWN still-active attempt) may be polled before it is
 *  treated as stranded — design §5: poll/wait, and only quarantine if it never clears. */
const OP_POLL_ATTEMPTS = 8;
const OP_POLL_DELAY_MS = 1_000;
/** `QuarantineRecord.opKind` for the durable, tier-keyed record design §6/§8 calls
 *  `container-needs-recycle`. Cleared only by the §8 recovery sequence (restart + ForceResetLease
 *  + probe + `lethal clear-quarantine`), never by a session. */
const CONTAINER_RECYCLE_OP_KIND = "container-needs-recycle";
/** The server's `LC Lease."Op Kind"` Option formats to its member name (`OptionMembers =
 *  none,publish,run` — Lease.Table.al), so an idle marker reads back as exactly this. Anything
 *  else — including an unexpected value — is treated as an UNRESOLVED op: fail safe, never
 *  release a lease (or trust a container) whose marker we cannot read as idle. */
const OP_KIND_IDLE = "none";

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Lease wiring for one session. Optional: only an authoritative (bcdev) session against a real
 * `LethAL Control` v2 harness has a lease to take. When absent, `runSession` behaves exactly as
 * it did in 5C-A — which is what every in-memory-backend unit test relies on.
 */
export interface LeaseSessionConfig {
  readonly client: LeaseApi;
  /**
   * Reads the container's live `serverGeneration` (HarnessInfo v2). Required because
   * `AcquireLease` refuses ANY `expectedGeneration` that is not the current one
   * (`generation-changed`, design §4 step 1), and `HarnessInfo` is the only endpoint that
   * reports it without an already-granted lease. Production wires this to
   * `HarnessVerifier.verify()`, which also performs design §7's protocol-v2 + tenant checks
   * BEFORE this session can acquire, let alone publish.
   */
  readonly serverGeneration: () => Promise<string>;
  /**
   * R969: reads the container's `databaseId` (HarnessInfo, LethAL Control 1.0.0.26). The CLI always
   * wires it (`HarnessVerifier.verify()`, which refuses an empty one). Absent (unit callers), the
   * session records none, and a resume across a generation change refuses as before R969.
   */
  readonly databaseId?: () => Promise<string>;
  /** Default (and maximum) `MAX_TTL_SECONDS` = 15s — see lease.ts: the server's `RenewPeriodMs()`
   *  is 5000ms and `local`, and design §6's ttl/3 heartbeat on a longer ttl would renew less
   *  often than that period requires. */
  readonly ttlSeconds?: number;
  readonly acquireAttempts?: number;
  readonly backoffBaseMs?: number;
  /** Defaults to `host:pid:runId`. */
  readonly owner?: string;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly timers?: LeaseTimers;
}

/** Exponential backoff with jitter — two sessions refused at the same instant must not re-collide
 *  on an identical schedule (design §6 step 1, fable7). */
function backoffWithJitter(attempt: number, baseMs: number): number {
  const capped = Math.min(baseMs * 2 ** attempt, LEASE_BACKOFF_CAP_MS);
  return Math.max(1, Math.round(capped * (0.5 + Math.random() / 2)));
}

function describeRefusal(outcome: Extract<AcquireOutcome, { granted: false }>): string {
  const parts = [`reason ${outcome.reason}`];
  if (outcome.holder !== undefined) parts.push(`holder ${outcome.holder}`);
  if (outcome.expiresAt !== undefined) parts.push(`expiresAt ${outcome.expiresAt}`);
  if (outcome.opAttemptId !== undefined) parts.push(`opAttemptId ${outcome.opAttemptId}`);
  if (outcome.opStartedAt !== undefined) parts.push(`opStartedAt ${outcome.opStartedAt}`);
  return parts.join(", ");
}

/** 64 random bits as 16 hex chars, prefixed — an `Op Attempt Id` the server stores in a Text[64]
 *  (lease.ts `MAX_ATTEMPT_ID_LENGTH`); a longer id would be silently truncated on write and could
 *  never match its own retry, so this fails loudly instead of shipping one. */
function newAttemptId(prefix: string): string {
  const bytes = crypto.getRandomValues(new Uint8Array(8));
  const id = `${prefix}-${Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("")}`;
  if (id.length > MAX_ATTEMPT_ID_LENGTH) {
    throw new Error(
      `lease attemptId "${id}" is ${id.length} chars, above the server's Text[64] limit (design §4)`,
    );
  }
  return id;
}

/**
 * Writes the durable, tier-keyed `container-needs-recycle` record (design §6/§8). Silently a
 * no-op for a session with no tier identity — the same backends `runSession`'s quarantine consult
 * already tolerates (al-runner; an authoritative caller that omitted `resourceServer`/
 * `resourceServerInstance`, which warns at session start).
 *
 * First-reason-wins (design §8): an existing record names the ORIGINAL strand, and a later
 * downstream symptom must never overwrite it.
 */
async function recordContainerRecycle(args: {
  readonly quarantineStore: QuarantineStore | undefined;
  readonly resourceKey: string | undefined;
  readonly nowIso: () => string;
  readonly detail: string;
}): Promise<void> {
  const { quarantineStore, resourceKey } = args;
  if (quarantineStore === undefined || resourceKey === undefined) return;
  if ((await quarantineStore.read(resourceKey)) !== null) return;
  await quarantineStore.record({
    resourceKey,
    opKind: CONTAINER_RECYCLE_OP_KIND,
    detail: args.detail,
    recordedAtIso: args.nowIso(),
  });
}

/**
 * Design §6 step 1: acquire before `deploy()`, with a bounded backoff-with-jitter over
 * `held`/`operation-busy`, and the §6 quarantine taxonomy for everything else.
 *
 * ONE client nonce is used for every attempt in the loop, deliberately: the server replays a
 * matching nonce on a HELD row as the SAME `{epoch, token, serverGeneration}` grant
 * (`ControlState.TryAcquire` step 3), so a retry after a lost ack recovers the caller's own lease
 * instead of minting a second one or being refused as a competitor.
 *
 * `operation-orphaned` is NOT a backoff case: it means a previous session's op marker outlived
 * its grace window. Design §6 requires a re-check ONCE and a durable `container-needs-recycle`
 * record ONLY if the marker is unchanged (same `opAttemptId`/`opStartedAt`) across both looks — a
 * marker that MOVED is a live container making progress, not a stranded one, so it is left to the
 * ordinary backoff.
 */
async function acquireSessionLease(args: {
  readonly cfg: LeaseSessionConfig;
  readonly owner: string;
  readonly ttlSeconds: number;
  readonly quarantineStore: QuarantineStore | undefined;
  readonly resourceKey: string | undefined;
  readonly nowIso: () => string;
}): Promise<Lease> {
  const { cfg } = args;
  const attempts = Math.max(1, Math.floor(cfg.acquireAttempts ?? LEASE_ACQUIRE_ATTEMPTS_DEFAULT));
  const baseMs = cfg.backoffBaseMs ?? LEASE_BACKOFF_BASE_MS;
  const sleep = cfg.sleep ?? defaultSleep;
  const expectedGeneration = await cfg.serverGeneration();
  if (expectedGeneration === "") {
    throw new LeaseUnavailableError(
      "cannot acquire the lease: the harness reported an empty serverGeneration — AcquireLease compares it against the stored generation, so an empty value could only ever match an equally-empty one (design §4)",
    );
  }
  const clientNonce = newArtifactId();
  let orphanMarker: string | undefined;
  let lastRefusal = "none";
  for (let attempt = 0; attempt < attempts; attempt++) {
    const outcome = await cfg.client.acquire(
      args.owner,
      args.ttlSeconds,
      clientNonce,
      expectedGeneration,
    );
    if (outcome.granted) return outcome.lease;
    lastRefusal = describeRefusal(outcome);
    if (outcome.reason === "operation-orphaned") {
      // A marker is COMPARABLE only when the server actually named the stranded op. Without a
      // non-empty `opAttemptId` both looks would synthesise the same `"|"` placeholder, compare
      // equal, and write a durable, operator-only-recoverable `container-needs-recycle` having
      // compared NOTHING — this project's signature empty-vs-empty bug, guarding its most
      // expensive action. Not reachable against today's server (`ControlState.TryAcquire` always
      // populates `opAttemptId` on this refusal), so an unnamed marker means the contract broke:
      // keep backing off rather than recording something we cannot substantiate.
      const marker =
        outcome.opAttemptId !== undefined && outcome.opAttemptId !== ""
          ? `${outcome.opAttemptId}|${outcome.opStartedAt ?? ""}`
          : undefined;
      if (marker !== undefined && orphanMarker === marker) {
        const detail = `container-needs-recycle: AcquireLease reported operation-orphaned twice with an UNCHANGED marker (opAttemptId ${outcome.opAttemptId ?? "<none>"}, opStartedAt ${outcome.opStartedAt ?? "<none>"}, serverGeneration ${expectedGeneration}) — a prior session's operation is stranded on this tier. Recovery (design §8): restart the NST/container, ForceResetLease, re-probe, then 'lethal clear-quarantine'.`;
        await recordContainerRecycle({
          quarantineStore: args.quarantineStore,
          resourceKey: args.resourceKey,
          nowIso: args.nowIso,
          detail,
        });
        throw new LeaseUnavailableError(detail);
      }
      // First sighting of a nameable marker — re-check exactly once, after a backoff. An
      // unnameable one is not remembered, so it can never become a later look's "unchanged".
      if (marker !== undefined) orphanMarker = marker;
    } else if (outcome.reason !== "held" && outcome.reason !== "operation-busy") {
      // `generation-changed` (the container was recycled/reset under us) or a reason this client
      // does not know: neither is something waiting can fix. Fail loudly instead of burning the
      // whole backoff budget on a refusal that will never change.
      throw new LeaseUnavailableError(
        `AcquireLease refused and backoff cannot help: ${lastRefusal}`,
      );
    }
    if (attempt < attempts - 1) await sleep(backoffWithJitter(attempt, baseMs));
  }
  throw new LeaseUnavailableError(
    `AcquireLease was never granted after ${attempts} attempt(s) (last refusal: ${lastRefusal})`,
  );
}

/**
 * Does this backend carry a fence at all? The same `setLease` duck-type `leaseBindableOrThrow`
 * uses (below), asked as a question rather than an assertion — it is the only honest predicate for
 * "this backend's `RunMutant` calls are fenced", since `ExecutionBackend` deliberately does not
 * declare `setLease`. Used at session start to refuse a fenceable authoritative backend that was
 * given no lease.
 */
function isLeaseBindable(backend: ExecutionBackend): boolean {
  return typeof (backend as { setLease?: unknown }).setLease === "function";
}

/**
 * Binds the session's lease into the backend so every `RunMutant` carries the fence tuple
 * (design §5). Duck-typed for the same reason `closeIfSupported` is: `ExecutionBackend` does not
 * declare `setLease` (al-runner has no lease, and neither do the in-memory test backends).
 *
 * Fails LOUDLY when a lease is configured but the backend cannot take it: the alternative is a
 * session that publishes under a lease and then runs every mutant unfenced — exactly the
 * false-verdict window this layer exists to close.
 */
function leaseBindableOrThrow(backend: ExecutionBackend): (lease: Lease) => void {
  const bindable = backend as { setLease?: (lease: Lease) => void };
  if (typeof bindable.setLease !== "function") {
    throw new Error(
      "runSession: a lease is configured but this backend exposes no setLease(lease) — every fenced RunMutant must carry the session's (epoch, token, serverGeneration, opSeq) tuple (design §5/§6); refusing to run unfenced",
    );
  }
  return bindable.setLease.bind(backend);
}

function bindLeaseToBackend(backend: ExecutionBackend, lease: Lease): void {
  leaseBindableOrThrow(backend)(lease);
}

/**
 * A `TestVerdict`'s lease classification (design §5/§8). `operation: "lease-lost"` covers TWO
 * server answers that must NOT be treated alike:
 *   - `"op-in-flight"` — THIS caller's own `(opSeq, attemptId)` is still executing server-side (a
 *     duplicate claim). Poll/wait; never re-dispatch, never `RecoverOp`, and never latch: doing so
 *     would discard a batch that is perfectly fine.
 *   - anything else, INCLUDING an absent reason (the phase-3 verify-and-clear refusal carries
 *     none) — a genuinely lost lease.
 */
/** R198/R203: `op-stopped` is the phase-3 refusal our OWN stop caused; it is never a loss. */
type LeaseVerdictKind = "none" | "op-in-flight" | "op-stopped" | "lost";

function classifyLeaseVerdict(v: Pick<TestVerdict, "operation" | "leaseInvalidReason">) {
  if (v.operation !== "lease-lost") return "none" as LeaseVerdictKind;
  if (v.leaseInvalidReason === "op-in-flight") return "op-in-flight" as LeaseVerdictKind;
  if (v.leaseInvalidReason === "op-stopped") return "op-stopped" as LeaseVerdictKind;
  return "lost" as LeaseVerdictKind;
}

/**
 * Layer 5C-B2 (design §5): what a lost `RunMutant` ack could be established to be.
 *   - `"completed"` — the server-side fence provably finished (the op is tombstoned, or it cleared
 *     while we polled). Only the RESULT was lost; the container is clean.
 *   - `"unresolved"` — anything we could not establish, including a failed status read and a marker
 *     that is not ours. The conservative durable quarantine applies.
 */
type LostAckOutcome = "completed" | "not-started" | "unresolved";

/**
 * R194 (second half), rule 2c: what a `lease-invalid` answer to a retry issued after a
 * `not-started` reconciliation turned out to be, read off the marker.
 *   - `original-completed`: the abandoned original arrived late, ran, and tombstoned `opSeq`. Its
 *     result went to a socket nobody holds; the container is clean.
 *   - `original-cleared`: the original was still executing when the retry was refused; it has
 *     since tombstoned. Same consequence.
 *   - `original-stuck`: the original is executing and did not clear within the budget. A strand.
 *   - `genuine`: the marker says something else, and the lease loss is real.
 */
type RetryRefusal = "original-completed" | "original-cleared" | "original-stuck" | "genuine";

/**
 * The lost-ack reconciliation as the two `in-flight-unknown` call sites see it (design §5).
 *
 * `"unresolved"` for a verdict carrying no `fencedOp`, deliberately: al-runner, the bc-dev hub's
 * coverage runs, and any verdict from a session holding no lease name no operation at all, so
 * there is nothing to ask the server about and the pre-5C-B2 quarantine remains exactly right. An
 * absent field must never read as "nothing was stranded".
 */
async function reconcileFencedLostAck(
  leaseSession: LeaseSession | undefined,
  verdict: Pick<TestVerdict, "fencedOp">,
  pollBudgetMs?: number,
): Promise<LostAckOutcome> {
  const { fencedOp } = verdict;
  if (leaseSession === undefined || fencedOp === undefined) return "unresolved";
  return leaseSession.reconcileLostAck(fencedOp, pollBudgetMs);
}

/** What one fenced run resolved to, after design §5's lost-ack handling (see `runFenced`). */
interface FencedRunOutcome {
  /** The verdict the caller must act on — the RETRY's, whenever a proven-clean retry was made. */
  readonly verdict: TestVerdict;
  /**
   * The reconciliation result for `verdict`'s OWN lost ack, when `verdict` is still ambiguous;
   * `"none"` when the run resolved to anything else. `"unresolved"` is the caller's cue to
   * quarantine.
   */
  readonly lostAck: LostAckOutcome | "none";
  /** Whether a proven-clean retry was dispatched — diagnostics only. */
  readonly retried: boolean;
  /**
   * R194 (second half): what the FIRST attempt's lost ack reconciled to when a retry was made,
   * and that attempt's own fence coordinates. The loops need both: a retry issued after
   * `not-started` that answers `lease-invalid` is not classified as a lease loss until the marker
   * has been read for the ORIGINAL attempt id (rule 2c), because the original may have arrived
   * late. Absent when no retry was made.
   */
  readonly retryAfter?: LostAckOutcome;
  readonly original?: { readonly attemptId: string; readonly opSeq: number };
  /** R-204b: set when a retry was withheld because our stop may have ended the run. */
  readonly cause?: "stop-outcome-unconfirmed";
}

/**
 * One fenced test run, with design §5's lost-ack handling folded in so the mutant loop sees a
 * single verdict — the same shape `runOnce` already uses for its `pre-dispatch-rejected` retry.
 *
 * The sequence, and why each step is where it is:
 *   1. `runOnce`. Anything but an ambiguous answer is returned untouched.
 *   2. An ambiguous answer is reconciled. `"unresolved"` returns immediately — nothing was
 *      established, so the caller quarantines and NOTHING is re-dispatched. This is the design's
 *      hard rule: an attempt that may still be executing AL must never be re-issued.
 *   3. `"completed"` means the fence provably finished: phase 3 tombstoned the op AND cleared the
 *      active tuple, so the container is in a known-clean state and a fresh attempt is a NEW op,
 *      not a re-dispatch of a live one. Exactly ONE such attempt is made.
 *   4. The retry's answer is taken as-is; if it too is ambiguous it is reconciled ONCE MORE (a
 *      container that IS stranded must still be caught) but never retried again. The budget is on
 *      RETRIES, not on reconciliations.
 *
 * The op-seq resync before the retry is a value no-op in the expected case — the backend's counter
 * already sits at `lastCompletedOpSeq + 1` because the lost call consumed exactly the seq the
 * server then tombstoned. It is made anyway, through the existing mechanism: `completed` is
 * `opSeq <= lastCompletedOpSeq`, so the server may legitimately be further ahead, and a
 * counter that disagrees produces a `lease-invalid` refusal indistinguishable from a real lease
 * loss. One cheap read on a rare path buys that away.
 *
 * The fresh `attemptId` needs nothing here: the backend mints one per call (`bcdev-backend.ts`).
 */
async function runFenced(
  backend: ExecutionBackend,
  safety: SessionSafety,
  ref: TestMethodRef,
  opts: { coverage: CoverageMode; timeoutMs: number; alone?: true },
  leaseSession: LeaseSession | undefined,
  emit: RunEmitter,
  resyncOpSeq?: () => Promise<void>,
): Promise<FencedRunOutcome> {
  const first = await runOnce(backend, safety, ref, opts, resyncOpSeq, emit);
  if (!isLostAck(first)) return { verdict: first, lostAck: "none", retried: false };
  // Announce it. A lost ack is rare, it means a result really was thrown away, and a silent
  // recovery is indistinguishable from the fault never happening — which is exactly the ambiguity
  // that made this intermittent expensive to diagnose in the first place.
  emit({
    type: "warning",
    code: "lost-ack-unreadable",
    message: `[lethal] ${ref.method}: unreadable answer from RunMutant (${first.failureMessage ?? "no detail"}) — reconciling against the operation marker before deciding anything`,
  });
  const firstOutcome = await reconcileFencedLostAck(leaseSession, first);
  if (firstOutcome === "unresolved") {
    return { verdict: first, lostAck: "unresolved", retried: false };
  }
  // R-204b (R202): a tombstone our own stop may have written proves nothing about the run, and a
  // hang need not recur, so a passing retry here could turn a real timeout into a survivor.
  if (!stopIsRetrySafe(first.stopState)) {
    return {
      verdict: first,
      lostAck: firstOutcome,
      retried: false,
      cause: "stop-outcome-unconfirmed",
    };
  }
  // R194 (second half): the two retry-safe outcomes say DIFFERENT things and the warning must
  // not borrow one's words for the other. `completed`: the fence ran to phase 3 and only the
  // result was lost. `not-started`: as of the reconciling read, phase 1 had not claimed our
  // attempt, so nothing of ours executed; the request died on the wire or was refused.
  emit({
    type: "warning",
    code: firstOutcome === "completed" ? "lost-ack-retry" : "lost-ack-not-started",
    message:
      firstOutcome === "completed"
        ? `[lethal] ${ref.method}: the operation was confirmed COMPLETE server-side, so the container is clean and only the result was lost — retrying once as a fresh attempt`
        : `[lethal] ${ref.method}: the server's operation marker shows this attempt was never claimed (idle, last completed op is the one before ours), so nothing of ours executed — the request died on the wire or was refused. Retrying once as a fresh attempt (R194)`,
  });
  // The resync is a lease call on the same transport that just failed. Unguarded it would throw
  // out of the session with no report and no quarantine record; guarded, a failed resync is what
  // it is: unresolved, and the ordinary quarantine applies.
  if (resyncOpSeq !== undefined) {
    try {
      await resyncOpSeq();
    } catch (err) {
      emit({
        type: "warning",
        code: "lost-ack-resync-failed",
        message: `[lethal] ${ref.method}: the op-seq resync before the retry failed (${messageOf(err)}) — treating the lost ack as unresolved rather than retrying on a counter that may be wrong`,
      });
      return { verdict: first, lostAck: "unresolved", retried: false };
    }
  }
  const original = first.fencedOp;
  const retry = await runOnce(backend, safety, ref, opts, resyncOpSeq, emit);
  const provenance = {
    retryAfter: firstOutcome,
    ...(original !== undefined ? { original } : {}),
  };
  if (!isLostAck(retry)) return { verdict: retry, lostAck: "none", retried: true, ...provenance };
  const retryOutcome = await reconcileFencedLostAck(leaseSession, retry);
  // A retry whose ack was ALSO lost is reconciled once and never retried again. If it too reads as
  // never claimed, that is evidence about the transport, not about the request, and the counter
  // the retry consumed now sits one ahead of the server's: quarantine rather than continue on a
  // counter that would refuse the next mutant as a lease loss (review finding F3).
  const lostAck = retryOutcome === "not-started" ? "unresolved" : retryOutcome;
  return {
    verdict: retry,
    lostAck,
    retried: true,
    ...provenance,
    // R-204b: the retry's own unrefused stop makes its ending unconfirmed too, never `result-lost`;
    // an unresolved retry keeps its quarantine.
    ...(lostAck !== "unresolved" && !stopIsRetrySafe(retry.stopState)
      ? { cause: "stop-outcome-unconfirmed" as const }
      : {}),
  };
}

/** R198: what one `runMany` call resolved to after design §5's lost-ack handling. */
interface FencedManyOutcome {
  readonly result: RunManyResult;
  readonly lostAck: LostAckOutcome | "none";
  readonly retried: boolean;
  readonly retryAfter?: LostAckOutcome;
  readonly original?: { readonly attemptId: string; readonly opSeq: number };
}

/**
 * R198: `runFenced`'s twin for a group call. The same four steps, at the op grain: a call-level
 * unreadable answer is reconciled with the GROUP's budget (a chunk legitimately runs for minutes,
 * and rule 2's 8 s poll would condemn a healthy one as stranded), a `completed`/`not-started`
 * reconciliation earns ONE fresh attempt of the WHOLE chunk (a new op), and a retry whose ack is
 * also lost is reconciled once more and never retried. The retry's first failure is the retry's
 * `killingTest`, stated as such in the design (§3.5).
 */
async function runFencedMany(
  backend: ExecutionBackend,
  safety: SessionSafety,
  chunk: RunManyOpts,
  leaseSession: LeaseSession | undefined,
  emit: RunEmitter,
  resyncOpSeq: (() => Promise<void>) | undefined,
  mutantId: string,
): Promise<FencedManyOutcome> {
  const runMany = backend.runMany;
  if (runMany === undefined) throw new Error("runFencedMany: backend has no runMany");
  const groupBudgetMs = chunk.requestCeilingMs + chunk.stopGraceMs;
  const label = `${chunk.methods[0]?.ref.method ?? "?"}${chunk.methods.length > 1 ? ` (+${chunk.methods.length - 1} more)` : ""}`;
  const once = async (): Promise<RunManyResult> => {
    safety.assertSafe(`runMany(${label})`);
    const r = await runMany.call(backend, chunk);
    emit({
      type: "group-call",
      mutantId,
      attemptId: r.fencedOp.attemptId,
      opSeq: r.fencedOp.opSeq,
      methods: chunk.methods.length,
      ...(r.kind === "verdicts" ? { ranCount: r.ranCount, endedBy: r.endedBy } : {}),
    });
    if (r.kind === "verdicts") for (const v of r.verdicts) announceRecovered(v, emit);
    return r;
  };
  const first = await once();
  // R-204b: renames a call-level ending whose answer we could not use after a stop that may have
  // been accepted. The malformed and run-error endings never retry, so for them only the name moves.
  const unconfirmed = (r: RunManyResult): RunManyResult =>
    r.kind === "call" ? { ...r, cause: "stop-outcome-unconfirmed" } : r;
  const renameMalformed = (r: RunManyResult): RunManyResult =>
    r.kind === "call" &&
    (r.cause === "group-answer-malformed" || r.cause === "group-run-error") &&
    !stopIsRetrySafe(r.verdict.stopState)
      ? unconfirmed(r)
      : r;
  if (first.kind !== "call" || !isLostAck(first.verdict)) {
    return { result: renameMalformed(first), lostAck: "none", retried: false };
  }
  emit({
    type: "warning",
    code: "lost-ack-unreadable",
    message: `[lethal] ${label}: unreadable answer from RunMutantMany (${first.verdict.failureMessage ?? "no detail"}) — reconciling against the operation marker before deciding anything`,
  });
  const firstOutcome = await reconcileFencedLostAck(leaseSession, first.verdict, groupBudgetMs);
  if (firstOutcome === "unresolved")
    return { result: first, lostAck: "unresolved", retried: false };
  // R-204b (R202): as in `runFenced`, no retry unless every stop in the call was refused.
  if (!stopIsRetrySafe(first.verdict.stopState)) {
    return { result: unconfirmed(first), lostAck: firstOutcome, retried: false };
  }
  emit({
    type: "warning",
    code: firstOutcome === "completed" ? "lost-ack-retry" : "lost-ack-not-started",
    message:
      firstOutcome === "completed"
        ? `[lethal] ${label}: the grouped operation was confirmed COMPLETE server-side, so the container is clean and only the answer was lost — retrying the whole chunk once as a fresh attempt`
        : `[lethal] ${label}: the server's operation marker shows this grouped attempt was never claimed, so nothing of ours executed — retrying the whole chunk once as a fresh attempt (R194)`,
  });
  if (resyncOpSeq !== undefined) {
    try {
      await resyncOpSeq();
    } catch (err) {
      emit({
        type: "warning",
        code: "lost-ack-resync-failed",
        message: `[lethal] ${label}: the op-seq resync before the retry failed (${messageOf(err)}) — treating the lost ack as unresolved rather than retrying on a counter that may be wrong`,
      });
      return { result: first, lostAck: "unresolved", retried: false };
    }
  }
  const original = first.verdict.fencedOp;
  const retry = await once();
  const provenance = {
    retryAfter: firstOutcome,
    ...(original !== undefined ? { original } : {}),
  };
  if (retry.kind !== "call" || !isLostAck(retry.verdict)) {
    return { result: renameMalformed(retry), lostAck: "none", retried: true, ...provenance };
  }
  const retryOutcome = await reconcileFencedLostAck(leaseSession, retry.verdict, groupBudgetMs);
  const lostAck = retryOutcome === "not-started" ? "unresolved" : retryOutcome;
  return {
    // R-204b: as for the first attempt; an unresolved retry keeps its quarantine.
    result:
      lostAck !== "unresolved" && !stopIsRetrySafe(retry.verdict.stopState)
        ? unconfirmed(retry)
        : retry,
    lostAck,
    retried: true,
    ...provenance,
  };
}

/**
 * R198: one step of a mutant's covering loop, whichever path produced it. The loop body reads the
 * same tuple `runFenced` returned before, plus the two budgets it needs for two different jobs
 * (`testBudgetMs` for the operator-facing note, `groupBudgetMs` for classifying a refused retry),
 * plus the group path's per-mutant `cause` and its session-abort text, both absent on the
 * sequential path.
 */
interface CoveringStep {
  readonly ref: TestMethodRef;
  readonly verdict: TestVerdict;
  readonly lostAck: LostAckOutcome | "none";
  readonly retried: boolean;
  readonly retryAfter?: LostAckOutcome;
  readonly original?: { readonly attemptId: string; readonly opSeq: number };
  /** R516 (M2): the budget the run was SENT (`timeoutMs` on the single path, the method's
   *  `budgetMs` on the grouped path), never recomputed: a timeout confirm is judged against it. */
  readonly testBudgetMs: number;
  /** R516 (I3 c): where `testBudgetMs` came from; it picks the cause of an unconfirmed timeout. */
  readonly testBudgetSource: BudgetSource;
  readonly groupBudgetMs: number;
  readonly opKind: "single" | "many";
  /** R534: plus al-runner's answered-row causes (`TestVerdict.runnerRow`), single path only. */
  readonly cause?: RunManyCause | "runner-test-error" | "runner-refused";
  readonly abortSession?: string;
  /**
   * R206 §2.4: the 1-based position of `ref` within the CALL that ran it (1 on the sequential
   * path, where every call runs one method), and the call's methods 1..position with their
   * budgets, which is exactly what a warm confirmation replays: never `ordered`'s prefix, which
   * differs under chunking.
   */
  readonly groupPosition: number;
  readonly chunkPrefix: readonly { readonly ref: TestMethodRef; readonly budgetMs: number }[];
  /** The ceiling and grace the call ran under; the replay runs under the same. */
  readonly callSettings: { readonly requestCeilingMs: number; readonly stopGraceMs: number };
  /** R688: a group call BC refused whole with `suite-unresolved ... found 0`. Recorded only: the
   *  generator then runs that chunk's methods one at a time. */
  readonly discoveryRefused?: true;
  /** PR-606: the planned call (0-based) this step was sent in, when it was sent exactly as planned. */
  readonly planCall?: number;
  /** PR-606: the control's `elapsedMs` for the whole call that ran this step (control 1.0.0.34). */
  readonly callElapsedMs?: number;
}

/** PR-606: one mutant's planned calls (indexes into its `ordered`), the next to send, and why the walk left them. */
interface PlanState {
  readonly calls: readonly (readonly number[])[];
  next: number;
  offPlan: string | undefined;
}

/**
 * R516 (I3 c): which figure set a covering test's budget, `max(2 x duration, floor)`. `durationMs`
 * is the duration the budget was derived from (the larger of the baseline's and, R515, a passing
 * timeout confirm's this shard), also on `floor`, where it is what the floor outranked.
 */
type BudgetSource =
  | { readonly kind: "floor"; readonly durationMs: number }
  | { readonly kind: "baseline"; readonly durationMs: number }
  | { readonly kind: "confirm"; readonly confirmOf: string; readonly durationMs: number };

/** R516: a covering test's budget and its source, as `runMutantsOnBackend`'s `budgetOf` gives it. */
interface TestBudget {
  readonly ms: number;
  readonly source: BudgetSource;
}

/** R198: the group-run settings the covering loop dispatches under, or `undefined` for sequential. */
interface GroupRunSettings {
  readonly maxMethodsPerCall: number;
  readonly requestCeilingMs: number;
  readonly stopGraceMs: number;
}

/**
 * R198: one single-method covering run as a `CoveringStep`, at `budget`. R577: a module function so
 * the kill reproduction runs the killer exactly as the covering loop did, at the budget the
 * killing run was SENT (never a recomputed one).
 */
async function singleStep(
  ctx: {
    readonly backend: ExecutionBackend;
    readonly safety: SessionSafety;
    readonly leaseSession: LeaseSession | undefined;
    readonly emit: RunEmitter;
    readonly resyncOpSeq: (() => Promise<void>) | undefined;
  },
  ref: TestMethodRef,
  budget: TestBudget,
  // PR-51 (F1): run the test alone (see `RunOpts.alone`).
  alone?: true,
): Promise<CoveringStep> {
  const { ms, source } = budget;
  const out = await runFenced(
    ctx.backend,
    ctx.safety,
    ref,
    { coverage: "none", timeoutMs: ms, ...(alone === true ? { alone } : {}) },
    ctx.leaseSession,
    ctx.emit,
    ctx.resyncOpSeq,
  );
  return {
    ref,
    verdict: out.verdict,
    lostAck: out.lostAck,
    retried: out.retried,
    ...(out.retryAfter !== undefined ? { retryAfter: out.retryAfter } : {}),
    ...(out.original !== undefined ? { original: out.original } : {}),
    // R-204b: the single path's two causes, carried exactly as the grouped call's are. R534:
    // al-runner's answered row, keyed on `runnerRow` ONLY (never on `completed-accepted`, which
    // R488/R491's refusals also carry and which must still abort).
    ...(out.cause !== undefined
      ? { cause: out.cause }
      : out.verdict.stopRefusal !== undefined
        ? { cause: out.verdict.stopRefusal }
        : out.verdict.runnerRow !== undefined
          ? { cause: out.verdict.runnerRow }
          : // R1131: the bcdev backend's start-WorkDate refusal, taken as a step cause like R198's.
            out.verdict.workDateRefusal !== undefined
            ? { cause: out.verdict.workDateRefusal }
            : {}),
    testBudgetMs: ms,
    testBudgetSource: source,
    groupBudgetMs: ms,
    opKind: "single",
    groupPosition: 1,
    chunkPrefix: [{ ref, budgetMs: ms }],
    callSettings: { requestCeilingMs: ms, stopGraceMs: 0 },
  };
}

/**
 * R198: the covering loop's dispatcher. On a backend WITHOUT `runMany` (or with group runs
 * disabled) it is today's loop: one `runFenced` per test in R197's order. On a backend WITH it, it
 * walks `ordered` with a cursor, IN ORDER, never skipping: a chunk is a CONTIGUOUS run of fittable
 * methods (budget + grace inside the ceiling) starting at the cursor, at most `maxMethodsPerCall`
 * long, ending before the first unfittable method; an unfittable method goes alone, at its
 * position, through `runFenced`, so the order the sequential path would meet the first failure in
 * is preserved exactly. A `cap` answer advances the cursor by `ranCount` and issues the next call
 * (a new op) for the rest.
 *
 * The consumer breaks out of the iteration at the first non-pass step, exactly as it broke out of
 * the old `for` loop, and this generator is then never pulled again.
 *
 * R688: `skip` holds the test codeunits whose discovery the mutant blanked (the consumer adds one
 * after a confirmed found-0, between pulls); their tests are not sent again. A group call BC
 * refuses whole with `suite-unresolved ... found 0` is yielded once, marked `discoveryRefused`, and
 * that chunk's methods are then run one at a time, in order, so every found-0 the consumer handles
 * comes from a one-codeunit discovery and the first failure is met where sequential meets it.
 */
async function* coveringRuns(args: {
  readonly backend: ExecutionBackend;
  readonly safety: SessionSafety;
  readonly ordered: readonly TestMethodRef[];
  readonly budgetOf: (ref: TestMethodRef) => TestBudget;
  readonly leaseSession: LeaseSession | undefined;
  readonly emit: RunEmitter;
  readonly resyncOpSeq: (() => Promise<void>) | undefined;
  readonly group: GroupRunSettings | undefined;
  readonly mutantId: string;
  readonly skip: ReadonlySet<number>;
  /** PR-81 (L1): runs just before each test is sent (a held confirm's re-activation). */
  readonly beforeRun?: () => Promise<void>;
  /** PR-606: the prune's planned calls; followed until the first departure, then today's chunking. */
  readonly plan?: PlanState;
}): AsyncGenerator<CoveringStep, void, undefined> {
  const single = async (ref: TestMethodRef): Promise<CoveringStep> => {
    await args.beforeRun?.();
    return singleStep(args, ref, args.budgetOf(ref));
  };
  const skipped = (ref: TestMethodRef) => args.skip.has(ref.codeunitId);
  const group = args.group;
  if (group === undefined || args.backend.runMany === undefined) {
    for (const ref of args.ordered) if (!skipped(ref)) yield await single(ref);
    return;
  }
  const fits = (ref: TestMethodRef) =>
    args.budgetOf(ref).ms + group.stopGraceMs <= group.requestCeilingMs;
  let work: readonly TestMethodRef[] = args.ordered;
  let cursor = 0;
  while (cursor < work.length) {
    // R688: drop skipped codeunits' tests from the unvisited tail before a chunk is built.
    work = [...work.slice(0, cursor), ...work.slice(cursor).filter((ref) => !skipped(ref))];
    const head = work[cursor];
    if (head === undefined) return;
    // PR-606: the next planned call, when the walk is still on its plan and the tests at the cursor are that call's.
    const plan = args.plan;
    let planned = plan?.offPlan === undefined ? plan?.calls[plan.next] : undefined;
    if (plan !== undefined && plan.offPlan === undefined) {
      const got = work.slice(cursor, cursor + (planned?.length ?? 0));
      if (
        planned === undefined ||
        got.length !== planned.length ||
        planned.some((i, k) => {
          const want = args.ordered[i];
          const g = got[k];
          return want === undefined || g === undefined || testKeyOf(want) !== testKeyOf(g);
        })
      ) {
        plan.offPlan = `the tests at the cursor are not planned call ${plan.next + 1}`;
        planned = undefined;
      }
    }
    const planCall = plan !== undefined && planned !== undefined ? plan.next : undefined;
    const leave = (why: string) => {
      if (plan !== undefined && plan.offPlan === undefined) plan.offPlan = why;
    };
    if (!fits(head)) {
      const step = await single(head);
      if (planCall !== undefined && planned?.length === 1 && plan !== undefined) {
        plan.next += 1;
        yield { ...step, planCall };
      } else {
        leave(`${head.method} does not fit a call but was planned with others`);
        yield step;
      }
      cursor += 1;
      continue;
    }
    const methods: { ref: TestMethodRef; budgetMs: number }[] = [];
    // R516 (M2): each method's budget SOURCE beside the `budgetMs` it is sent, index for index.
    const sources: BudgetSource[] = [];
    const limit = planned !== undefined ? planned.length : group.maxMethodsPerCall;
    for (let i = cursor; i < work.length && methods.length < limit; i++) {
      const ref = work[i];
      if (ref === undefined || !fits(ref)) break;
      const b = args.budgetOf(ref);
      methods.push({ ref, budgetMs: b.ms });
      sources.push(b.source);
    }
    const onPlan = planCall !== undefined && methods.length === planned?.length;
    if (planCall !== undefined && !onPlan)
      leave(`planned call ${planCall + 1} holds a method that does not fit a call`);
    const tag = onPlan && planCall !== undefined ? { planCall } : {};
    // R516 (M2): the budget method `position` (1-based) was SENT, read from the call itself.
    const sentAt = (position: number) => {
      const m = methods[position - 1];
      const source = sources[position - 1];
      if (m === undefined || source === undefined) {
        throw new Error(
          `coveringRuns: mutant ${args.mutantId}'s call has ${methods.length} method(s), so it has no position ${position} — caller-contract violation`,
        );
      }
      return { testBudgetMs: m.budgetMs, testBudgetSource: source };
    };
    // R206 §3: two equal (codeunitId, method) pairs in one call is a caller-contract violation,
    // refused HERE, before dispatch, where the message can name the mutant. The server's own
    // collision check (`suite-unresolved`) is the second line, not the first.
    const seenPairs = new Set<string>();
    for (const { ref } of methods) {
      const key = testKeyOf(ref);
      if (seenPairs.has(key)) {
        throw new Error(
          `coveringRuns: mutant ${args.mutantId}'s covering set names ${ref.codeunitId}.${ref.method} twice in one call — a duplicate pair would resolve to one function line (R206)`,
        );
      }
      seenPairs.add(key);
    }
    const chunk: RunManyOpts = {
      methods,
      requestCeilingMs: group.requestCeilingMs,
      stopGraceMs: group.stopGraceMs,
    };
    const callSettings = {
      requestCeilingMs: group.requestCeilingMs,
      stopGraceMs: group.stopGraceMs,
    };
    const groupBudgetMs = group.requestCeilingMs + group.stopGraceMs;
    await args.beforeRun?.();
    const out = await runFencedMany(
      args.backend,
      args.safety,
      chunk,
      args.leaseSession,
      args.emit,
      args.resyncOpSeq,
      args.mutantId,
    );
    const provenance = {
      lostAck: out.lostAck,
      retried: out.retried,
      ...(out.retryAfter !== undefined ? { retryAfter: out.retryAfter } : {}),
      ...(out.original !== undefined ? { original: out.original } : {}),
    };
    if (out.result.kind === "call") {
      const { verdict, cause, abortSession, methodIndex } = out.result;
      const position = Math.min(Math.max(methodIndex, 1), methods.length);
      if (
        cause === undefined &&
        abortSession === undefined &&
        verdict.operation === undefined &&
        groupedFoundNone(verdict.failureMessage) !== undefined
      ) {
        // R688: BC refused the whole chunk because discovery listed no methods for one pair. Run
        // the chunk one method at a time instead; the consumer confirms any single found-0.
        leave("a call was refused whole for a found-0 (R688)");
        yield {
          ...provenance,
          ref: verdict.ref,
          verdict,
          ...sentAt(position),
          groupBudgetMs,
          opKind: "many",
          groupPosition: position,
          chunkPrefix: methods.slice(0, position),
          callSettings,
          discoveryRefused: true,
        };
        for (const { ref } of methods) if (!skipped(ref)) yield await single(ref);
        cursor += methods.length;
        continue;
      }
      // PR-606: the plan is left only if the walk goes on (R577); the cursor check above sees that.
      yield {
        ...provenance,
        ref: verdict.ref,
        verdict,
        ...sentAt(position),
        groupBudgetMs,
        opKind: "many",
        ...(cause !== undefined ? { cause } : {}),
        ...(abortSession !== undefined ? { abortSession } : {}),
        groupPosition: position,
        chunkPrefix: methods.slice(0, position),
        callSettings,
        ...tag,
      };
      // R577 (I4): the consumer pulls again after a timeout only when its kill did not reproduce;
      // the walk then goes on after it. Every other call-level ending ends the walk, as before.
      if (verdict.outcome !== "timeout" || cause !== undefined) return;
      cursor += position;
      continue;
    }
    // PR-606: a planned call that ran whole moves the plan on; a cap leaves it. A failure ends the walk, or (R577) the
    // walk goes on mid-call, which the cursor check above sees.
    if (onPlan && plan !== undefined) {
      if (out.result.endedBy === "complete" && out.result.ranCount === methods.length)
        plan.next += 1;
      else if (out.result.endedBy !== "failure")
        leave(
          `planned call ${plan.next + 1} ended by ${out.result.endedBy} after ${out.result.ranCount} of ${methods.length}`,
        );
    }
    const elapsed =
      out.result.elapsedMs !== undefined ? { callElapsedMs: out.result.elapsedMs } : {};
    for (const [i, verdict] of out.result.verdicts.entries()) {
      yield {
        ...provenance,
        ref: verdict.ref,
        verdict,
        ...sentAt(i + 1),
        groupBudgetMs,
        opKind: "many",
        groupPosition: i + 1,
        chunkPrefix: methods.slice(0, i + 1),
        callSettings,
        ...tag,
        ...elapsed,
      };
    }
    // `complete` means every method of THIS call ran (the transport refuses a `complete` with
    // fewer entries than the call asked for) and `cap` a prefix of it; either way the cursor
    // advances by what ran and the next call, if any, takes the rest. The loop's attempted-set
    // guard is what catches an answer whose `ranCount` outran its entries. A `failure` advances
    // the same way: the consumer breaks at a failure, so the walk ends there, except (R577, I4)
    // after a kill that did not reproduce, when the walk goes on after the failed method.
    cursor += out.result.ranCount;
  }
}

/** PR-606 (review M1): a warm replay ended in a way that aborts the session, as the same ending would in the walk. */
export class ReplayAbortError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReplayAbortError";
  }
}

/** PR-606: one batch's reach-prune inputs (`pruneBatchOf`). */
interface PruneBatch {
  readonly settings: BcReachPruneSettings;
  /** Test (`pruneTestKey`) -> its cold baseline lines; absent when the batch has no usable cold row for it. */
  readonly cold: ReadonlyMap<string, LineEvidence>;
  /** The deployed artifact's id (random per publish), so no other publish's replay can ever match a key. */
  readonly buildHash: string;
  readonly server: string;
  readonly controlVersion: string;
  /** Every eligible mutant's `<objectKey>:<bcReachLine>` in the batch: where two replays must agree (review S1). */
  readonly reachLines: readonly string[];
  /** This batch's replays, by key: the first replay (also recorded) and, with the double replay, the second. */
  readonly first: Map<string, ReplayVerdict>;
  readonly second: Map<string, ReplayVerdict>;
}

function shadowMutantOf(m: MutantManifestEntry, attribution: string | undefined): ShadowMutant {
  return {
    objectType: m.objectType,
    objectId: m.codeunitId,
    reachGrain: m.reachGrain,
    reachLine: m.reachLine,
    bcReachLine: m.bcReachLine,
    attribution,
    stranded: false, // a prune run refuses --resume, so no mutant arrives stranded from an earlier run
  };
}

/**
 * PR-606: the batch's prune inputs, read once, before any mutant call: the control version (1.0.0.34 for `elapsedMs`
 * and the coverage call, refused by name below it), the cold lines, the eligible reach lines. Says the arming line.
 */
async function pruneBatchOf(a: {
  readonly settings: BcReachPruneSettings;
  readonly backend: ExecutionBackend;
  readonly baseline: readonly { readonly ref: TestMethodRef; readonly verdict: TestVerdict }[];
  readonly lineEvidence: ReadonlySet<TestMethodRef>;
  readonly mutants: readonly MutantManifestEntry[];
  readonly coverageAttribution: ReadonlyMap<string, string>;
  readonly artifactId: string | undefined;
  readonly server: string;
  readonly batchIndex: number;
}): Promise<PruneBatch> {
  if (a.backend.controlVersion === undefined)
    throw new BcReachPruneRefusedError(
      "bc-reach-prune-control-too-old",
      "this backend cannot read the LethAL Control version",
    );
  const controlVersion = await a.backend.controlVersion();
  assertReplayControlVersion(controlVersion);
  if (a.artifactId === undefined)
    throw new Error("pruneBatchOf: the batch has no artifact id — caller-contract violation");
  const cold = new Map<string, LineEvidence>();
  for (const b of a.baseline) {
    const cov = b.verdict.coverage;
    if (!a.lineEvidence.has(b.ref) || b.verdict.outcome !== "pass" || cov === undefined) continue;
    // PR-578: an absent field is a fenced row that hit no declared line, i.e. none of the artifact.
    cold.set(pruneTestKey(b.ref), cov.lineEvidence ?? {});
  }
  const reachLines = new Set<string>();
  for (const m of a.mutants) {
    const line = m.bcReachLine;
    if (line === null || line === undefined) continue;
    if (ineligibleBecause(shadowMutantOf(m, a.coverageAttribution.get(m.mutantId))).length > 0)
      continue;
    reachLines.add(`${objectKeyOf(m.objectType, m.codeunitId, "bc reach prune")}:${line}`);
  }
  const s = a.settings;
  console.warn(
    `[lethal] bc-reach-prune ${s.mode}${s.doubleReplay ? " (double replay)" : ""}: batch ${a.batchIndex + 1} runs every mutant in planned calls (ceiling ${PRUNE_PLAN.requestCeilingMs} ms, grace ${PRUNE_PLAN.stopGraceMs} ms, P ${PRUNE_PLAN.plannedCapMs} ms)${s.mode === "shadow" ? "; each eligible mutant's sequence is replayed unmutated first and its E0/SUFFIX decision recorded; NOTHING is dropped" : "; no replay, no decision"} (PR-606, control ${controlVersion})`,
  );
  return {
    settings: s,
    cold,
    buildHash: a.artifactId,
    server: a.server,
    controlVersion,
    reachLines: [...reachLines].sort(),
    first: new Map(),
    second: new Map(),
  };
}

/**
 * PR-606 (review B1): the warm replay as a `ReplayBackend` whose calls go through the walk's own fenced path
 * (`runFencedMany`: assertSafe, lost-ack reconcile, op-seq resync, one retry) and whose non-verdict endings go through
 * `classifyNonVerdictStep`, which quarantines and latches a stranded or unresolved one exactly as for a covering call:
 * the session then stops (`assertSafe` throws), never "no evidence" with a replay still running. A retried call gives
 * no evidence (spec S7).
 */
function fencedReplayBackend(a: {
  readonly backend: ExecutionBackend;
  readonly safety: SessionSafety;
  readonly leaseSession: LeaseSession | undefined;
  readonly emit: RunEmitter;
  readonly resyncOpSeq: (() => Promise<void>) | undefined;
  readonly m: MutantManifestEntry;
  readonly controlVersion: string;
  readonly quarantineStore: QuarantineStore | undefined;
  readonly resourceKey: string | undefined;
  readonly nowIso: () => string;
  readonly stopHungSessions: boolean | undefined;
  readonly stop: () => boolean;
}): ReplayBackend {
  return {
    activate: (id) => activateOnce(a.backend, a.safety, id),
    controlVersion: async () => a.controlVersion,
    batchWorkDate: () => a.backend.batchWorkDate?.(),
    replayCall: async (opts) => {
      if (a.stop()) return { kind: "call", why: "the clock or a signal stopped the run" };
      const chunk: RunManyOpts = { ...opts, confirmation: true, replayCoverage: true };
      const out = await runFencedMany(
        a.backend,
        a.safety,
        chunk,
        a.leaseSession,
        a.emit,
        a.resyncOpSeq,
        a.m.mutantId,
      );
      if (out.result.kind === "call") {
        const { verdict, cause, abortSession, methodIndex } = out.result;
        const j = Math.min(Math.max(methodIndex, 1), opts.methods.length);
        const decided = await classifyNonVerdictStep(
          {
            lostAck: out.lostAck,
            retried: out.retried,
            ...(out.retryAfter !== undefined ? { retryAfter: out.retryAfter } : {}),
            ...(out.original !== undefined ? { original: out.original } : {}),
            ref: verdict.ref,
            verdict,
            testBudgetMs: opts.methods[j - 1]?.budgetMs ?? 0,
            testBudgetSource: { kind: "baseline", durationMs: 0 }, // not read by classifyNonVerdictStep
            groupBudgetMs: opts.requestCeilingMs + opts.stopGraceMs,
            opKind: "many",
            ...(cause !== undefined ? { cause } : {}),
            ...(abortSession !== undefined ? { abortSession } : {}),
            groupPosition: j,
            chunkPrefix: opts.methods.slice(0, j),
            callSettings: { requestCeilingMs: opts.requestCeilingMs, stopGraceMs: opts.stopGraceMs },
          },
          {
            m: a.m,
            leaseSession: a.leaseSession,
            safety: a.safety,
            quarantineStore: a.quarantineStore,
            resourceKey: a.resourceKey,
            nowIso: a.nowIso,
            what: `the reach prune's warm replay for ${a.m.mutantId}`,
            ...(a.stopHungSessions !== undefined ? { stopHungSessions: a.stopHungSessions } : {}),
          },
        );
        a.safety.assertSafe(`the warm replay for ${a.m.mutantId}`);
        // Review M1: an ending that aborts the session in the walk (an identity disagreement, a missing route) aborts
        // it here too, never "no evidence".
        if (abortSession !== undefined || decided?.transportError === true)
          throw new ReplayAbortError(
            `the reach prune's warm replay for ${a.m.mutantId} ended the session: ${abortSession ?? decided?.failureNote ?? verdict.failureMessage ?? "transport error"}`,
          );
        return replayAnswerOf(out.result);
      }
      if (out.retried)
        return { kind: "call", why: `answer lost and retried (${out.retryAfter ?? "?"}): S7` };
      return replayAnswerOf(out.result);
    },
  };
}

/**
 * PR-606: the warm replay of one mutant's planned sequence: once, or twice with the double replay. Each replay is
 * fresh: the store is never read (review S2), only written (the first replay), and each key replays once per batch.
 * Any throw that does not leave the session unsafe becomes "no evidence" (review S5), so a replay never moves a
 * verdict; an unsafe session rethrows, as the walk's own calls would.
 */
async function pruneReplay(a: {
  readonly prune: PruneBatch;
  readonly fenced: ReplayBackend;
  readonly safety: SessionSafety;
  readonly store: ResultsStore;
  readonly runId: number;
  readonly refs: readonly TestMethodRef[];
  readonly methods: readonly { readonly key: string; readonly baselineMs: number; readonly budgetMs: number }[];
}): Promise<{ readonly warm: WarmOutcome; readonly key: string | undefined; readonly ms: number }> {
  const started = monoNow();
  const run = async (cache: Map<string, ReplayVerdict>, record: boolean) =>
    replaySequence({
      backend: a.fenced,
      store: {
        recordWarmReplay: (r) => {
          if (record) a.store.recordWarmReplay(r);
        },
        findWarmReplay: () => undefined,
      },
      cache,
      runId: a.runId,
      refs: a.refs,
      methods: a.methods,
      settings: PRUNE_PLAN,
      buildHash: a.prune.buildHash,
      server: a.prune.server,
    });
  try {
    const first = await run(a.prune.first, true);
    if (!a.prune.settings.doubleReplay)
      return { warm: { kind: "one", verdict: first.verdict }, key: first.key, ms: monoNow() - started };
    const second = await run(a.prune.second, false);
    return {
      warm: { kind: "two", first: first.verdict, second: second.verdict },
      key: first.key,
      ms: monoNow() - started,
    };
  } catch (err) {
    if (a.safety.isUnsafe || err instanceof ReplayAbortError) throw err;
    return {
      warm: { kind: "none", why: `the replay failed: ${messageOf(err)}` },
      key: undefined,
      ms: monoNow() - started,
    };
  }
}

/**
 * Is this verdict an UNREADABLE ANSWER — the only thing design §5's lost-ack handling applies to?
 *
 * Deliberately `=== "in-flight-unknown"` rather than `requiresUnsafeLatch`, which the two mutant-loop
 * branches use: those run AFTER `classifyLeaseVerdict` has already broken out on a `lease-lost`
 * answer, so the coarser predicate is exact there. `runFenced` runs BEFORE that classification, and
 * a `lease-lost` is a CONFIRMED server refusal — reconciling or retrying it would re-dispatch under
 * a lease this session cannot prove it holds, which is the opposite of what §6 requires.
 */
function isLostAck(v: TestVerdict): boolean {
  return v.operation === "in-flight-unknown";
}

/**
 * Records a GENUINE lease loss (design §6) — and refuses to proceed without a lease session.
 *
 * `SessionSafety.latchUnsafe` alone is NOT a safe fallback here, however plausible it looks: it
 * stops scheduling but leaves `lostBatchIndex` unset, so the current batch's already-recorded
 * verdicts — measured under a lease this session cannot prove it held — would ship untouched.
 * That silent skip is exactly the false verdict this layer exists to close, so a `lease-lost`
 * answer arriving with no lease session is treated as the caller-contract violation it is.
 * Unreachable in production: `runSession` refuses at session start when a lease-bindable
 * authoritative backend is configured without a lease.
 */
function noteLeaseLostOrThrow(leaseSession: LeaseSession | undefined, detail: string): void {
  if (leaseSession === undefined) {
    throw new Error(
      `runSession: a RunMutant answered lease-lost but this session holds no lease (${detail}) — refusing to latch without invalidating the batch whose verdicts were measured under it (design §6)`,
    );
  }
  leaseSession.noteLeaseLost(detail);
}

export interface LeaseSessionDeps {
  readonly client: LeaseApi;
  readonly lease: Lease;
  readonly safety: SessionSafety;
  readonly ttlSeconds: number;
  readonly timers: LeaseTimers;
  readonly sleep: (ms: number) => Promise<void>;
  readonly quarantineStore: QuarantineStore | undefined;
  readonly resourceKey: string | undefined;
  readonly nowIso: () => string;
  readonly runId: number;
  readonly emit: RunEmitter;
  /**
   * R508: called once, on the FIRST loss, after the latch is set. Writes the lost batch's
   * correction to the store at once, so a process killed before its `finally` (SIGKILL; a SIGINT
   * or SIGTERM only spends the time budget, R955) does not leave that batch carryable. Must not throw.
   */
  readonly onLost: (batchIndex: number) => void;
  /**
   * R1227: where the run stands, read before each renew: its highest mutant row id and baseline
   * snapshot id, and the `seq` of the last `mutant-scored` event. Must not throw.
   */
  readonly windowMark: () => DegradedWindowMark;
  /**
   * R1227: called once, at the stop, with the window. Writes it to the store at once, like `onLost`;
   * the session's teardown writes again (`invalidateDegradedWindow`). Must not throw. PR-466 (B1): it may
   * return the window that STANDS (the earlier one wins), which the warning names.
   */
  readonly onDegraded: (
    window: DegradedWindowStart,
    note: string,
  ) => { readonly afterMutantId: number; readonly afterSeq: number } | undefined;
}

/** R1227: where the run stood when a renew began. */
export interface DegradedWindowMark {
  readonly mutantId: number;
  readonly snapshotId: number;
  readonly scoredSeq: number;
}

/** R1227: the window a renew stop opened: rows with an id after `afterMutantId` are suspect. */
export interface DegradedWindowStart {
  readonly afterMutantId: number;
  readonly afterSnapshotId: number;
  readonly afterSeq: number;
}

/** R1227: this many `lease-renew-unanswered` warnings in a row, AND ... */
export const RENEW_UNANSWERED_STOP = 2;
/** ... this long (ms) since the last ANSWERED renew, stops the session. Fast failures alone never do. */
export const RENEW_UNANSWERED_STOP_MS = 100_000;

/**
 * The lease a session holds, plus everything the session does WITH it: the renew heartbeat, the
 * publish fence, op-seq reconciliation, lease-loss bookkeeping, and the op-gated release.
 *
 * Lease-loss is recorded here (not just on `SessionSafety`) because design §6 scopes verdict
 * invalidation to the batch that was in flight when the lease was lost: earlier batches stand,
 * since every `RunMutant` in them was individually phase-1/phase-3 fence-validated.
 */
export class LeaseSession {
  #handle: unknown;
  #ticking = false;
  /** R1227: when the last renew was ANSWERED (either outcome), in ms; the acquire counts as one. */
  #lastAnsweredAt: number;
  /** R1227: `lease-renew-unanswered` warnings since the last answered renew (a blip adds none). */
  #unansweredStreak = 0;
  /** R1227: where the run stood when the first failed tick since the last answered renew began. */
  #windowMark: DegradedWindowMark | undefined;
  /** R1227: set once, when the stop fires. */
  #renewStop: { readonly streak: number; readonly seconds: number } | undefined;
  #degraded: (DegradedWindowStart & { readonly note: string }) | undefined;
  /** R852: the last tick got no answer, so one more makes it `lease-renew-unanswered`. */
  #lastTickUnanswered = false;
  /** R852: a tick came and went while this renew was still open, so it counts as a tick. */
  #tickDropped = false;
  #stopped = false;
  #lostBatchIndex: number | undefined;
  /**
   * R249: an owned lease that `finish()` must NOT release, because a marker was set when a
   * `BeginPublish` was refused. It skips ONLY the release: `finish()` still reads the marker and
   * records a recycle for one it owns, since the marker may be our own op stranded by a lost ack.
   */
  #keepLease = false;
  /** The op seq of this batch's publish, used to re-seed the backend's RunMutant counter. */
  #lastPublishOpSeq: number | undefined;
  /** Updated by `runSession` at the top of every batch — the scope of a lease-lost invalidation. */
  currentBatchIndex = 0;
  /** R507: the first R-496 refusal any lease call met, for teardown to surface. */
  #refusal: UnfilteredExtensionsQueryError | undefined;
  /** R507: set once `takeRefusal()` has run; a later refusal is warned, never stored. */
  #refusalTaken = false;
  /** R739: set when the session ends; a refusal noted after it goes to the console, not an event. */
  #ended = false;
  private readonly d: LeaseSessionDeps;

  /** R739: the session is over; its emitter must not be used again. */
  end(): void {
    this.#ended = true;
  }

  constructor(d: LeaseSessionDeps) {
    // R507: ONE wrapper instead of edits to every `catch` below. Each lease call's error is
    // noted and rethrown, so every existing catch still does its fail-closed thing, and a
    // refusal those catches swallow (renew, reconcile, finish) still ends the session as itself.
    const inner = d.client;
    const note = (err: unknown): never => {
      this.noteRefusal(err);
      throw err;
    };
    const client: LeaseApi = {
      acquire: (...a) => inner.acquire(...a).catch(note),
      renew: (...a) => inner.renew(...a).catch(note),
      release: (...a) => inner.release(...a).catch(note),
      beginPublish: (...a) => inner.beginPublish(...a).catch(note),
      endPublish: (...a) => inner.endPublish(...a).catch(note),
      getOperationStatus: (...a) => inner.getOperationStatus(...a).catch(note),
      recoverOp: (...a) => inner.recoverOp(...a).catch(note),
    };
    this.d = { ...d, client };
    this.#lastAnsweredAt = monoNow();
  }

  /** R1227: the window the renew stop opened, for the teardown's second write. */
  get degradedWindow(): (DegradedWindowStart & { readonly note: string }) | undefined {
    return this.#degraded;
  }

  /** R1227: set once the session stopped for unanswered renews. */
  get renewStopped(): boolean {
    return this.#renewStop !== undefined;
  }

  /**
   * R507: a refused unfiltered extensions query on the lease path. The first is kept for teardown
   * and latches the session (not lease loss: no `lostBatchIndex`), so no new work starts; a later
   * one, or any after `takeRefusal()`, is warned, never dropped.
   */
  private noteRefusal(err: unknown): void {
    if (!(err instanceof UnfilteredExtensionsQueryError)) return;
    if (this.#refusalTaken || this.#refusal !== undefined) {
      const message = `[lethal] another refused unfiltered extensions query on the lease path: ${err.message}`;
      // R739: once the session has ended its subscribers may be closed, so a late one is a console line.
      if (this.#ended) console.warn(message);
      else this.d.emit({ type: "warning", code: "lease-refusal-extra", message });
      return;
    }
    this.#refusal = err;
    this.d.safety.latchUnsafe(
      `refused unfiltered extensions query on the lease path: ${err.message}`,
    );
  }

  /** R507: hands the recorded refusal to teardown, once. Later refusals are warned. */
  takeRefusal(): UnfilteredExtensionsQueryError | undefined {
    const r = this.#refusal;
    this.#refusal = undefined;
    this.#refusalTaken = true;
    return r;
  }

  /** The batch that was in flight when the lease was lost — `undefined` while the lease is held. */
  get lostBatchIndex(): number | undefined {
    return this.#lostBatchIndex;
  }

  /** design §6 step 3: a single-flight renew at ttl/3. */
  start(): void {
    this.#lastAnsweredAt = monoNow(); // R1227: the acquire was answered; the stop clock starts here
    const periodMs = Math.max(1, Math.floor((this.d.ttlSeconds * 1000) / 3));
    this.#handle = this.d.timers.setInterval(() => this.pulse(), periodMs);
  }

  stop(): void {
    this.#stopped = true;
    if (this.#handle !== undefined) {
      this.d.timers.clearInterval(this.#handle);
      this.#handle = undefined;
    }
  }

  /**
   * One heartbeat tick. SINGLE-FLIGHT: a tick that arrives while the previous renew is still in
   * flight is dropped, never queued — a slow round trip must not pile up renewals that then
   * arrive out of order.
   *
   * A THROWN renew is a lost ack, not a loss: design §6 is explicit that only `renewed:false` is
   * loss. It earns exactly one retry within the tick; if that also fails, the tick gives up and
   * the next one tries again (and if the lease really has gone, the very next `RunMutant` is
   * refused by the phase-1 fence, which IS a confirmed loss).
   *
   * R852: the retry comes at once, so one tick's two failures can be one brief blip. It is logged
   * as `lease-renew-blip`, which gates do not count. Two ticks in a row is
   * `lease-renew-unanswered`, and a tick dropped while a failing renew stalled counts as one: a
   * call times out at 30 s, so one stalled tick can outlast the 15 s ttl. Neither touches the
   * lease: only `renewed:false` is loss.
   */
  async pulse(): Promise<void> {
    if (this.#stopped) return;
    if (this.#ticking) {
      this.#tickDropped = true;
      return;
    }
    this.#ticking = true;
    this.#tickDropped = false;
    try {
      // R1227 (B1): read BEFORE the first renew, so rows recorded while a stalled renew waits fall
      // inside the window it may open. Inside the try: a throw cannot leave `#ticking` set.
      const mark = this.d.windowMark();
      let outcome: Awaited<ReturnType<LeaseApi["renew"]>>;
      try {
        outcome = await this.d.client.renew(this.d.lease, this.d.ttlSeconds);
      } catch (first) {
        // R504: after `stop()` (finish may have released) a renew answer is evidence of nothing.
        if (this.#stopped) return;
        try {
          outcome = await this.d.client.renew(this.d.lease, this.d.ttlSeconds);
        } catch (second) {
          const unanswered = this.#lastTickUnanswered || this.#tickDropped;
          this.d.emit({
            type: "warning",
            code: unanswered ? "lease-renew-unanswered" : "lease-renew-blip",
            message: `[lethal] lease renew could not be answered twice in a row (${messageOf(first)}; ${messageOf(second)}) — not treated as lease loss (design §6: only renewed:false is loss); the next tick retries`,
          });
          this.#lastTickUnanswered = true;
          this.#noteFailedTick(mark, unanswered);
          return;
        }
      }
      this.#lastTickUnanswered = false;
      // R1227: any ANSWER (renewed or not) ends the streak and the window.
      this.#lastAnsweredAt = monoNow();
      this.#unansweredStreak = 0;
      this.#windowMark = undefined;
      if (!outcome.renewed && !this.#stopped) {
        this.noteLeaseLost("RenewLease answered renewed:false — the lease is no longer ours");
      }
    } finally {
      this.#ticking = false;
    }
  }

  /**
   * R1227: a tick got no answer. The first since the last answered renew opens the window (at the
   * mark read before THIS tick's renew). The stop rule: `RENEW_UNANSWERED_STOP` warnings in a row AND
   * `RENEW_UNANSWERED_STOP_MS` since the last answered renew. Like `noteRefusal` it latches and does
   * NOT stop the heartbeat (the lease must not lapse under the operation in flight, and a lost lease
   * still reaches `noteLeaseLost`); it is not a lease loss and writes no `lost_batches` row.
   */
  #noteFailedTick(mark: DegradedWindowMark, unanswered: boolean): void {
    if (this.#stopped) return;
    this.#windowMark ??= mark;
    const window = this.#windowMark;
    if (!unanswered) return;
    this.#unansweredStreak += 1;
    if (this.#renewStop !== undefined) return;
    // The monotonic clock (PR-252), never a difference of two wall times; the ISO below is display.
    const elapsedMs = monoNow() - this.#lastAnsweredAt;
    if (this.#unansweredStreak < RENEW_UNANSWERED_STOP || elapsedMs < RENEW_UNANSWERED_STOP_MS) {
      return;
    }
    const seconds = Math.round(elapsedMs / 1000);
    const streak = this.#unansweredStreak;
    this.#renewStop = { streak, seconds };
    const since = new Date(Date.now() - elapsedMs).toISOString();
    this.d.safety.latchUnsafe(
      `${RENEW_UNANSWERED_REASON_PREFIX} ${streak} in a row, no answer for ${seconds} s since ${since}`,
    );
    const start: DegradedWindowStart = {
      afterMutantId: window.mutantId,
      afterSnapshotId: window.snapshotId,
      afterSeq: window.scoredSeq,
    };
    const note = degradedWindowNote(streak, seconds, since);
    this.#degraded = { ...start, note };
    // PR-466 (B1): the STORED window may be an earlier one (the slowdown stop's): the warning names that one.
    const stored = this.d.onDegraded(start, note) ?? start;
    this.d.emit({ type: "degraded-window", afterSeq: start.afterSeq, reason: note });
    const earlier =
      stored.afterMutantId < start.afterMutantId
        ? ` An EARLIER degraded window (the tier-slowdown stop's) already stands: the drop starts there, not at row ${start.afterMutantId}.`
        : "";
    this.d.emit({
      type: "warning",
      code: "lease-renew-unanswered-stop",
      message: `[lethal] the control app stopped answering lease renews: ${streak} in a row, no answer for ${seconds} s since ${since}. The session stops scoring. Mutant rows recorded after row ${stored.afterMutantId} (after event ${stored.afterSeq}) were measured while the tier was degraded: they are dropped from the report and from --resume. Restart the service tier (R1227).${earlier}`,
    });
  }

  /**
   * design §6: latch `SessionSafety` (reason `lease-lost`), stop renewing, and remember WHICH
   * batch was in flight. R508: on the first loss, `onLost` then invalidates that batch's stored
   * verdicts at once, and the session's `finally` does it again for any verdict recorded after
   * this note. Idempotent — the FIRST loss wins, like the latch itself.
   */
  noteLeaseLost(detail: string): void {
    const first = this.#lostBatchIndex === undefined;
    if (first) this.#lostBatchIndex = this.currentBatchIndex;
    this.stop(); // no renew after a loss, and no dangling timer
    // Latch BEFORE `onLost`: no new work may start while its store write runs.
    this.d.safety.latchUnsafe(`lease-lost: ${detail}`);
    if (first) this.d.onLost(this.currentBatchIndex);
  }

  /** The server accepts only `lastCompletedOpSeq + 1` (design §5), and this client's publish ops
   *  and the backend's run ops share ONE server-side sequence — so the authoritative value is
   *  read back, never guessed from the acquire grant alone. */
  private async nextOpSeq(): Promise<number> {
    const status = await this.d.client.getOperationStatus(this.d.lease, "", 0);
    return status.lastCompletedOpSeq + 1;
  }

  /**
   * Re-seeds the backend's RunMutant op-seq counter from the server's own `lastCompletedOpSeq`.
   *
   * Needed because the backend increments its counter per RunMutant call ISSUED (bcdev-backend.ts),
   * while the server advances `Last Completed Op Seq` only when an op actually completes. The one
   * in-session path that can desynchronise them is `runOnce`'s retry of a `pre-dispatch-rejected`
   * run: the first attempt consumed a counter value the server never saw, so the retry would send
   * a too-high `opSeq` and be refused as `lease-invalid` — indistinguishable, at the client, from
   * a genuinely lost lease. Reconciling here keeps that false lease-loss impossible.
   */
  async resyncOpSeq(backend: ExecutionBackend): Promise<void> {
    const status = await this.d.client.getOperationStatus(this.d.lease, "", 0);
    bindLeaseToBackend(backend, {
      ...this.d.lease,
      lastCompletedOpSeq: status.lastCompletedOpSeq,
    });
  }

  /** Re-binds the backend so its first RunMutant of this batch follows THIS batch's publish op. */
  rebindBackend(backend: ExecutionBackend): void {
    const publishOpSeq = this.#lastPublishOpSeq;
    if (publishOpSeq === undefined) return;
    bindLeaseToBackend(backend, { ...this.d.lease, lastCompletedOpSeq: publishOpSeq });
  }

  /**
   * design §6 step 2 — the publication fence. `BeginPublish` claims the operation marker so no
   * other session can acquire the lease across our publish; `EndPublish` tombstones it on every
   * CONFIRMED terminal outcome, success or deterministic failure.
   *
   * A publish whose result is genuinely UNKNOWN (`DeploymentError` with outcome `indeterminate`
   * or `anomalous` — the publish may have landed, or may still be landing) deliberately leaves
   * the marker set and records a durable `container-needs-recycle`: leaving the marker is what
   * stops the next session from publishing over a half-applied one.
   */
  async publish<T>(run: () => Promise<T>, attempted?: PublishIdentity): Promise<T> {
    const opSeq = await this.nextOpSeq();
    const attemptId = newAttemptId(`pub-${this.d.runId}-b${this.currentBatchIndex}`);
    const begun = await this.d.client.beginPublish(this.d.lease, attemptId, opSeq);
    if (!begun.begun) {
      const refusal = await this.onBeginPublishRefused(
        `BeginPublish refused (opSeq ${opSeq}, attemptId ${attemptId}, alreadyCompleted ${String(begun.alreadyCompleted)})`,
        begun.alreadyCompleted === true,
      );
      throw new LeaseUnavailableError(
        `BeginPublish refused for opSeq ${opSeq} — the lease or the operation marker is no longer ours (design §4)`,
        { beginPublishRefusal: refusal },
      );
    }
    let result: T;
    try {
      result = await run();
    } catch (err) {
      if (isConfirmedTerminalPublishFailure(err, attempted)) {
        await this.endPublish(attemptId, opSeq, "failed");
      } else {
        await this.recordRecycle(
          `publish operation ${opSeq} (attemptId ${attemptId}) ended with an UNKNOWN result — the marker is deliberately left set so no other session publishes across it: ${messageOf(err)}`,
        );
      }
      throw err;
    }
    await this.endPublish(attemptId, opSeq, "succeeded");
    this.#lastPublishOpSeq = opSeq;
    return result;
  }

  /**
   * R249: a refused `BeginPublish` always stops the session, but only a PROVEN loss skips the
   * release. The control app answers `{begun:false}` both for a tuple mismatch (lost) and for a
   * different attempt holding the active seq (still ours), and `alreadyCompleted:true` only for a
   * tombstoned opSeq under a matching tuple (ours). So:
   * - `alreadyCompleted`: ours. Latch; `finish()` releases through its op gate.
   * - else `RenewLease`: `renewed:false` is loss, as before. A lost tuple never comes back (the
   *   epoch bumps), so `renewed:true` proves the tuple held at the refusal. Then an idle marker
   *   latches and `finish()` releases; ANY active marker keeps the lease (fail closed). The renew
   *   has just extended the ttl, so the hold can outlast today's; `lease-kept-under-marker` says so.
   * - a probe that throws proves nothing: treated as loss, as before, so nothing is released.
   */
  private async onBeginPublishRefused(
    detail: string,
    alreadyCompleted: boolean,
  ): Promise<BeginPublishRefusal> {
    if (alreadyCompleted) {
      this.d.safety.latchUnsafe(
        `${detail}: our op seq is already completed; the lease is still ours`,
      );
      return "owned-released";
    }
    let renewed: Awaited<ReturnType<LeaseApi["renew"]>>;
    let status: Awaited<ReturnType<LeaseApi["getOperationStatus"]>>;
    try {
      renewed = await this.d.client.renew(this.d.lease, this.d.ttlSeconds);
      if (!renewed.renewed) {
        this.noteLeaseLost(`${detail}; RenewLease answered renewed:false`);
        return "lost";
      }
      status = await this.d.client.getOperationStatus(this.d.lease, "", 0);
    } catch (err) {
      this.noteLeaseLost(`${detail}; the ownership probe failed (${messageOf(err)})`);
      return "lost";
    }
    if (status.opKind === OP_KIND_IDLE) {
      this.d.safety.latchUnsafe(
        `${detail}: the lease is still ours and no operation is in progress`,
      );
      return "owned-released";
    }
    this.#keepLease = true;
    this.stop();
    this.d.safety.latchUnsafe(`${detail}: the lease is still ours but an operation marker is set`);
    this.d.emit({
      type: "warning",
      code: "lease-kept-under-marker",
      message: `[lethal] ${detail}. The lease is still ours (RenewLease renewed it, new expiry ${renewed.expiresAt}) but an operation marker is set (opKind ${status.opKind}, opAttemptId ${status.opAttemptId}, opSeq ${status.opSeq}), so the session stopped and did NOT release the lease: releasing under a marker could let another session in on top of a live operation. The container stays locked until ${renewed.expiresAt}. To free it sooner: inspect the marker with \`lethal doctor --config <path>\`, reconcile what that operation left behind (restart the container if it may still be applying, design §8), then run \`lethal force-reset-lease --server <url> --instance <name> --config <path>\`.`,
    });
    return "owned-kept-under-marker";
  }

  /**
   * `EndPublish` on a confirmed-terminal publish. A refusal means our tuple no longer matches —
   * lease loss. A THROWN call is a lost ack over an op we already know terminated, which is the
   * one situation design §5 permits `RecoverOp` in: see `reconcileStrandedPublish`.
   */
  private async endPublish(attemptId: string, opSeq: number, outcome: string): Promise<void> {
    let ended: Awaited<ReturnType<LeaseApi["endPublish"]>>;
    try {
      ended = await this.d.client.endPublish(this.d.lease, attemptId, opSeq, outcome);
    } catch (err) {
      await this.reconcileStrandedPublish(attemptId, opSeq, err);
      return;
    }
    if (ended.ended || ended.alreadyCompleted === true) return;
    this.noteLeaseLost(`EndPublish refused for publish op ${opSeq} (attemptId ${attemptId})`);
  }

  /**
   * Reconciles a publish op whose `EndPublish` ack was lost — design §5's marker-recovery rules,
   * applied at the ONLY call site in this session that can satisfy them.
   *
   * The precondition `RecoverOp` demands is a PARSED application-level terminal response proving
   * the invocation unwound — never a bare HTTP status, connection error, or client timeout. Two
   * facts are required here and both are checked before the flag `true` is even constructible:
   *   1. the publish itself already returned a terminal result (this method is only reached from
   *      `endPublish`, which is only called on a confirmed-terminal publish), and the AL side of a
   *      publish op runs nothing — `BeginPublish` returned and set a marker, that is all; and
   *   2. a parsed `GetOperationStatus` body says the CURRENT marker is exactly our own publish op.
   * If the status read itself fails, or the marker belongs to some other op (or to a `run`, which
   * genuinely could still be executing AL), nothing is recovered: the marker stays and the tier is
   * durably quarantined instead.
   */
  private async reconcileStrandedPublish(
    attemptId: string,
    opSeq: number,
    cause: unknown,
  ): Promise<void> {
    let status: Awaited<ReturnType<LeaseApi["getOperationStatus"]>>;
    try {
      status = await this.d.client.getOperationStatus(this.d.lease, attemptId, opSeq);
    } catch (err) {
      await this.leaveStrandedPublish(
        `EndPublish for op ${opSeq} (attemptId ${attemptId}) was not acknowledged (${messageOf(cause)}) and the reconciling GetOperationStatus also failed (${messageOf(err)}) — marker left set`,
      );
      return;
    }
    if (status.completed) return; // the lost ack had landed after all — already tombstoned
    if (
      status.opKind === "publish" &&
      status.opAttemptId === attemptId &&
      status.opSeq === opSeq &&
      attemptId !== ""
    ) {
      let recovered: Awaited<ReturnType<LeaseApi["recoverOp"]>>;
      try {
        recovered = await this.d.client.recoverOp(this.d.lease, attemptId, opSeq, true);
      } catch (err) {
        // R361: a throwing RecoverOp is as unreconciled as a throwing status read: latch and record
        // the recycle, then let the ORIGINAL error reach the caller. `leaveStrandedPublish` latches
        // before it writes, so a failed recycle write still leaves the session latched; that
        // failure rides along in an AggregateError so neither error is lost.
        try {
          await this.leaveStrandedPublish(
            `EndPublish for op ${opSeq} (attemptId ${attemptId}) was not acknowledged (${messageOf(cause)}) and the reconciling RecoverOp also failed (${messageOf(err)}) — marker left set`,
          );
        } catch (recycleErr) {
          throw new AggregateError(
            [err, recycleErr],
            `${messageOf(err)} (and recording the container recycle failed: ${messageOf(recycleErr)})`,
          );
        }
        throw err;
      }
      if (recovered.recovered || recovered.alreadyCompleted === true) return;
    }
    await this.leaveStrandedPublish(
      `publish op ${opSeq} (attemptId ${attemptId}) could not be reconciled after a lost EndPublish ack (${messageOf(cause)}); server marker: opKind ${status.opKind}, opAttemptId ${status.opAttemptId}, opSeq ${status.opSeq}`,
    );
  }

  /**
   * R232: an unreconciled publish leaves the marker set, so the session must stop as well as
   * record the recycle. `publish()` returns normally on this path, and without the latch the
   * session would go on to run work on a tier whose publish op is still open.
   */
  private async leaveStrandedPublish(detail: string): Promise<void> {
    this.d.safety.latchUnsafe(detail);
    await this.recordRecycle(detail);
  }

  /**
   * Layer 5C-B2 (design §5): reconcile a FENCED `RunMutant` whose answer we could not read.
   *
   * The live defect this closes: BC answered `RunMutant` with HTTP 200 and a zero-byte body on 3
   * of 8 bcdev gate runs. The transport can only call that `in-flight-unknown`, and the
   * orchestrator went straight to a durable `container-needs-recycle` that blocks every later
   * session on the tier until an operator deletes it by hand. The lease row read moments after one
   * such failure said `{"opKind":"none","opAttemptId":"a10","opSeq":304,
   * "lastCompletedOpSeq":304,"completed":true}` — phase 3 HAD run and tombstoned the op. Nothing
   * was ever stranded; only the HTTP response body was lost.
   *
   * design §5's three rules, in order:
   *   - the attempt is **completed/tombstoned** → the whole fence ran; discard the lost result
   *     client-side, no recycle;
   *   - the attempt is **still active AND ours** → it may still be executing AL → poll (via the one
   *     `pollUntilOpClears` helper); only if it never clears is the tier condemned;
   *   - anything else — the status read failed, or the marker names an op that is not ours — is
   *     unresolved, and the conservative quarantine stands. Establishing nothing is NOT evidence of
   *     health (the empty-vs-empty match this codebase keeps getting bitten by, here guarding the
   *     verdict that a container is safe to keep using).
   *
   * `RecoverOp` is NEVER called from here, at any branch: an unreadable body is not a parsed
   * application-level terminal response, and clearing a marker over a still-running AL op is the
   * exact overlap→false-verdict sequence design §5 exists to close.
   */
  async reconcileLostAck(
    op: {
      readonly attemptId: string;
      readonly opSeq: number;
    },
    pollBudgetMs?: number,
  ): Promise<LostAckOutcome> {
    // R198: a group op legitimately runs for minutes, so rule 2's poll is sized from the caller's
    // budget the way `classifyRetryRefusal` already sizes its own; the per-test path passes none
    // and keeps the 8 s it always had.
    const attempts =
      pollBudgetMs === undefined
        ? OP_POLL_ATTEMPTS
        : Math.max(OP_POLL_ATTEMPTS, Math.ceil(pollBudgetMs / OP_POLL_DELAY_MS));
    let status: Awaited<ReturnType<LeaseApi["getOperationStatus"]>>;
    try {
      status = await this.d.client.getOperationStatus(this.d.lease, op.attemptId, op.opSeq);
    } catch (err) {
      this.d.emit({
        type: "warning",
        code: "lease-reconcile-failed",
        message: `[lethal] could not reconcile the lost RunMutant ack for op ${op.opSeq} (attemptId ${op.attemptId}): ${messageOf(err)} — treating the operation as unresolved`,
      });
      return "unresolved";
    }
    // `completed` is the server's own `opSeq <= Last Completed Op Seq`; the second term repeats it
    // from the raw fields so a server that ever omitted/mis-set the boolean cannot silently turn a
    // tombstoned op into an unresolved one.
    if (status.completed || op.opSeq <= status.lastCompletedOpSeq) return "completed";
    // Ours means ALL THREE of kind/attempt/seq name this exact attempt. An empty `attemptId` is
    // refused outright rather than allowed to match an equally-empty marker.
    const ours =
      op.attemptId !== "" &&
      isRunOpKind(status.opKind) &&
      status.opAttemptId === op.attemptId &&
      status.opSeq === op.opSeq;
    if (ours)
      return (await this.pollUntilOpClears(op.opSeq, attempts)) ? "completed" : "unresolved";
    // R194 (second half), rule 2b. Phase 1 (`TryBeginRun`) is the only writer that claims a run,
    // and it writes before any AL executes; every writer that clears the marker also advances
    // `Last Completed Op Seq` to the op it cleared, except `force-reset-lease`, which mints a new
    // generation so any retry of ours is refused by the tuple check. So an IDLE marker whose last
    // completed op is the one before ours says: as of this read, our attempt has not been claimed.
    // Read twice, a settling delay apart, because "not yet" is what a request still in a gateway
    // queue looks like too; a claim that lands in between is caught as `ours` and polled.
    const neverClaimed = (s: typeof status) =>
      s.opKind === OP_KIND_IDLE && s.lastCompletedOpSeq === op.opSeq - 1;
    if (!neverClaimed(status)) return "unresolved";
    await this.d.sleep(OP_POLL_DELAY_MS);
    let again: typeof status;
    try {
      again = await this.d.client.getOperationStatus(this.d.lease, op.attemptId, op.opSeq);
    } catch (err) {
      this.d.emit({
        type: "warning",
        code: "lease-reconcile-failed",
        message: `[lethal] the settling re-read for op ${op.opSeq} (attemptId ${op.attemptId}) failed: ${messageOf(err)} — treating the operation as unresolved`,
      });
      return "unresolved";
    }
    if (again.completed || op.opSeq <= again.lastCompletedOpSeq) return "completed";
    if (
      isRunOpKind(again.opKind) &&
      again.opAttemptId === op.attemptId &&
      again.opSeq === op.opSeq
    ) {
      return (await this.pollUntilOpClears(op.opSeq, attempts)) ? "completed" : "unresolved";
    }
    return neverClaimed(again) ? "not-started" : "unresolved";
  }

  /**
   * R194 (second half), rule 2c. A retry issued after `not-started` answered `lease-invalid`. That
   * is the phase-1 refusal a LATE ORIGINAL produces in two of the three orderings (it arrived and
   * is executing, or it arrived, ran and tombstoned `opSeq` so the retry's seq is stale), and it is
   * also what a genuine lease loss produces. Only the marker tells them apart, so it is read ONCE
   * here, before anything is latched. Reads only; never `RecoverOp`, never a re-dispatch.
   *
   * `budgetMs` is the mutant's own budget: a late original is running a real test, and the 8 s
   * rule-2 poll would call almost every one of them stuck (review finding F7).
   */
  async classifyRetryRefusal(
    original: { readonly attemptId: string; readonly opSeq: number },
    budgetMs: number,
  ): Promise<RetryRefusal> {
    let status: Awaited<ReturnType<LeaseApi["getOperationStatus"]>>;
    try {
      status = await this.d.client.getOperationStatus(
        this.d.lease,
        original.attemptId,
        original.opSeq,
      );
    } catch (err) {
      this.d.emit({
        type: "warning",
        code: "lease-reconcile-failed",
        message: `[lethal] could not read the marker after a refused retry of op ${original.opSeq} (attemptId ${original.attemptId}): ${messageOf(err)} — classifying the refusal as a genuine lease loss`,
      });
      return "genuine";
    }
    if (status.completed || original.opSeq <= status.lastCompletedOpSeq) {
      return "original-completed";
    }
    const originalRunning =
      original.attemptId !== "" &&
      isRunOpKind(status.opKind) &&
      status.opAttemptId === original.attemptId &&
      status.opSeq === original.opSeq;
    if (!originalRunning) return "genuine";
    const attempts = Math.max(OP_POLL_ATTEMPTS, Math.ceil(budgetMs / OP_POLL_DELAY_MS));
    return (await this.pollUntilOpClears(original.opSeq, attempts))
      ? "original-cleared"
      : "original-stuck";
  }

  /**
   * design §5: an `op-in-flight` refusal means our OWN attempt is still executing server-side.
   * Poll the marker — never re-dispatch, never `RecoverOp` (the op may still be running AL, which
   * is precisely what that rule forbids clearing). Returns whether it cleared within the budget.
   */
  async pollUntilOpClears(opSeq?: number, attempts = OP_POLL_ATTEMPTS): Promise<boolean> {
    for (let attempt = 0; attempt < attempts; attempt++) {
      let status: Awaited<ReturnType<LeaseApi["getOperationStatus"]>>;
      try {
        status = await this.d.client.getOperationStatus(this.d.lease, "", 0);
      } catch (err) {
        this.d.emit({
          type: "warning",
          code: "lease-poll-failed",
          message: `[lethal] polling the in-flight operation failed: ${messageOf(err)}`,
        });
        return false;
      }
      // R194 (second half): "cleared" means TOMBSTONED when the caller names the op, not merely
      // idle. `force-reset-lease` leaves the marker idle without advancing the tombstone, and an
      // idle read on its own would call a reset-out-from-under-us op "completed".
      if (status.opKind === OP_KIND_IDLE) {
        if (opSeq === undefined || status.lastCompletedOpSeq >= opSeq) return true;
        return false;
      }
      if (attempt < attempts - 1) await this.d.sleep(OP_POLL_DELAY_MS);
    }
    return false;
  }

  /**
   * Can we PROVE the lease row has moved on without us? Only one answer proves it: a `RenewLease`
   * that came back `renewed:false`, which means the server compared our `(epoch, token,
   * generation)` against the live row and they no longer match.
   *
   * Everything else returns `false` — deliberately. A renew that could not be answered at all
   * (unreachable, non-2xx, malformed) proves nothing, and design §6 already says only
   * `renewed:false` is loss; treating "I could not ask" as "not ours" would be exactly the
   * empty-vs-empty match this codebase keeps getting bitten by, in the direction that SUPPRESSES a
   * quarantine the tier may genuinely need. Unknown therefore keeps the conservative behaviour.
   */
  private async leaseProvablyNotOurs(): Promise<boolean> {
    try {
      const outcome = await this.d.client.renew(this.d.lease, this.d.ttlSeconds);
      return !outcome.renewed;
    } catch (err) {
      this.d.emit({
        type: "warning",
        code: "lease-ownership-unconfirmed",
        message: `[lethal] could not confirm lease ownership at session end (${messageOf(err)}) — treating the marker as possibly ours`,
      });
      return false;
    }
  }

  async recordRecycle(detail: string): Promise<void> {
    await recordContainerRecycle({
      quarantineStore: this.d.quarantineStore,
      resourceKey: this.d.resourceKey,
      nowIso: this.d.nowIso,
      detail,
    });
  }

  /**
   * design §6 step 5 — stop the heartbeat and release, but ONLY when no operation is in flight.
   * A normal session's last `RunMutant` cleared its own marker in phase 3, so the gate passes and
   * the lease is freed immediately for the next session. A marker that is still set means
   * something may still be executing on the tier: releasing there would let another session in on
   * top of it, so the lease is left to expire and the tier is durably quarantined instead — but
   * ONLY once the marker is shown to be ours (`leaseProvablyNotOurs`), because a marker belonging
   * to the session that took the lease over is a healthy container, not a stranded one.
   *
   * After a lease LOSS there is nothing to release — our credentials are already invalid, and the
   * lease now belongs to whoever holds it.
   */
  async finish(): Promise<void> {
    this.stop();
    try {
      await this.#finishBody();
    } finally {
      // R1227 (S5, N6): in a `finally`, so it covers every early return and a throw. The first record on
      // a tier stands, so a stranded-marker recycle the body wrote (which names ForceResetLease) wins.
      // A restart is what clears a tier whose renews stopped being answered, so it is unconditional.
      if (this.#renewStop !== undefined) {
        try {
          await this.recordRecycle(
            `the control app stopped answering lease renews (${this.#renewStop.streak} in a row, ${this.#renewStop.seconds} s); restart the service tier`,
          );
        } catch (err) {
          this.d.emit({
            type: "warning",
            code: "lease-renew-recycle-not-recorded",
            message: `[lethal] could not record the container recycle after the renew stop (${messageOf(err)}); restart the service tier anyway`,
          });
        }
      }
    }
  }

  async #finishBody(): Promise<void> {
    if (this.#lostBatchIndex !== undefined) return;
    let status: Awaited<ReturnType<LeaseApi["getOperationStatus"]>>;
    try {
      status = await this.d.client.getOperationStatus(this.d.lease, "", 0);
    } catch (err) {
      this.d.emit({
        type: "warning",
        code: "lease-marker-read-failed",
        message: `[lethal] could not read the operation marker at session end (${messageOf(err)}) — leaving the lease to expire rather than releasing over a possibly-live operation`,
      });
      return;
    }
    if (status.opKind !== OP_KIND_IDLE) {
      // The marker is non-idle — but is it OURS? If our lease lapsed (a renew that could not be
      // answered is deliberately NOT loss, so the heartbeat may not have noticed yet) another
      // session can have acquired and begun its own op inside that window. Quarantining THEIR
      // marker would durably block a perfectly healthy container, and design §6 is explicit that
      // a clean lease loss must NOT write a durable tier quarantine. `RenewLease` is the cheapest
      // proof of ownership there is: it re-validates the same (epoch, token, generation) tuple the
      // op marker was claimed under. `renewed:false` proves the row moved on without us.
      if (await this.leaseProvablyNotOurs()) {
        this.d.emit({
          type: "warning",
          code: "lease-marker-foreign",
          message: `[lethal] session ended with a non-idle operation marker (opKind ${status.opKind}, opAttemptId ${status.opAttemptId}, opSeq ${status.opSeq}) that belongs to ANOTHER session — RenewLease answered renewed:false, so our lease had already been taken over and this marker is not ours to quarantine. No durable container-needs-recycle recorded; the container is healthy and the other session owns it.`,
        });
        return;
      }
      await this.recordRecycle(
        `session ended with an unresolved operation marker (opKind ${status.opKind}, opAttemptId ${status.opAttemptId}, opSeq ${status.opSeq}) — the lease was NOT released; recover per design §8 (restart, ForceResetLease, probe, clear-quarantine)`,
      );
      return;
    }
    // R249: the marker was set when BeginPublish was refused. It may have cleared since, but the
    // session already warned that it keeps the lease, and keeping it is the fail-closed side.
    if (this.#keepLease) return;
    try {
      const released = await this.d.client.release(this.d.lease);
      if (!released.released) {
        this.d.emit({
          type: "warning",
          code: "lease-release-refused",
          message: `[lethal] ReleaseLease refused (${released.reason}) — the lease will expire on its own`,
        });
      }
    } catch (err) {
      this.d.emit({
        type: "warning",
        code: "lease-release-failed",
        message: `[lethal] ReleaseLease failed: ${messageOf(err)} — the lease will expire`,
      });
    }
  }
}

/**
 * Is this deploy failure a CONFIRMED terminal publish outcome (design §6 step 2)?
 *
 * Only these are: `AlcCompileError` (alc rejected the source — nothing was ever published),
 * `ArtifactPrepareError` (an fs/spawn/manifest problem on our side, likewise pre-publish), a
 * `DeploymentError` whose own `outcome` field is `"failed"` (BC rejected the publish AND identity
 * verification agrees the server does not run our artifact), `PublishFailedError` (R65/R90 —
 * `BcDevMcpBackend.deploy()`'s OWN typed error for that exact same `"failed"` outcome; see its doc
 * comment in bcdev-backend.ts. It is unconditionally confirmed-terminal here — the backend only
 * ever constructs one when `decidePublishOutcome` already returned `"failed"`, so there is no
 * separate outcome field to re-check, unlike `DeploymentError` which also carries `indeterminate`/
 * `anomalous`), and a version conflict (BC named the installed version verbatim — a deterministic
 * rejection), `EnvToolNotStartedError` (R237: the env tool's process was never created), and
 * `ManifestDeclarationError` (R-307: the manifest refused against the declarations, pre-publish).
 * R250: the conflict counts only as BC's whole sentence naming THIS publish's app, publisher and
 * attempted version (`confirmedDowngradeRefusal`): `attempted` when the caller knows
 * it, else the identity an `EnvToolError` carries. With neither, a quoted phrase proves nothing.
 *
 * Everything else — notably `DeploymentError` with `indeterminate`/`anomalous` — is a publish
 * whose result we cannot state, and must NOT be tombstoned with `EndPublish`.
 */
function isConfirmedTerminalPublishFailure(err: unknown, attempted?: PublishIdentity): boolean {
  // C02-05, FIRST: an anomalous test-app publish carries altool's text, which may hold BC's
  // "newer version ... was already installed", and must not reach the version-conflict fallback.
  if (err instanceof TestAppError) return err.confirmedTerminal;
  if (err instanceof AlcCompileError || err instanceof ArtifactPrepareError) return true;
  if (err instanceof DeploymentError) return err.outcome === "failed";
  if (err instanceof PublishFailedError) return true;
  // R-307 section 4: the manifest-vs-declarations refusal fires before any publish.
  if (err instanceof ManifestDeclarationError) return true;
  // R237: the env tool never started, so nothing reached the server. A started tool that timed
  // out, was killed or exited non-zero is a plain EnvToolError and stays uncertain below.
  if (err instanceof EnvToolNotStartedError) return true;
  const who = attempted ?? (err instanceof EnvToolError ? err.publishing : undefined);
  return who !== undefined && confirmedDowngradeRefusal(messageOf(err), who) !== null;
}

/** R250: what a target deploy tries to install, or `undefined` when app.json does not say. */
function targetIdentity(
  projectManifest: Readonly<Record<string, unknown>>,
  version: string,
): PublishIdentity | undefined {
  const { name, publisher } = projectManifest;
  return typeof name === "string" && typeof publisher === "string"
    ? { name, publisher, version }
    : undefined;
}

/**
 * R90: which `PublishOutcome` a failed deploy demonstrated, or `undefined` when it demonstrated
 * nothing about publishing at all.
 *
 * Only errors that CARRY a decided outcome are classified — `PublishFailedError` (always
 * `decidePublishOutcome`'s `"failed"`, see `isConfirmedTerminalPublishFailure` above) and
 * `DeploymentError` (whose `outcome` field is that decision verbatim). Everything else records
 * NOTHING, which is the safe direction in both of the ways that matter:
 *
 * - `AlcCompileError` / `ArtifactPrepareError` happen BEFORE any publish. Recording them would
 *   invent a publish failure at that guard count and refuse every later file that size — a
 *   permanent false refusal caused by a syntax error.
 * - A VERSION CONFLICT is BC naming the installed version verbatim; the caller retries it once,
 *   above that version, and usually succeeds. It is a deterministic rejection of this artifact's
 *   VERSION, not evidence about its SIZE.
 *
 * Final review: the `parseVersionConflict` guard below is UNREACHABLE from its only caller today
 * (`runSession`'s deploy step, at `const failureOutcome`) — a prior comment here claimed it protected
 * "the path where the retry then fails for some other reason", which asserts a mechanism the code
 * does not implement (the class of defect Task 2 already took two Importants for; do not repeat
 * it a third time). The caller pre-filters: it calls `parseVersionConflict` on `deployErr` BEFORE
 * ever reaching this function, and only ever hands this function an error already PROVEN not to
 * be one — either the first attempt's error, once confirmed non-conflict (the retry block is
 * skipped entirely), or the retry's error, once confirmed non-conflict (a second conflict throws
 * immediately instead of falling through). Verified: deleting the line below leaves the full
 * suite green (212 tests at time of writing). Kept anyway, as defence-in-depth against a FUTURE
 * caller that does not pre-filter the way this one does — a version conflict reaching this
 * function through some other path must still not be misrecorded as a SIZE failure.
 */
function classifyDeployFailure(err: unknown): PublishOutcome | undefined {
  if (parseVersionConflict(messageOf(err)) !== null) return undefined;
  // R843, R845: BC refusing a publish because the target and an installed app declare one object,
  // one field or one enum value is a fact about two apps, not about the artifact's size. Recorded
  // as `failed` it would become a publish ceiling at this guard count and refuse later runs of
  // that size. (`bcClashText` reads BC's three clash texts.)
  if (bcClashText(messageOf(err)) !== undefined) return undefined;
  if (err instanceof PublishFailedError) return "failed";
  if (err instanceof DeploymentError) return err.outcome;
  return undefined;
}

/**
 * One deploy dispatch: latch-guarded (design §6: `deploy`, `activate` AND `run` are all guarded)
 * and, when a lease is held, wrapped in the BeginPublish/EndPublish fence.
 *
 * R240: the fence can return normally with the session LATCHED (a refused EndPublish, an
 * unreconciled lost EndPublish ack, or the heartbeat learning of lease loss mid-publish), so the
 * latch is checked again once it returns, as `runLeaseHook` does for a hook publish. The caller
 * then sees `SessionUnsafeError` as the deploy error, which `classifyDeployFailure` does not
 * record: R90's history gets no row, never an `accepted` one, and nothing runs after it.
 */
async function deployOnce(
  backend: ExecutionBackend,
  safety: SessionSafety,
  leaseSession: LeaseSession | undefined,
  dir: string,
  attempted: PublishIdentity | undefined,
): Promise<CompiledArtifact | null> {
  safety.assertSafe(`deploy(${dir})`);
  if (leaseSession === undefined) return backend.deploy(dir);
  const compiled = await leaseSession.publish(() => backend.deploy(dir), attempted);
  safety.assertSafe(`deploy(${dir}) returned`);
  return compiled;
}

/**
 * R48: refuses an unscoped run whose size makes it impractical, before anything is published.
 *
 * The message is the whole point — a bare "too many mutants" would send the reader to look for a
 * limit to raise, when what they need is the three narrowing levers and the measured reason each
 * exists. See `LARGE_RUN_MUTANT_THRESHOLD`.
 */
export function assertRunSizeAcceptable(input: {
  mutantCount: number;
  fileCount: number;
  narrowed: boolean;
  allowLargeRun: boolean;
}): void {
  if (input.allowLargeRun) return;
  if (input.mutantCount <= LARGE_RUN_MUTANT_THRESHOLD) return;
  const scoped = input.narrowed
    ? "Narrow --only or --operator further, or pass --allow-large-run to run it anyway. The limit counts mutation SITES, not files, so a single large file can exceed it even with --only, --lines or --changed-since; narrow inside the file with --lines, or --operator / --exclude-operator."
    : 'Scope it with --only <glob> (e.g. --only "Al/Codeunit/**") or --operator <name> (R127), or pass --allow-large-run to run it anyway.';
  throw new Error(
    `this run would schedule ${input.mutantCount} mutation site(s) across ${input.fileCount} file(s), above the ${LARGE_RUN_MUTANT_THRESHOLD} pre-flight limit. ${scoped}\nWhy this refuses instead of warning: measured against a hosted BC environment, a real project costs ~19.5 s per mutant (p95 43 s), so this run is measured in hours to days — and the artifact carrying every guard is itself often unpublishable (a 11,777-guard publish was severed by the hosting proxy at 362 s). The failure would land long after the warning scrolled past.\nLevers: --only <glob> narrows which files contribute mutants (cannot change a verdict); --operator <name> narrows which operators contribute mutants (cannot change a verdict either — R127); --tests-only <glob> narrows the baseline, which dominates a first run (CAN change a verdict — an excluded killing test manufactures a survivor); --max-guards-per-batch <n> bounds each published artifact.`,
  );
}

/**
 * R47: resolves `SessionConfig.resume` into the prior verdicts this run may carry.
 *
 * Every refusal names what was searched for and what was found. A resume that silently found
 * nothing and ran everything would be indistinguishable from a resume that worked, which is the
 * worst outcome available here: the user believes twelve hours of prior work was reused.
 */
/** R354: a run's recorded coverage mode in a refusal or warning. NULL is a run from before R354. */
function describeCoverageMode(mode: CoverageMode | null): string {
  return mode === null
    ? "an unrecorded coverage mode (the run predates R354)"
    : `coverage mode ${mode}`;
}

/** R354: why no verdict crosses a coverage-mode change, said the same way on every path. */
const COVERAGE_MODE_WHY =
  "An unreached mutant scores survived with coverage off and no-coverage with it on, and each mode attributes covering tests by its own rule, so none of its verdicts is carried";

/** R247: a run's recorded test app in a refusal or warning. NULL is unknown. */
function describeTestApp(hash: string | null | undefined): string {
  return hash === null || hash === undefined ? "unknown" : hash;
}

/** R442: a run's hidden-file list in a refusal or warning. */
function describeHiddenFiles(files: readonly string[]): string {
  return files.length === 0 ? "no file" : files.join(", ");
}

/** R442: why a run without `carry_hidden` carries nothing, said the same way on every path. */
const CARRY_UNTRUSTED_WHY =
  "recorded no list of the sites it numbered no identity ordinal for (it ran before R442, or stopped before generation), so any of its keys may name another mutant in this run";

/** R247: why no verdict crosses a test-app change, said the same way on every path. */
const TEST_APP_WHY =
  "A verdict measured against one test app says nothing about another: a changed test is exactly what might kill a survivor or spare a kill. A different identity means different content (a changed source, entry, version or manifest field), or a prior recorded in the pre-R1234 form. A recompile that changes only the build timestamp no longer counts as a different test app (R1234)";

/**
 * R247: refuses to carry any verdict of `row` unless it measured against THIS session's test app.
 * Unknown on either side (a run from before R247, or a package this session could not read) never
 * matches, NULL against NULL included. It covers every carried verdict, whole batches (R192) and
 * single rows alike, because it refuses the run before any resume index is built from it.
 * R495: both sides must be PROVEN: `testAppHash` is this session's proven identity (`undefined`
 * when unproven), and the row must carry `testAppProven`.
 */
function assertSameTestApp(
  row: RunRow | null,
  flag: string,
  testAppHash: string | undefined,
  pending: PendingResumeCheck,
): void {
  if (row === null) throw new Error(`${flag}: the run it found is no longer in this database`);
  if (
    row.testAppProven &&
    resumableTestApp(row.testAppHash, testAppHash, row.resourceKey, pending.resourceKey)
  ) {
    return;
  }
  // R601 (review I3): only a proven pending prior against a proven session gets the R601 words.
  const note =
    testAppHash !== undefined && row.testAppProven && row.testAppHash?.endsWith(PENDING_SUFFIX)
      ? ` ${pendingRefusal(row, testAppHash, pending)}`
      : "";
  // R601 (delta review I-1): a revoked identity is a changed closed-world answer, not a republish.
  const revoked = row.testAppHash?.endsWith(REVOKED_SUFFIX)
    ? " Its identity was revoked: a closed-world check after execution, its own or a later run's on its server, answered differently (R389, R601)."
    : "";
  throw new Error(
    `${flag}: run ${row.id} was measured against test app ${describeTestApp(row.testAppHash)}${recordedTestAppNote(
      row.testAppHash,
      row.testAppProven,
    )}, and this session's test app is ${describeTestApp(testAppHash)}${
      testAppHash === undefined ? ` (${TEST_APP_UNPROVEN})` : ""
    }.${revoked}${note} ${TEST_APP_WHY}, so none of its verdicts is carried (R247, R495${note === "" ? "" : ", R601"}).${oldFormSentence(row.testAppHash, testAppHash)} Drop the resume flag to run from scratch.`,
  );
}

/** R601: what the pending-prior rule compares besides the identity strings. */
interface PendingResumeCheck {
  /** This session's server tier (`quarantineResourceKey`), `undefined` when it has none. */
  readonly resourceKey: string | undefined;
  /** Why this session is open-world, when it is (`testAppIdentity`). */
  readonly openWorldWhy: string | undefined;
  /** R680: this session's `serverGeneration`, `undefined` when it has no lease (no server). */
  readonly serverGeneration?: string | undefined;
  /** R969: this session's `databaseId`, `undefined` when it has no lease or none was read. */
  readonly databaseId?: string | undefined;
  /** PR-559 (R1280): this BC session's build and control version (`readSessionBuild`); absent when the session has no
   *  lease or is not a BC session, and then nothing is compared (as R680). */
  readonly build?: SessionBuild;
}

/** PR-559 (R1280): the BC build (installed Base Application version) and the LethAL Control version; a field the
 *  server did not answer is absent ("unknown"). */
export interface SessionBuild {
  readonly bcBuild?: string;
  readonly controlVersion?: string;
  /** Review S3: why a field is unknown (the read's own cause), for the warning and a resume's refusal. */
  readonly why?: string;
}

/**
 * PR-559 (R1280): read the session's BC build (`installedVersions(BASE_APPLICATION_ID)`, by app id only, R433; exactly
 * one version, else unknown) and the LethAL Control version (`backend.controlVersion()`, HarnessInfo's semver). A failed read is
 * "unknown", never a guess; the run records NULL and a resume refuses it.
 */
export async function readSessionBuild(backend: ExecutionBackend): Promise<SessionBuild> {
  const why: string[] = [];
  let builds: readonly string[] | undefined;
  if (backend.installedVersions === undefined)
    why.push("the backend cannot read installed versions");
  else
    builds = await backend.installedVersions(BASE_APPLICATION_ID).catch((e: unknown) => {
      why.push(`the Base Application read failed: ${messageOf(e)}`);
      return undefined;
    });
  const [first] = builds ?? [];
  const bcBuild = builds?.length === 1 && first !== undefined && first !== "" ? first : undefined;
  if (builds !== undefined && bcBuild === undefined) {
    why.push(
      `the server lists ${builds.length} installed Base Application version(s), not exactly one`,
    );
  }
  let read: string | undefined;
  if (backend.controlVersion === undefined)
    why.push("the backend cannot read the LethAL Control version");
  else
    read = await backend.controlVersion().catch((e: unknown) => {
      why.push(`the LethAL Control version read failed: ${messageOf(e)}`);
      return undefined;
    });
  const controlVersion = read !== undefined && read !== "" ? read : undefined;
  return {
    ...(bcBuild !== undefined ? { bcBuild } : {}),
    ...(controlVersion !== undefined ? { controlVersion } : {}),
    ...(why.length > 0 ? { why: why.join("; ") } : {}),
  };
}

/** PR-559 (R1280): a resume across another BC build or LethAL Control version, or with either unknown, is refused. */
export class ResumeBcBuildChangedError extends Error {
  constructor(
    flag: string,
    runId: number,
    readonly prior: { readonly bcBuild: string | null; readonly controlVersion: string | null },
    readonly now: SessionBuild,
  ) {
    super(
      `resume-bc-build-changed: ${flag}: run ${runId} was measured on BC build ${prior.bcBuild ?? "unknown (not recorded: a run before PR-559)"} with LethAL Control ${prior.controlVersion ?? "unknown"}, and this session runs on BC build ${now.bcBuild ?? "unknown (not readable now)"} with LethAL Control ${now.controlVersion ?? "unknown"}${now.why !== undefined ? ` (${now.why})` : ""}. A verdict measured on one build says nothing about another, and an unknown build is never the same one, so none is carried (R1280). Drop the resume flag to run fresh (a run started before PR-559 is finished on the LethAL build that started it).`,
    );
    this.name = "ResumeBcBuildChangedError";
  }
}

/** PR-559 (R1280): refuses unless the prior run and this session name the same BC build and control version. */
export function assertSameBcBuild(
  row: {
    readonly id: number;
    readonly bcBuild: string | null;
    readonly controlVersion: string | null;
  },
  flag: string,
  now: SessionBuild | undefined,
): void {
  if (now === undefined) return; // no lease, or not a BC session: nothing to compare (as R680)
  const same =
    row.bcBuild !== null &&
    row.controlVersion !== null &&
    now.bcBuild !== undefined &&
    now.controlVersion !== undefined &&
    row.bcBuild === now.bcBuild &&
    row.controlVersion === now.controlVersion;
  if (!same) {
    throw new ResumeBcBuildChangedError(
      flag,
      row.id,
      { bcBuild: row.bcBuild, controlVersion: row.controlVersion },
      now,
    );
  }
}

/**
 * R680: a session with a server generation resumes only a run that recorded the same one. A run that
 * recorded none (before R680) refuses too: no back-compat before the release. A session with no
 * generation has no lease and no server; its prior has none either (the backend is in the key).
 *
 * R969: a generation change with the SAME database id (both recorded, both non-empty) is a lease
 * reset by hand (`force-reset-lease`) on a database that survived, so the resume goes on, with a
 * warning, and every other resume check still applies. A missing id on either side refuses as before
 * (runs recorded before 1.0.0.26 included). The lease is still asked at the live generation.
 * Returns the warning's text; the session emits it only once every resume check has passed (review:
 * a later check can still refuse, and the warning must not claim a carry that did not happen).
 *
 * PR-456: a generation change with a DIFFERENT database id, both recorded and non-empty, on the SAME
 * server tier (`resourceKey`, never null), is a restart that lost the database. The resume then goes on
 * in restart mode (returned as `restart`): survivors only, each batch against its own baseline compare;
 * the app checks that follow are unchanged. A missing id on either side, or another tier, refuses as before.
 */
function assertSameServerGeneration(
  row: RunRow,
  flag: string,
  current: PendingResumeCheck,
): { readonly warning?: string; readonly restart?: RestartResume } | undefined {
  const generation = current.serverGeneration;
  if (generation === undefined || row.serverGeneration === generation) return undefined;
  const id = current.databaseId;
  if (id !== undefined && id !== "" && row.databaseId === id) {
    return {
      warning: `${flag}: carrying run ${row.id}'s verdicts across a lease reset: database id ${id} unchanged, server generation ${row.serverGeneration ?? "(none)"} -> ${generation} (R969). The database survived, so its apps and data are the ones those verdicts were measured against.`,
    };
  }
  const restart = restartResumeOf(row, {
    serverGeneration: generation,
    databaseId: current.databaseId,
    resourceKey: current.resourceKey,
  });
  if (restart !== undefined) return { restart };
  throw new ServerGenerationChangedError(flag, row.id, row.serverGeneration, generation);
}

/** R601: why a pending prior is not resumed by this session, in one or two sentences. */
function pendingRefusal(row: RunRow, session: string, p: PendingResumeCheck): string {
  const head = `Run ${row.id} ended before its post-execution closed-world check, so its closed-world answer was never confirmed`;
  if (!isClosedIdentity(session)) {
    return `${head}, and this session's closed-world guard does not answer closed now, because: ${p.openWorldWhy ?? "unknown"}. So that answer cannot be confirmed.`;
  }
  const sameApp = row.testAppHash === `${session}${PENDING_SUFFIX}`;
  const server = sameApp
    ? ` It ran on server ${row.resourceKey ?? "unknown"}, and this session runs on server ${p.resourceKey ?? "unknown"}.`
    : "";
  // R601 M-C: with an unknown server nothing visibly differs; say why it still does not match.
  const why =
    sameApp && (row.resourceKey === null || p.resourceKey === undefined)
      ? "and an unknown server never matches."
      : "and this session's differ.";
  return `${head}.${server} Such a run is resumed only by a session on the same server whose test app and closed-world answer, asked now, are the same, ${why}`;
}

/** R495: why an identity lends nothing, said the same way on every path. */
const TEST_APP_UNPROVEN =
  "not proven installed: the identity was read from a package or source not proven to be the test app that ran, or recorded before R495";

/**
 * PR-476 (R1234): a prior run's `package:<64 hex>` identity (any suffix) is either the form runs made
 * before R1234 recorded, or a package LethAL does not content-hash (signed or of unknown shape: it
 * falls back to that form). It never equals a `package:c2:...` value, so a refusal says so, naming
 * both causes. `undefined` for any other prior.
 */
function oldFormClause(prior: string | null | undefined): string | undefined {
  return prior !== null && prior !== undefined && /^package:[0-9a-f]{64}(\||$)/.test(prior)
    ? "the prior run's test-app identity is the pre-R1234 form (package:<hex>), or a package LethAL does not content-hash (signed or of unknown shape). A run made after R1234 of a package it can hash records package:c2:...; re-run fresh"
    : undefined;
}

/** A refusal `reason` (a clause inside `TestAppRepublishedError`'s sentence) with the old-form clause. */
function withOldFormClause(
  reason: string,
  prior: string | null | undefined,
  /** This session's identity: when it equals the prior's, the identity is not why this refuses. */
  current: string | undefined,
): string {
  // An unproven session (`current` undefined) refuses for lack of proof, not for its identity.
  const clause = current === undefined || prior === current ? undefined : oldFormClause(prior);
  return clause === undefined ? reason : `${reason}; ${clause}`;
}

/** `oldFormClause` as a leading-space sentence for a refusal message, or "". */
function oldFormSentence(prior: string | null | undefined, current: string | undefined): string {
  const clause = prior === current ? undefined : oldFormClause(prior);
  return clause === undefined ? "" : ` Note: ${clause}.`;
}

/** R495: what a recorded run's test-app identity is worth, for a refusal or warning. */
function recordedTestAppNote(hash: string | null, proven: boolean): string {
  if (hash === null) {
    return " (it recorded none: its test app was not proven installed, or it ran before R247)";
  }
  return proven ? "" : ` (${TEST_APP_UNPROVEN})`;
}

/** R214: a symbol list for a message. `null` is a row recorded before the column existed. */
const symbolList = (s: readonly string[] | null): string =>
  s === null ? "(not recorded)" : s.length === 0 ? "(none)" : s.join(", ");

const SYMBOLS_WHY =
  "An identity key names a site within one build, so a key can name a different site in another";

/** R214: refuses a resume from a run built under other preprocessor symbols, or unrecorded ones. */
function assertSameBuildSymbols(
  row: { readonly buildSymbols: readonly string[] | null } | null,
  flag: string,
  buildSymbols: readonly string[],
): void {
  if (row === null) throw new Error(`${flag}: no such run in this database`);
  if (row.buildSymbols !== null && sameBuildSymbols(row.buildSymbols, buildSymbols)) return;
  throw new Error(
    `${flag} was built with preprocessor symbols ${symbolList(row.buildSymbols)}, but this build uses ${symbolList(buildSymbols)}. ${SYMBOLS_WHY} (R214). Drop the resume flag to run from scratch.`,
  );
}

/** PR-209 (M6): why a default run will not resume a store an older default run wrote, and the way to. */
function olderDefaultResumeMessage(subject: string): string {
  return `${subject} was recorded by a default run made BEFORE PR-209, whose default set did not hold lethal.condition-true and lethal.blank-argument. This run's default set does, so it measures more mutants and cannot carry that run's verdicts. Resume it with --profile slim (the older default set), or drop the resume flag to run from scratch.`;
}

/**
 * PR-347: why a resume across a change of `alRunnerV3.refusedCutTail` is refused. Since PR-347 the flag is on unless
 * `false`; a run recorded with it the other way has another digest and lending build, so its rows are not carried.
 */
function refusedCutTailResumeMessage(subject: string, nowOn: boolean): string {
  return `refused-cut-tail-resume-refused: ${subject} was recorded with alRunnerV3.refusedCutTail ${nowOn ? "off" : "on"}, and this session has it ${nowOn ? "on" : "off"}. A test measured alone after a baseline-refusal cut (PR-250) must never be carried into a run without that route as an ordinary kill, nor the other way round. Resume it with "refusedCutTail": ${nowOn ? "false" : "true"} in the alRunnerV3 config section (as that run had it), or drop the resume flag to run from scratch.`;
}

function resolveResume(
  cfg: SessionConfig,
  backendName: string,
  configFingerprint: string,
  /** R354: the coverage mode this session measures under (`caps.coverage`). */
  coverageMode: CoverageMode,
  /** R247: the test app this session measures against; `undefined` is unknown. */
  testAppHash: string | undefined,
  emit: RunEmitter,
  /** R214: this build's effective symbols. A run built under another set is never resumed. */
  buildSymbols: readonly string[],
  /** R-236c: the tests this session refuses; a carried verdict any of them took part in is re-scored. */
  refusedTests: ReadonlyArray<{ readonly qualifiedName: string; readonly method: string }> = [],
  /** R492: an env-tool hook will publish the test app under the lease, so the pre-lease read can
   *  hold the OUTGOING one: the test app is compared after the hook (`runSession`), not here. */
  testAppAfterHook = false,
  /** R586: `runMayLend` step 1's session side; absent lends no v3 run (unit callers). */
  lendingSession?: LendingSession,
  /** R601: the pending-prior rule's server key and open-world reason. */
  pending: PendingResumeCheck = { resourceKey: undefined, openWorldWhy: undefined },
  /** R886: the v3 settings of this session; a resumed run must have recorded the same. */
  resumeInputs?: ResumeInputs,
  /** PR-209: the digest an OLDER default run recorded for this same configuration; set only on a run with no operator narrowing. */
  olderDefaultFingerprint?: string,
  /** PR-303: the digest with the prune flag the other way, and this session's flag state. */
  pruneFlag?: { readonly otherPruneFingerprint: string; readonly reachPrune: boolean },
  /** PR-340: the digest with the carry-walk knob the other way, and this session's state of it. */
  carryFlag?: { readonly otherCarryFingerprint: string; readonly carryWalk: boolean },
  /** R1179: this session's discovered tests, to count the carried kills that may seed R197's ledger. */
  sessionTests: readonly TestMethodRef[] = [],
  /** PR-347: the digest with `refusedCutTail` the other way, and this session's state of it; set only on al-runner-v3. */
  cutTailFlag?: {
    readonly otherFingerprint: string;
    readonly otherRunnerBuild: string;
    readonly on: boolean;
  },
  /** PR-472: the digest with `--no-kill-ledger` the other way, and this session's state of it; set only on bcdev. */
  ledgerFlag?: { readonly otherFingerprint: string; readonly killLedgerOff: boolean },
  /** PR-466: the digest with `--tier-slowdown-stop` the other way, and this session's state of it; set only on bcdev. */
  slowdownFlag?: { readonly otherFingerprint: string; readonly stopOn: boolean },
):
  | {
      runId: number;
      index: ResumeIndex;
      carryHidden: CarryHidden;
      recorded: RecordedCarrySide;
      /** PR-505: the prior run's `numbering_digest` (R443); null when not recorded. */
      priorNumberingDigest: string | null;
      /** R969: the `resume-across-lease-reset` text; the session emits it after its own checks. */
      leaseResetWarning?: string;
      /** PR-456: set when the prior run measured on another database (restart mode: survivors only). */
      restart?: RestartResume;
      /** PR-456: the prior run itself carried across a restart: its carried rows keep the caveat. */
      priorAcrossRestart: boolean;
    }
  | undefined {
  if (cfg.resume === undefined) return undefined;
  let leaseResetWarning: string | undefined;
  let restart: RestartResume | undefined;
  const sameTestApp = (row: RunRow, flag: string): void => {
    // R680: first, and for a hook session too: the server's generation is fixed before any hook.
    const generationCheck = assertSameServerGeneration(row, flag, pending);
    // PR-559 (R1280): then the BC build and the control version, in every mode (restart mode included).
    assertSameBcBuild(row, flag, pending.build);
    leaseResetWarning = generationCheck?.warning;
    restart = generationCheck?.restart;
    if (!testAppAfterHook) assertSameTestApp(row, flag, testAppHash, pending);
  };
  // R619: the one lend decision (`runMayLend`), called once in each branch below: step 1 (R586,
  // R654; a throw), then the branch's own checks (each throws).
  const lend = (
    row: RunRow,
    flag: string,
    site: "resume" | "resume-run",
    siteChecks: () => void,
  ): void => {
    const r = cfg.store.runMayLend(row, lendingSession, {
      site,
      siteChecks: () => {
        siteChecks();
        return false;
      },
    });
    if (r === undefined) return;
    switch (r.step) {
      case "backend-build":
        // PR-472: a run of the other kill-ledger mode keeps its own named refusal.
        if (
          ledgerFlag !== undefined &&
          (row.runnerBuild === NO_KILL_LEDGER_BUILD_TAG) !== ledgerFlag.killLedgerOff
        ) {
          throw new KillLedgerResumeError(killLedgerResumeMessage(flag, ledgerFlag.killLedgerOff));
        }
        throw new Error(
          `${flag}: ${r.why}; none of its verdicts is carried. Drop the resume flag to run from scratch.`,
        );
      case "site":
        throw new Error(
          `${flag}: a resume site check returned a refusal instead of throwing (R619)`,
        );
    }
  };

  let priorRunId: number;
  // R391: the resumed run's generation hash and `twin_tuples`, never its `source_sha256`.
  let recorded: RecordedCarrySide;
  let priorHidden: CarryHidden | null;
  // PR-505: the resumed run's numbering output digest (R443), for the unchanged-numbering carry rule.
  let priorNumberingDigest: string | null;
  // R601: the resumed run's recorded test-app identity, for the `resume-reusing-run` clause.
  let priorTestAppHash: string | null;
  let priorAcrossRestart = false;
  if (cfg.resume === "last") {
    const found = cfg.store.findResumableRun({
      projectPath: cfg.projectDir,
      backend: backendName,
      configFingerprint,
      // R52: one source of truth for what "resumable" means — a run holding only errors, or nothing
      // at all, has nothing to carry and must not shadow an older run that does.
      carryableVerdicts: [...CARRYABLE_VERDICTS],
      ...(lendingSession?.runnerBuild !== undefined
        ? { runnerBuild: lendingSession.runnerBuild }
        : {}),
    });
    if (found === null) {
      // PR-303: an unfinished run recorded with the prune flag the other way has another digest.
      if (pruneFlag !== undefined) {
        const other = cfg.store.findResumableRun({
          projectPath: cfg.projectDir,
          backend: backendName,
          configFingerprint: pruneFlag.otherPruneFingerprint,
          carryableVerdicts: [...CARRYABLE_VERDICTS],
          ...(lendingSession?.runnerBuild !== undefined
            ? { runnerBuild: lendingSession.runnerBuild }
            : {}),
        });
        if (other !== null)
          throw new ReachPruneError(
            reachPruneResumeMessage(`--resume found run ${other}`, pruneFlag.reachPrune),
          );
      }
      // PR-340: likewise for an unfinished run recorded with the carry-walk knob the other way.
      if (carryFlag !== undefined) {
        const other = cfg.store.findResumableRun({
          projectPath: cfg.projectDir,
          backend: backendName,
          configFingerprint: carryFlag.otherCarryFingerprint,
          carryableVerdicts: [...CARRYABLE_VERDICTS],
          ...(lendingSession?.runnerBuild !== undefined
            ? { runnerBuild: lendingSession.runnerBuild }
            : {}),
        });
        if (other !== null)
          throw new CarryWalkError(
            carryWalkResumeMessage(`--resume found run ${other}`, carryFlag.carryWalk),
          );
      }
      // PR-472: likewise for an unfinished run recorded with `--no-kill-ledger` the other way.
      if (ledgerFlag !== undefined) {
        const other = cfg.store.findResumableRun({
          projectPath: cfg.projectDir,
          backend: backendName,
          configFingerprint: ledgerFlag.otherFingerprint,
          carryableVerdicts: [...CARRYABLE_VERDICTS],
          ...(lendingSession?.runnerBuild !== undefined
            ? { runnerBuild: lendingSession.runnerBuild }
            : {}),
        });
        if (other !== null)
          throw new KillLedgerResumeError(
            killLedgerResumeMessage(`--resume found run ${other}`, ledgerFlag.killLedgerOff),
          );
      }
      // PR-466: likewise for an unfinished run recorded with `--tier-slowdown-stop` the other way.
      if (slowdownFlag !== undefined) {
        const other = cfg.store.findResumableRun({
          projectPath: cfg.projectDir,
          backend: backendName,
          configFingerprint: slowdownFlag.otherFingerprint,
          carryableVerdicts: [...CARRYABLE_VERDICTS],
          ...(lendingSession?.runnerBuild !== undefined
            ? { runnerBuild: lendingSession.runnerBuild }
            : {}),
        });
        if (other !== null)
          throw new TierSlowdownResumeError(
            tierSlowdownResumeMessage(`--resume found run ${other}`, slowdownFlag.stopOn),
          );
      }
      // PR-347: likewise for an unfinished run recorded with `refusedCutTail` the other way (the default flipped).
      if (cutTailFlag !== undefined) {
        const other = cfg.store.findResumableRun({
          projectPath: cfg.projectDir,
          backend: backendName,
          configFingerprint: cutTailFlag.otherFingerprint,
          carryableVerdicts: [...CARRYABLE_VERDICTS],
          runnerBuild: cutTailFlag.otherRunnerBuild, // the lending tag moves with the flag
        });
        if (other !== null)
          throw new Error(
            refusedCutTailResumeMessage(`--resume found run ${other}`, cutTailFlag.on),
          );
      }
      // PR-209 (M6): an unfinished run of the OLDER default set has another digest, so the search
      // above cannot find it. Name it rather than claim there is none.
      if (olderDefaultFingerprint !== undefined) {
        const older = cfg.store.findResumableRun({
          projectPath: cfg.projectDir,
          backend: backendName,
          configFingerprint: olderDefaultFingerprint,
          carryableVerdicts: [...CARRYABLE_VERDICTS],
          ...(lendingSession?.runnerBuild !== undefined
            ? { runnerBuild: lendingSession.runnerBuild }
            : {}),
        });
        if (older !== null)
          throw new Error(olderDefaultResumeMessage(`--resume found run ${older}`));
      }
      // R325: an unfinished run keyed under another identity scheme has a different fingerprint,
      // so the search above cannot find it. Name it rather than claim there is none.
      const other = cfg.store.unfinishedRunUnderOtherScheme({
        projectPath: cfg.projectDir,
        backend: backendName,
        carryableVerdicts: [...CARRYABLE_VERDICTS],
      });
      if (other !== null) {
        throw new Error(
          `--resume found an unfinished run for this project and backend, run ${other.runId}, but it was keyed under identity scheme ${other.identityScheme} and this build keys under identity scheme ${IDENTITY_SCHEME}. An identity key can name a different mutant across schemes (an engine change can renumber ordinals), so none of its verdicts is carried (R325). Drop --resume to run from scratch.`,
        );
      }
      // R354: likewise for a run measured under another coverage mode, or an unrecorded one.
      const otherMode = cfg.store.unfinishedRunUnderOtherCoverageMode({
        projectPath: cfg.projectDir,
        backend: backendName,
        coverageMode,
        carryableVerdicts: [...CARRYABLE_VERDICTS],
      });
      if (otherMode !== null) {
        throw new Error(
          `--resume found an unfinished run for this project and backend, run ${otherMode.runId}, but it was measured under ${describeCoverageMode(otherMode.coverageMode)}, and this session measures under coverage mode ${coverageMode}. ${COVERAGE_MODE_WHY} (R354). Drop --resume to run from scratch.`,
        );
      }
      // R214: likewise for a run built under other preprocessor symbols, or unrecorded ones.
      const otherBuild = cfg.store.unfinishedRunUnderOtherSymbols({
        projectPath: cfg.projectDir,
        backend: backendName,
        buildSymbols,
        carryableVerdicts: [...CARRYABLE_VERDICTS],
      });
      if (otherBuild !== null) {
        throw new Error(
          `--resume found an unfinished run for this project and backend, run ${otherBuild.runId}, but it was built with preprocessor symbols ${symbolList(otherBuild.buildSymbols)} and this build uses ${symbolList(buildSymbols)}. ${SYMBOLS_WHY} (R214). Drop --resume to run from scratch.`,
        );
      }
      // R938: likewise for a v3 run recorded under another environment, or before it was recorded.
      // PR-472: a bcdev `--no-kill-ledger` session also reaches this (its build is the "no-kill-ledger" tag, with no
      // environment tag), and finds nothing: the query skips a row whose build equals the session's.
      if (lendingSession?.runnerBuild !== undefined) {
        const otherEnv = cfg.store.unfinishedRunUnderOtherEnvironment({
          projectPath: cfg.projectDir,
          backend: backendName,
          runnerBuild: lendingSession.runnerBuild,
          carryableVerdicts: [...CARRYABLE_VERDICTS],
        });
        if (otherEnv !== null) {
          const mine = cfg.backend.environmentChoice?.value ?? "none";
          throw new Error(
            `--resume found an unfinished run for this project and backend, run ${otherEnv.runId}, but it was recorded under ${otherEnv.environment === null ? "no environment (before al-runner-v3 recorded one)" : `environment ${otherEnv.environment}`}, and this session's is ${mine}. A verdict is never carried across environments. Drop --resume to run from scratch.`,
          );
        }
        // R1008 (build review): a serve session no longer falls back to one-shot on a resume, so a run
        // recorded one-shot (a warm-up fallback, R786, or before R1008) lacks this session's
        // ` baseline-daemon` tag (R948). Name it, and the way to resume it.
        const tag = baselineSourceTag({ baselineDaemon: true });
        if (lendingSession.runnerBuild.includes(tag)) {
          const oneShot = cfg.store.findResumableRun({
            projectPath: cfg.projectDir,
            backend: backendName,
            configFingerprint,
            carryableVerdicts: [...CARRYABLE_VERDICTS],
            runnerBuild: lendingSession.runnerBuild.replace(tag, ""),
          });
          if (oneShot !== null) {
            throw new Error(
              `--resume found an unfinished run for this project and backend, run ${oneShot}, but its baseline ran one-shot (no serve daemon: a warm-up fallback, R786, or a resume before R1008), and this session runs on serve-entries. A verdict is not carried between the two baseline sources (R948). To resume it, set "alRunnerV3.transport": "one-shot" in the config; or drop --resume to run from scratch.`,
            );
          }
        }
      }
      throw new Error(
        `--resume found no unfinished run to resume in this database for this project (${cfg.projectDir}), backend ${backendName}, and configuration. A run that COMPLETED is not resumable (there is nothing left to score), and a run scoped by different --only/--tests-only patterns is deliberately not matched — carrying its verdicts would describe a different slice of the project. Drop --resume to run from scratch.`,
      );
    }
    priorRunId = found;
    const foundRow = cfg.store.getRun(found);
    if (foundRow === null)
      throw new Error("--resume: the run it found is no longer in this database");
    // Review M4: step 1 cannot refuse here in production (`findResumableRun` selects the backend
    // and, on v3, the build); it stays as the guard.
    lend(foundRow, `--resume: run ${found}`, "resume", () => {
      sameTestApp(foundRow, "--resume");
      // R214: the fingerprint carries the symbols, but a row recorded before the column (NULL)
      // must still never be read as a match.
      assertSameBuildSymbols(foundRow, `--resume: run ${found}`, buildSymbols);
      assertSameResumeInputs(foundRow, `--resume: run ${found}`, resumeInputs); // R886
      if (foundRow.carryHidden === null) {
        throw new Error(
          `--resume found run ${found}, but it ${CARRY_UNTRUSTED_WHY}, so none of its verdicts is carried (R442). Drop --resume to run from scratch.`,
        );
      }
    });
    // Review M5: the site checks lent only with a `carry_hidden`.
    priorHidden = foundRow.carryHidden;
    if (priorHidden === null)
      throw new Error(`--resume: run ${found} lent with no carry_hidden (R619)`);
    recorded = recordedCarrySideOf(foundRow);
    priorNumberingDigest = foundRow.numberingDigest;
    priorTestAppHash = foundRow.testAppHash;
    priorAcrossRestart = foundRow.resumedAcrossRestart;
  } else {
    const row = cfg.store.getRun(cfg.resume);
    if (row === null) throw new Error(`--resume-run ${cfg.resume}: no such run in this database`);
    if (row.projectPath !== cfg.projectDir) {
      throw new Error(
        `--resume-run ${cfg.resume} recorded project ${row.projectPath}, but this session targets ${cfg.projectDir}`,
      );
    }
    // R618: a FINISHED run has nothing left to score; resuming it would only copy its verdicts
    // into a new run row. Refused by name, as `--resume`'s search already does (unfinished only).
    if (row.finished) {
      throw new Error(
        `--resume-run ${cfg.resume}: run ${cfg.resume} already finished; nothing to resume. Its report is the file that run wrote with --out, if it was given --out (\`lethal explain <report.json>\` re-reads it; no command re-renders a report from the results store). Drop --resume-run to measure again (R618).`,
      );
    }
    // R654: a run of the retired .NET al-runner is named so, before the generic mismatch below.
    if (row.backend === RETIRED_V2_BACKEND) {
      throw new AlRunnerV2RetiredError(v2RetiredRun(row.id));
    }
    if (
      row.backend !== backendName &&
      (isBcdevClient(row.backend as BackendKind) || isBcdevClient(backendName as BackendKind))
    ) {
      throw new ClientNeverMixedError(
        `--resume-run ${cfg.resume}`,
        `run ${cfg.resume} ran on backend ${row.backend}, but this session uses ${backendName}`,
      );
    }
    if (row.backend !== backendName) {
      throw new Error(
        `--resume-run ${cfg.resume} ran on backend ${row.backend}, but this session uses ${backendName} — verdicts are not interchangeable across backends (al-runner-v3 is not authoritative)`,
      );
    }
    const id = cfg.resume;
    // PR-347: named BEFORE the lend step, whose "another build" refusal would hide the real reason (the build tag moves with the flag).
    if (cutTailFlag !== undefined && row.configFingerprint === cutTailFlag.otherFingerprint) {
      throw new Error(refusedCutTailResumeMessage(`--resume-run ${id}`, cutTailFlag.on));
    }
    lend(row, `--resume-run ${id}`, "resume-run", () => {
      // R325: checked BEFORE the fingerprint, so the refusal names the real reason. The
      // fingerprint carries the scheme too and would refuse this run anyway, as "scoped
      // differently".
      if (row.identityScheme !== IDENTITY_SCHEME) {
        throw new Error(
          `--resume-run ${id} was keyed under identity scheme ${row.identityScheme}, but this build keys under identity scheme ${IDENTITY_SCHEME}. An identity key can name a different mutant across schemes (an engine change can renumber ordinals), so none of its verdicts is carried (R325). Drop --resume-run to run from scratch.`,
        );
      }
      // R354: after the scheme, before the fingerprint (which carries the mode too and would
      // refuse this run anyway, as "scoped differently"). NULL is unknown and never equals a mode.
      if (row.coverageMode !== coverageMode) {
        throw new Error(
          `--resume-run ${id} was measured under ${describeCoverageMode(row.coverageMode)}, but this session measures under coverage mode ${coverageMode}. ${COVERAGE_MODE_WHY} (R354). Drop --resume-run to run from scratch.`,
        );
      }
      sameTestApp(row, `--resume-run ${id}`);
      // R214: before the fingerprint (which carries the symbols too and would refuse this run
      // anyway, as "scoped differently"). NULL is unknown and matches no build.
      assertSameBuildSymbols(row, `--resume-run ${id}`, buildSymbols);
      assertSameResumeInputs(row, `--resume-run ${id}`, resumeInputs); // R886
      if (pruneFlag !== undefined && row.configFingerprint === pruneFlag.otherPruneFingerprint) {
        throw new ReachPruneError(
          reachPruneResumeMessage(`--resume-run ${id}`, pruneFlag.reachPrune),
        );
      }
      if (carryFlag !== undefined && row.configFingerprint === carryFlag.otherCarryFingerprint) {
        throw new CarryWalkError(carryWalkResumeMessage(`--resume-run ${id}`, carryFlag.carryWalk));
      }
      if (ledgerFlag !== undefined && row.configFingerprint === ledgerFlag.otherFingerprint) {
        throw new KillLedgerResumeError(
          killLedgerResumeMessage(`--resume-run ${id}`, ledgerFlag.killLedgerOff),
        );
      }
      if (slowdownFlag !== undefined && row.configFingerprint === slowdownFlag.otherFingerprint) {
        throw new TierSlowdownResumeError(
          tierSlowdownResumeMessage(`--resume-run ${id}`, slowdownFlag.stopOn),
        );
      }
      if (
        olderDefaultFingerprint !== undefined &&
        row.configFingerprint === olderDefaultFingerprint
      ) {
        throw new Error(olderDefaultResumeMessage(`--resume-run ${id}`));
      }
      if (row.configFingerprint !== configFingerprint) {
        throw new Error(
          `--resume-run ${id} was scoped differently from this session (--only/--tests-only/--exclude-test/--skip-known-survivors/selector ids/preprocessor symbols). Carrying its verdicts would report one scope's measurements as another's${
            row.configFingerprint === null
              ? " — that run predates configuration fingerprinting and cannot prove its scope at all"
              : ""
          }`,
        );
      }
      if (row.carryHidden === null) {
        throw new Error(
          `--resume-run ${id} ${CARRY_UNTRUSTED_WHY}, so none of its verdicts is carried (R442). Drop --resume-run to run from scratch.`,
        );
      }
    });
    // Review M5: the site checks lent only with a `carry_hidden`.
    priorHidden = row.carryHidden;
    if (priorHidden === null)
      throw new Error(`--resume-run ${id} lent with no carry_hidden (R619)`);
    recorded = recordedCarrySideOf(row);
    priorNumberingDigest = row.numberingDigest;
    priorTestAppHash = row.testAppHash;
    priorAcrossRestart = row.resumedAcrossRestart;
    priorRunId = id;
  }

  // R360 (review r1 #3): no pruned-bundle check here. Nothing on the resume path reads the prior
  // run's installed .app or stored bundle: `resolveResume` reads its verdict rows, step 5b carries
  // verdicts from them, and snapshot reuse (`findBaselineSnapshot`) keys on the CURRENT batch
  // dir's hash and the test app. Every batch is rebuilt and republished (R-646c).
  // `lethal verify` keeps its refusal.

  const { index, dropped: refusedDropped } = withoutRefusedTests(
    buildResumeIndex(
      // R577's row-level rule refuses an unmarked kill among the rows.
      cfg.store.mutantVerdicts(priorRunId),
      cfg.stopHungSessions === true,
      cfg.backend.killsMustReproduce === true,
      restart !== undefined,
    ),
    refusedTests,
  );
  if (refusedDropped > 0) {
    emit({
      type: "warning",
      code: "resume-testpage-rescored",
      message: `[lethal] --resume: ${refusedDropped} prior verdict(s) from run ${priorRunId} were measured with a test this session refuses because it has a reachable call that may open a TestPage (${refusedTests.map((t) => t.qualifiedName).join(", ")}). They are not carried; each is scored again without that test (R-236c).`,
    });
  }
  // R1179: the carried kills that may seed R197's ledger (step 5b seeds those actually carried).
  let seeds = 0;
  let noSeed = 0;
  for (const v of index.carryable.values()) {
    if (!isSeedableCarriedKill(v)) continue;
    if (carriedKillerRef(v, sessionTests) === undefined) noSeed += 1;
    else seeds += 1;
  }
  emit({
    type: "warning",
    code: "resume-reusing-run",
    message: `${
      restart !== undefined
        ? // PR-456: the restart wording. The numbers are CEILINGS: a survivor carries only when its batch's fresh baseline equals the prior run's.
          `[lethal] --resume: reusing run ${priorRunId} across a server restart that lost the database (generation ${restart.priorGeneration} -> ${restart.generation}, database ${restart.priorDatabaseId} -> ${restart.databaseId}) — at most ${[...index.carryable.values()].filter((v) => v.verdict === "survived").length} survivor(s) may be carried, each only when its batch's fresh baseline equals the baseline run ${priorRunId} measured for the same instrumented source. ${[...index.carryable.values()].filter((v) => v.verdict === "killed" || v.verdict === "timeout-killed").length} prior kill(s) are NOT carried: they are re-run, and the prior killer is tried first (an ordering hint only; R197). Every batch is deployed and baselined fresh, and no baseline is reused (PR-456).`
        : `[lethal] --resume: reusing run ${priorRunId} — ${index.carryable.size} mutant verdict(s) may be carried without re-executing.`
    }${
      // PR-456: in restart mode no kill is carried (the head above already says they are re-run and seeded).
      // PR-472: with the ledger off, nothing seeds it.
      restart === undefined && cfg.killLedger === false
        ? " The kill ledger is off for this run (--no-kill-ledger): carried kills seed nothing, and every mutant's tests run in the no-ledger order (PR-472)."
        : restart === undefined && seeds > 0
          ? ` ${seeds} carried kill(s) may seed R197's kill ledger, so the remaining mutants' tests are ordered as in a fresh run (R1179).`
          : ""
    }${
      restart === undefined && cfg.killLedger !== false && noSeed > 0
        ? ` ${noSeed} carried kill(s) will not seed it: their killing test names no single covering test of this session (R1179).`
        : ""
    }${
      restart !== undefined
        ? ""
        : " Every batch is deployed, and baselined unless a prior run's completed baseline for the same instrumented source and test app is on record (then that baseline's verdicts, coverage and durations are reused, R192)."
    } A stored no-coverage is never carried: it is re-derived from the coverage this session uses (R621). A survivor is carried only when it was run against every test that covers it in this session (R646).${
      testAppHash !== undefined && priorTestAppHash === `${testAppHash}${PENDING_SUFFIX}`
        ? ` Run ${priorRunId} ended before its post-execution closed-world check (R389); this session's guard gave the same closed answer now, and this run's own check after execution will confirm or revoke everything it carries; if this run also ends early, it stays pending like the run it resumed (R601).`
        : ""
    }${
      index.nonCarryableRows > 0
        ? ` ${index.nonCarryableRows} prior 'error' verdict(s) will be re-executed.`
        : ""
    }${
      // R577 (M2): a kill scored before the reproduction rule is re-run, and said so in its own words.
      index.unreproducedKills > 0
        ? ` ${index.unreproducedKills} prior kill(s) recorded before the kill-reproduction rule (no killReproduced) will be re-executed, because this backend requires a kill to reproduce (R577).`
        : ""
    }${
      index.ambiguousKeys > 0
        ? ` ${index.ambiguousKeys} identity key(s) matched more than one prior mutant and will be re-executed (a colliding key cannot say which verdict was whose).`
        : ""
    }${
      // R53: stated here because the two counts above would otherwise contradict it — a stranding
      // mutant is an 'error' row, so it is included in `nonCarryableRows`'s "will be re-executed",
      // which is exactly what is NOT about to happen to it.
      index.strandedKeys.size > 0
        ? ` Of those, ${index.strandedKeys.size} stranded the tier on a prior run and will be SKIPPED rather than re-executed${(cfg.retryStranded ?? false) ? ", except --retry-stranded was given, so they will be attempted" : " (a mutant that never terminates reproduces this every time and blocks every mutant behind it; pass --retry-stranded to attempt them)"}.`
        : ""
    }`,
  });
  // R1227: the prior run's tier stopped answering lease renews part way; rows from then on read as
  // `error` and are re-run. Said apart, because the count overlaps the 'error' count above.
  if (index.degradedWindowRows > 0) {
    emit({
      type: "warning",
      code: "resume-degraded-window",
      message: `[lethal] --resume: run ${priorRunId}'s BC tier was degraded part way (its window's note: "${cfg.store.degradedWindowOf(priorRunId)?.note ?? "none stored"}"; R1227, PR-466). ${index.degradedWindowRows} mutant(s) it recorded from then on are dropped and will be re-executed; they are part of the 'error' verdict count above, not extra. A mutant stranded in that window is re-run once too, not skipped.`,
    });
  }
  // resume-resolved: emitted before any mutant event (this function runs before the batch loop
  // starts). `carryable`/`strandedKeys` are the LEARNED half of `--resume` — see events.ts's doc
  // comment. Final `carriedMutants`/`skippedStranded` deliberately do NOT ride here; the fold
  // counts those 1:1 from `mutant-carried`/`mutant-skipped-stranded` events instead.
  // PR-559 (R1280): the prior run's own BC build and control version, so the report labels what was carried with the
  // build it was measured on (equal to this session's, since `assertSameBcBuild` refused otherwise).
  const priorRow = cfg.store.getRun(priorRunId);
  emit({
    type: "resume-resolved",
    fromRunId: priorRunId,
    mode: cfg.resume,
    carryableCount: index.carryable.size,
    strandedKeyCount: index.strandedKeys.size,
    retryStranded: cfg.retryStranded ?? false,
    ...(priorRow?.bcBuild != null ? { priorBcBuild: priorRow.bcBuild } : {}),
    ...(priorRow?.controlVersion != null ? { priorControlVersion: priorRow.controlVersion } : {}),
  });
  return {
    runId: priorRunId,
    index,
    carryHidden: priorHidden,
    recorded,
    priorNumberingDigest,
    priorAcrossRestart,
    ...(leaseResetWarning !== undefined ? { leaseResetWarning } : {}),
    ...(restart !== undefined ? { restart } : {}),
  };
}

/** R557 C1: up to five test names for a warning, `, ...` when there are more. */
function namesSample(tests: readonly string[]): string {
  return `${tests.slice(0, 5).join(", ")}${tests.length > 5 ? ", ..." : ""}`;
}

/** PR-505: the most mutant ids one reason of `resume-recorded-not-carried` lists; the count is always whole. */
export const RECORDED_RERUN_ID_CAP = 200;

/**
 * PR-505: the `resume-recorded-not-carried` text. It names EVERY mutant with a recorded verdict that this resume
 * re-runs, grouped by reason, so a re-run is never silent. Each reason's ids are listed up to
 * `RECORDED_RERUN_ID_CAP`, then `+N more`.
 */
export function resumeRecordedNotCarriedMessage(
  batchIdx: number,
  priorRunId: number,
  byReason: ReadonlyMap<string, readonly string[]>,
): string {
  const total = [...byReason.values()].reduce((n, ids) => n + ids.length, 0);
  const parts = [...byReason.entries()].map(([why, ids]) => {
    const shown = ids.slice(0, RECORDED_RERUN_ID_CAP).join(", ");
    const more =
      ids.length > RECORDED_RERUN_ID_CAP ? `, +${ids.length - RECORDED_RERUN_ID_CAP} more` : "";
    return `${ids.length} ${why}: ${shown}${more}`;
  });
  return `[lethal] --resume: batch ${batchIdx}: ${total} mutant(s) with a verdict recorded in run ${priorRunId} are executed, not carried (re-running is cost, never a verdict change): ${parts.join("; ")} (PR-505).`;
}

/** R391: a run row's side of `carryRecord`. A missing row, like a NULL column, carries nothing. */
function recordedCarrySideOf(row: RunRow | null): RecordedCarrySide {
  const twins = row?.twinTuples ?? null;
  return {
    hash: row?.generationSourceSha256 ?? null,
    twins: twins === null ? null : new Set(twins),
    dependencyHash: row?.dependencySourceSha256 ?? null,
  };
}

/**
 * Sol run 001 (I): `base` plus the objects the backend's deployed coverage index refused by name
 * (al-runner and, since R497, bcdev; a backend without the method adds nothing). The base
 * sentence wins a tie.
 */
async function withBackendRefusals(
  backend: ExecutionBackend,
  base: ReadonlyMap<string, string>,
): Promise<ReadonlyMap<string, string>> {
  const r = backend as { coverageRefusals?: () => Promise<ReadonlyMap<string, string>> };
  if (typeof r.coverageRefusals !== "function") return base;
  return new Map([...(await r.coverageRefusals()), ...base]);
}

/**
 * R739: hands the session's emitter to a backend that takes a notifier, so the backend's own
 * user-facing notices become warning events (every occurrence, no dedupe). Returns the restore
 * for the session's `finally`: after it, a notice goes back to the backend's default
 * (`console.warn`). A backend with no `setNotify` is left alone.
 */
function handNotify(backend: ExecutionBackend, emit: RunEmitter): () => void {
  backend.setNotify?.((code, message) => emit({ type: "warning", code, message }));
  // R939: a serve daemon's early close is an event of its own, not a warning (gates pin warnings).
  backend.setDaemonCloseSink?.((c) =>
    emit({
      type: "serve-daemon-closed",
      ...(c.lane !== undefined ? { lane: c.lane } : {}),
      reason: c.reason,
      ...(c.family !== undefined ? { family: c.family } : {}),
      ...(c.text !== undefined ? { text: c.text } : {}),
      ...(c.test !== undefined ? { test: c.test } : {}),
      ...(c.mutantId !== undefined ? { mutantId: c.mutantId } : {}),
      ...(c.phase !== undefined ? { phase: c.phase } : {}),
    }),
  );
  // PR-56: a request that drifted from the baseline right after a kept refusal.
  backend.setKeptDriftSink?.((d) => emit({ type: "serve-drift-after-kept-refusal", ...d }));
  // PR-88: the size of a serve request that gave a memory reading.
  backend.setRequestSizedSink?.((s) => emit({ type: "serve-request-sized", ...s }));
  // PR-100: each serve request's wall time and al-runner's own timings (events stream only).
  backend.setRequestTimedSink?.((t) => emit({ type: "serve-request-timed", ...t }));
  // PR-113: each baseline one-shot call's wall time (events stream only).
  backend.setBaselineOneShotSink?.((t) => emit({ type: "baseline-one-shot-timed", ...t }));
  return () => {
    backend.setBaselineOneShotSink?.(undefined);
    backend.setRequestTimedSink?.(undefined);
    backend.setNotify?.(undefined);
    backend.setDaemonCloseSink?.(undefined);
    backend.setKeptDriftSink?.(undefined);
    backend.setRequestSizedSink?.(undefined);
  };
}

/** R-300b: hands the session's effective build symbols to a backend that takes them. */
function handBuildSymbols(backend: ExecutionBackend, symbols: readonly string[]): void {
  const taker = backend as { useBuildSymbols?: (s: readonly string[]) => void };
  if (typeof taker.useBuildSymbols === "function") taker.useBuildSymbols(symbols);
}

/**
 * PR-247: per qualified test, the mutant-phase rows the store recorded against a mutant this session:
 * how many, their summed own time, and the part under mutants scored `survived`, per batch. Filled where
 * the rows are written (`commitRecord`), so every path (lanes, chunked groups) is counted; only rows that
 * carry a mutant code (never baseline rows, never the unmutated confirmation rows).
 */
type TestCostsAcc = Map<
  string,
  { batchIndex: number; test: string; runs: number; ownMs: number; msUnderSurvivors: number }
>;

/**
 * C02-04: the session-level values `scoreBatch` needs. Built once per session by `runSession`,
 * after the lease is open, and shared by every batch.
 */
interface BatchScope {
  readonly backend: ExecutionBackend;
  /** R766 (b): `--workers > 1` on al-runner v3: the owner backend and its lane views. */
  readonly parallel?: {
    readonly owner: ExecutionBackend;
    readonly lanes: readonly ExecutionBackend[];
    /** PR-281: a lane finished a mutant (the daemon-churn guard counts from there). */
    readonly onMutantFinished?: (mutantId: string) => void;
  };
  readonly caps: BackendCapabilities;
  readonly safety: SessionSafety;
  readonly leaseSession: LeaseSession | undefined;
  readonly resyncOpSeq: (() => Promise<void>) | undefined;
  readonly quarantineStore: QuarantineStore | undefined;
  readonly resourceKey: string | undefined;
  readonly nowIso: () => string;
  readonly store: ResultsStore;
  readonly runId: number;
  readonly emit: RunEmitter;
  readonly outcomes: SessionOutcome[];
  readonly killLedger: KillLedger;
  /** PR-247: this session's mutant-phase test costs; see `TestCostsAcc`. */
  readonly testCosts: TestCostsAcc;
  /** PR-301: `--stop-hung-sessions` for this session, so an overrun's quarantine note can name it when
   *  off. Absent where the caller has no such setting (named mutants): unknown, and the note is silent. */
  readonly stopHungSessions?: boolean;
  /** PR-472: `--no-kill-ledger` for this session; see `SessionConfig.killLedger`. */
  readonly killLedgerOff?: boolean;
  /** PR-606: see `SessionConfig.bcReachPrune`. */
  readonly bcReachPrune?: BcReachPruneSettings;
  readonly sessionReuse: { warned: boolean; stopWarned?: boolean; wordingWarned?: boolean };
  readonly groupRuns: GroupRunSettings | undefined;
  readonly minMutantBudgetMs: number;
  /** `cfg.baselineTimeoutMs ?? BASELINE_TIMEOUT_DEFAULT`; also the covering loop's fallback. */
  readonly baselineTimeoutMs: number;
  /** R912: the session's `--time-budget` clock; absent without the flag. */
  readonly timeBudget?: TimeBudget;
  /** PR-466: the tier-slowdown monitor; bcdev sessions only, and never on the named-mutant or verify probes. */
  readonly slowdown?: TierSlowdownMonitor;
  /**
   * R-236c: `testKeyOf(ref)` to the reason, for each test with a reachable call that may open a
   * TestPage. `dispatchUnmutated` never sends one. Absent or empty: nothing refused.
   */
  readonly testPageRefused?: ReadonlyMap<string, string>;
  /** PR-583 (R1292): the `--bcdev-warm-up` test, run once before each live baseline and never recorded. */
  readonly warmUp?: TestMethodRef;
  /** PR-298: the session's raw-reach trace, when asked for. */
  readonly reachTrace?: ReachTrace;
  /** PR-303: `LETHAL_V3_REACH_PRUNE=on`, read and checked once per session. */
  readonly reachPrune?: true;
  /** PR-340: the carry walk is allowed this session (al-runner-v3, `LETHAL_V3_CARRY_WALK` not `off`). */
  readonly carryWalk?: true;
  /**
   * R896: set (once per session, by `runSession`) when the backend runs `isolation: "auto"`.
   * `decided` turns true in the first batch whose baseline ran live; `resumedRunId` is the run a
   * `--resume` carries from, whose stored choice the new one must equal.
   */
  readonly isolationAuto?: { decided: boolean; readonly resumedRunId: number | undefined };
  /**
   * R954: present only on al-runner-v3 with no `--mutant-timeout-ms`. `ms` is the session's mutant
   * stop so far (the largest `v3MutantStopMs` of any batch's baseline); `undefined` before the first.
   */
  readonly v3MutantStop?: { ms: number | undefined };
  /** PR-456: a resume across a restart that lost the database (survivors only, per batch); the run it resumes. */
  readonly restart?: { readonly priorRunId: number };
  /**
   * PR-479 round 3b, a bcdev-client run only: `testKeyOf` of each test the TestPage scan names. They run (no method is
   * switched off) but are never a killer and never counted until 479b (`client-ran-testpage-unscored`).
   */
  readonly clientUnscored?: ReadonlySet<string>;
  /**
   * PR-511 (479b), a bcdev-client run with coverage on only: what the coverage baseline op needs. Absent is 479a's
   * coverage-off run, exactly.
   */
  readonly clientCoverage?: {
    /** The target's and the test app's `app.json` idRanges: the coverage op's object filter. */
    readonly idRanges: readonly IdRange[];
    /** The target app's own ranges: a row counts for selection only inside them (amendment 2 item 5). */
    readonly targetRanges: readonly IdRange[];
    readonly testFiles: ReadonlyArray<{ path: string; text: string }>;
  };
}
type BaselineRow = { readonly ref: TestMethodRef; readonly verdict: TestVerdict };

/**
 * Design §G: one batch's attestation ledger, shared by reference across every worker/shard that
 * exercises the batch's one deployed artifact. `clean`: some covered run attested; never reset.
 * R512: `suspect`: a run answered `observedAny: false` before any clean attestation, and THIS
 * run's insert marked the snapshot in use (`markSuspect`); the mark is cleared when `clean` turns
 * true. A store that refuses the mark throws out of `feedAttestation`, in the mutant loop, so the
 * session fails as for a failed `record()`: it also refuses the verdict the mark would have guarded.
 */
export interface AttestationLedger {
  clean: boolean;
  /** A mark was attempted (at most once per batch). */
  markTried: boolean;
  /** THIS run's insert created the mark, so only then may it clear it. */
  suspect: boolean;
  /** True only when the insert created the row (`markSnapshotSuspect`). */
  readonly markSuspect: () => boolean;
  readonly clearSuspect: () => void;
}

/** A ledger whose mark is a no-op: a batch with no snapshot to mark (C02-04's no-snapshot path,
 *  the named-mutant probes). */
function unmarkedLedger(): AttestationLedger {
  return {
    clean: false,
    markTried: false,
    suspect: false,
    markSuspect: () => false,
    clearSuspect: () => {},
  };
}

/**
 * Feed one answer's attestation into the batch's ledger. Called at every site an answer is read
 * (the covering run, the kill-confirmation rerun, and both warm-replay sites), each BEFORE that
 * mutant's `record()`, so the mark is in the store before any verdict that answer produces.
 * No attestation is no evidence (a 408, in-flight, a transport error): nothing happens.
 */
export function feedAttestation(ledger: AttestationLedger, a: TestVerdict["attestation"]): void {
  if (a === undefined) return;
  if (a.observedAny && a.identityMismatch !== true) {
    if (ledger.clean) return;
    ledger.clean = true;
    if (ledger.suspect) ledger.clearSuspect();
  } else if (!ledger.clean && !ledger.markTried) {
    ledger.markTried = true;
    ledger.suspect = ledger.markSuspect(); // false when another run's mark is already there
  }
}

/** What `select` hands the covering loop: the mutants to run and everything that orders them. */
interface CoveringPlan {
  readonly mutants: readonly MutantManifestEntry[];
  readonly perMutantTests: ReadonlyMap<string, readonly TestMethodRef[]>;
  readonly coverageAttribution: ReadonlyMap<string, CoverageAttribution>;
  readonly baselineDuration: ReadonlyMap<string, number>;
  /** R914: each green test's own time (`measuredDurationMs ?? durationMs`), what the estimate and windows read. */
  readonly measuredDuration: ReadonlyMap<string, number>;
  readonly memberCountsByTest: ReadonlyMap<string, number>;
}
interface ScoreBatchInput {
  readonly batchIndex: number;
  /** For the section G note only: `compiled?.artifactId`, or the bound artifact's id. */
  readonly artifactId: string | undefined;
  readonly tests: readonly TestMethodRef[];
  /** R955: this batch's mutant total: the count left out when the time budget ends its baseline. Absent: 0. */
  readonly mutantCount?: number;
  /** R686: the session's test-arm evidence is R403's compiled membership of the PUBLISHED package
   *  (`{kind: "compiled", from: "published-package"}`). Absent or false: not proven. */
  readonly testsCompiledInPublishedPackage?: boolean;
  /** R738: the target's own declared object ids (`targetObjectIdsOf`), so a baseline failure on a
   *  stale target member refuses the session. Absent: no such check. */
  readonly targetObjectIds?: ReadonlySet<number>;
  /** R909: resolves a Linux page-open frame in the test app's source and THIS batch's deployed
   *  (instrumented) target source, whose line numbers are the ones BC counted. Absent: unnamed. */
  readonly frameSource?: FrameSourceLookup;
  /** R192 snapshot reuse and recording, runSession only. Absent: always run, record nothing. */
  readonly snapshot?: {
    readonly batchDir: string;
    readonly testDir: string;
    readonly allowReuse: boolean;
    /** PR-47: the run `--resume` reuses, for the warning when its stored tree differs. */
    readonly resumedRunId?: number;
    /** R389: the session's closed-world answer, bound into the snapshot key like the run's. */
    readonly closedWorld: ClosedWorld;
    /** R492 (sol run 001), R495: the session's PROVEN test app (`undefined`: unproven). Reuse
     *  needs the batch's own read to equal it: a later unpinned read can serve a
     *  published-but-not-installed package, whose snapshot another run did prove. A different
     *  read stops the session (`assertNoTestAppDrift`). R496: with its dependency fingerprint,
     *  which a reused snapshot's run must have recorded too. */
    readonly provenTestApp?: TestAppIdentity;
    /** R680: the session's `serverGeneration`; with one, only a snapshot of a run on the same
     *  generation is reused (a baseline from before a restart describes data that may be gone). */
    readonly serverGeneration?: string;
    /** PR-559 (review S1): with a server generation, the session's BC build and control version: a snapshot is
     *  reused only from a run that recorded the same two (a generation survives an in-place upgrade). */
    readonly sessionBuild?: SessionBuild;
    /** R586: `runMayLend` step 1's session side; a snapshot from another backend or v3 build is
     *  not reused. Absent: no v3 snapshot is reused. */
    readonly lendingSession?: LendingSession;
  };
  /** Called once, after the stale-test-app check. `undefined` = nothing left to run. */
  /** `lineEvidence`: the baseline refs whose line coverage counts (`lineEvidenceOf`: rows that ran in
   *  THIS session, plus every row of a reused snapshot, PR-25). */
  readonly select: (
    baseline: readonly BaselineRow[],
    lineEvidence: ReadonlySet<TestMethodRef>,
    /** PR-456: a restart-mode resume's decision for this batch (carry its survivors, or why not). */
    restart?: RestartBatchDecision,
    /** PR-595: on a resume, each earlier carried run's baseline for this batch's tree, newest first. */
    priors?: ResumePriors,
  ) => CoveringPlan | undefined;
}
/** PR-595 (R1298): the earlier runs a resumed batch compares its baseline grades with. */
interface ResumePriors {
  readonly priors: readonly PriorBaseline[];
  /** The chain reached a resumed run stored before PR-595: runs before it were not compared. */
  readonly chainCut: boolean;
}
/** R514: the run and batch whose stored baseline (R192) a batch reused. */
interface ReusedBaseline {
  readonly runId: number;
  readonly batchIndex: number;
}
/** "unsafe": latched during the baseline (the caller stops the session).
 *  "nothing-to-run": `select` returned undefined (the caller moves to the next batch).
 *  "scored": the covering loop and the gate ran; the caller checks `safety.isUnsafe` itself. */
type ScoreBatchResult = "unsafe" | "nothing-to-run" | "scored" | "budget-in-baseline";

/** C02-04: design section 6's fail-loud check that a fenceable authoritative backend has a lease. */
function assertLeaseConfigured(
  caps: BackendCapabilities,
  lease: LeaseSessionConfig | undefined,
  backend: ExecutionBackend,
  who: string,
): void {
  if (isBcServer(caps.kind) && lease === undefined && isLeaseBindable(backend)) {
    throw new Error(
      `${who}: this authoritative backend is lease-bindable (it exposes setLease) but no lease is configured — every RunMutant would run unfenced, and a lost lease could not be scoped to the batch whose verdicts it invalidates (design §6). Set SessionConfig.lease.`,
    );
  }
}

/** C02-04: the session's quarantine consult (spec sections 8 and 9). Throws on a quarantined tier. */
async function consultQuarantine(a: {
  /** Names the caller in the warning: "runSession" (its text is pinned) or "runNamedMutants". */
  who: string;
  caps: BackendCapabilities;
  resourceServer?: string;
  resourceServerInstance?: string;
  quarantineDir?: string;
  quarantineStore?: QuarantineStore;
  emit: RunEmitter;
}): Promise<{ resourceKey: string | undefined; quarantineStore: QuarantineStore | undefined }> {
  let resourceKey: string | undefined;
  let quarantineStore: QuarantineStore | undefined;
  if (
    isBcServer(a.caps.kind) &&
    a.resourceServer !== undefined &&
    a.resourceServerInstance !== undefined
  ) {
    resourceKey = quarantineResourceKey({
      server: a.resourceServer,
      serverInstance: a.resourceServerInstance,
    });
    quarantineStore =
      a.quarantineStore ?? new QuarantineStore(a.quarantineDir ?? defaultQuarantineDir());
    const existing = await quarantineStore.read(resourceKey);
    if (existing !== null) {
      throw new Error(
        `tier ${resourceKey} is quarantined (${existing.opKind}: ${existing.detail}, recorded ${existing.recordedAtIso}, generation ${existing.generation}). Recycle the tier and run 'lethal clear-quarantine' to clear it.`,
      );
    }
  } else if (isBcServer(a.caps.kind)) {
    // Safety net (Task 13 folded fix): an authoritative backend with NO tier identity means the
    // quarantine consult above is silently skipped — no prior strand is detected, and no NEW
    // strand can be durably recorded (see `quarantineInFlight`'s "no store" note). That is
    // TOLERATED (not thrown — ~30 pre-existing authoritative-backend unit tests exercise an
    // in-memory stub and never set these fields), but it must never be SILENT: a regression in
    // whatever wires `resourceServer`/`resourceServerInstance` from config (cli.ts sources them
    // from the bcdev config section's `server`/`serverInstance`) would otherwise leave quarantine
    // permanently inert against a real BC server without any signal.
    a.emit({
      type: "warning",
      code: "quarantine-consult-disabled",
      message: `${a.who}: authoritative backend but SessionConfig.resourceServer/resourceServerInstance are not set — the quarantine consult is DISABLED for this session (a prior strand on this tier will not be detected, and this session cannot durably record a new one).`,
    });
  }
  return { resourceKey, quarantineStore };
}

/**
 * R1296: on a BC server, refuse by name, before any call, a setting that keeps one call open past BC's OData operation
 * limit: the request ceiling (a RunMany call), the per-mutant budget floor, and the baseline's timeout, each with the
 * stop grace on top. A derived budget over the limit is capped per test instead (`budgetOf`).
 */
function assertBcCallLimits(
  kind: BackendKind,
  cfg: { readonly groupRuns?: SessionConfig["groupRuns"] },
  minMutantBudgetMs: number,
  baselineTimeoutMs: number | undefined,
): void {
  if (!isBcServer(kind)) return;
  const ceilingMs = cfg.groupRuns?.requestCeilingMs ?? REQUEST_CEILING_MS;
  assertUnderBcOperationLimit(`--request-ceiling-ms ${ceilingMs}`, ceilingMs + STOP_GRACE_MS);
  assertUnderBcOperationLimit(
    `--mutant-timeout-ms ${minMutantBudgetMs}`,
    minMutantBudgetMs + STOP_GRACE_MS,
  );
  if (baselineTimeoutMs !== undefined)
    assertUnderBcOperationLimit(
      `--baseline-timeout-ms ${baselineTimeoutMs}`,
      baselineTimeoutMs + STOP_GRACE_MS,
    );
}

/** C02-04: R198's group-run settings, or `undefined` for the sequential loop. */
function resolveGroupRuns(a: {
  groupRuns: SessionConfig["groupRuns"];
  backend: ExecutionBackend;
  minMutantBudgetMs: number;
  emit: RunEmitter;
}): GroupRunSettings | undefined {
  const groupRuns: GroupRunSettings | undefined =
    a.groupRuns?.enabled === false || a.backend.runMany === undefined
      ? undefined
      : {
          maxMethodsPerCall: a.groupRuns?.maxMethodsPerCall ?? Number.POSITIVE_INFINITY,
          requestCeilingMs: a.groupRuns?.requestCeilingMs ?? REQUEST_CEILING_MS,
          stopGraceMs: STOP_GRACE_MS,
        };
  if (
    groupRuns !== undefined &&
    a.minMutantBudgetMs + groupRuns.stopGraceMs > groupRuns.requestCeilingMs
  ) {
    // Every method is then unfittable, every one goes alone through RunMutant, and the feature is
    // silently inert with `groupedCalls: 0`, which is also what an unwired counter reports.
    a.emit({
      type: "warning",
      code: "group-runs-inert",
      message: `[lethal] --mutant-timeout-ms ${a.minMutantBudgetMs} plus the ${groupRuns.stopGraceMs} ms stop grace exceeds --request-ceiling-ms ${groupRuns.requestCeilingMs}, so NO method fits a grouped call and every covering test runs as its own RunMutant. Raise --request-ceiling-ms (below the gateway's idle timeout) or lower the floor (R198).`,
    });
  }
  return groupRuns;
}

/**
 * R954: on al-runner-v3 without `--mutant-timeout-ms`, the mutant stop from this batch's GREEN tests'
 * times. R1015: each test's OWN time (`measuredDuration`), never the call's wall. A row with no own time
 * gets R963's share of its call's wall (an AVERAGE over the call's rows, not a maximum), so a build that
 * omitted own times on some rows could get a stop below a slow test's time; every v3 build gated today
 * sends them (review: none of 763 stored v3 runs has a green baseline with own times on only some rows).
 * Tells the backend and says it on stderr once per value (once per session in practice).
 * Otherwise returns the configured floor unchanged.
 */
function applyV3MutantStop(scope: BatchScope, ownDuration: ReadonlyMap<string, number>): number {
  const held = scope.v3MutantStop;
  if (held === undefined) return scope.minMutantBudgetMs;
  let largest = 0;
  for (const ms of ownDuration.values()) largest = Math.max(largest, ms);
  const s = Math.max(held.ms ?? 0, v3MutantStopMs(largest));
  if (s !== held.ms) {
    held.ms = s;
    (scope.parallel?.owner ?? scope.backend).useMutantStop?.(s);
    console.warn(
      `[lethal] al-runner-v3 mutant stop ${s / 1000} s (R954: max(${V3_MUTANT_STOP_MIN_MS / 1000} s, ${V3_MUTANT_STOP_FACTOR} x the largest green test's own time ${largest} ms + ${V3_MUTANT_STOP_PAD_MS / 1000} s; R1015)); --mutant-timeout-ms overrides it`,
    );
  }
  return s;
}

/**
 * R1227 / PR-466: the lease session's `onDegraded`: writes the renew window at once (the same shape as `onLost`:
 * synchronous, never throws, the teardown writes again) and returns the window that STANDS, which may be an
 * earlier one (the tier-slowdown stop's, whose event seq `slowdownWindow` gives).
 */
export function renewWindowWriter(a: {
  readonly store: ResultsStore;
  readonly runId: number;
  readonly emit: RunEmitter;
  readonly slowdownWindow?: (() => TierSlowdownStop | undefined) | undefined;
}): LeaseSessionDeps["onDegraded"] {
  return (w, note) => {
    try {
      const stored = a.store.markDegradedWindow(a.runId, w.afterMutantId, w.afterSnapshotId, note);
      return {
        afterMutantId: stored.afterMutantId,
        afterSeq:
          stored.afterMutantId < w.afterMutantId
            ? (a.slowdownWindow?.()?.afterSeq ?? w.afterSeq)
            : w.afterSeq,
      };
    } catch (err) {
      a.emit({
        type: "warning",
        code: "degraded-window-store-not-corrected",
        message: `[lethal] could not drop run ${a.runId}'s verdicts after mutant row ${w.afterMutantId} for the degraded window it opened (${messageOf(err)}); the session's teardown tries again. Its note: ${note}`,
      });
      return undefined;
    }
  };
}

/** C02-04: acquire, bind and start the session's lease (design section 6 step 1). */
async function openLeaseScope(a: {
  lease: LeaseSessionConfig | undefined;
  backend: ExecutionBackend;
  safety: SessionSafety;
  store: ResultsStore;
  runId: number;
  quarantineStore: QuarantineStore | undefined;
  resourceKey: string | undefined;
  nowIso: () => string;
  emit: RunEmitter;
  /** R1227: the `seq` of the last `mutant-scored` event emitted so far (0 before any). */
  scoredSeq: () => number;
  /** PR-466: the tier-slowdown stop's window, when it fired (a renew window that is not the earlier one names it). */
  slowdownWindow?: () => TierSlowdownStop | undefined;
}): Promise<{
  leaseSession: LeaseSession | undefined;
  resyncOpSeq: (() => Promise<void>) | undefined;
}> {
  let leaseSession: LeaseSession | undefined;
  let resyncSessionOpSeq: (() => Promise<void>) | undefined;
  if (a.lease !== undefined) {
    const leaseCfg = a.lease;
    const ttlSeconds = leaseCfg.ttlSeconds ?? MAX_TTL_SECONDS;
    // Checked BEFORE acquiring: a backend that cannot take the lease would otherwise leave a
    // just-acquired lease held (with no heartbeat and no release) until it lapsed, locking out
    // every other session on this container for the full ttl.
    leaseBindableOrThrow(a.backend);
    const lease = await acquireSessionLease({
      cfg: leaseCfg,
      // design §6: owner id = host:pid:runId — enough for a human reading a `held` refusal to
      // find the other session, and unique per run without a registry.
      owner: leaseCfg.owner ?? `${hostname()}:${process.pid}:${a.runId}`,
      ttlSeconds,
      quarantineStore: a.quarantineStore,
      resourceKey: a.resourceKey,
      nowIso: a.nowIso,
    });
    const session = new LeaseSession({
      client: leaseCfg.client,
      lease,
      safety: a.safety,
      ttlSeconds,
      timers: leaseCfg.timers ?? REAL_TIMERS,
      sleep: leaseCfg.sleep ?? defaultSleep,
      quarantineStore: a.quarantineStore,
      resourceKey: a.resourceKey,
      nowIso: a.nowIso,
      runId: a.runId,
      emit: a.emit,
      // R508 first chance: synchronous (bun:sqlite), so done before `noteLeaseLost` returns.
      // Never throws: the heartbeat and the dispatch paths call `noteLeaseLost` and must keep
      // failing closed. The session's `finally` (`invalidateLostBatch`) writes again.
      // R513: `markBatchLost` FIRST: each write is safe alone, and it is the one that makes every
      // resume reader refuse a verdict recorded after this point that nothing corrects.
      onLost: (batchIndex) => {
        try {
          const note = lostBatchNote(a.safety);
          a.store.markBatchLost(a.runId, batchIndex, note);
          a.store.invalidateBatch(a.runId, batchIndex, note);
          a.store.dropBaselineSnapshot(a.runId, batchIndex);
        } catch (err) {
          a.emit({
            type: "warning",
            code: "lease-loss-store-not-corrected",
            message: `[lethal] could not correct run ${a.runId} batch ${batchIndex} at the lease loss (${messageOf(err)}); the session's teardown tries again`,
          });
        }
      },
      // R1227: the same shape as `onLost`: synchronous, never throws, the teardown writes again.
      windowMark: () => ({ ...a.store.windowMark(a.runId), scoredSeq: a.scoredSeq() }),
      onDegraded: renewWindowWriter(a),
    });
    leaseSession = session;
    resyncSessionOpSeq = () => session.resyncOpSeq(a.backend);
    // Bind before anything can run: the backend fails loudly on a RunMutant with no lease bound,
    // and this is also the fail-loud point for a backend that cannot take one at all.
    bindLeaseToBackend(a.backend, lease);
    session.start();
  }
  return { leaseSession, resyncOpSeq: resyncSessionOpSeq };
}

/** C02-04: the session's latch-gated teardown, ending with the op-gated lease release. */
async function closeLeaseScope(a: {
  backend: ExecutionBackend;
  safety: SessionSafety;
  leaseSession: LeaseSession | undefined;
  emit: RunEmitter;
}): Promise<Error | undefined> {
  // Best-effort cleanup: deliberately swallow errors here (unlike the
  // retrying activation calls in scoreBatch and the covering loop) since
  // this only runs to leave every backend deactivated on exit, and a
  // failure here must not mask/replace whatever real error is already
  // propagating.
  a.emit({ type: "phase-entered", phase: "teardown" });
  const teardownStartedMs = monoNow();
  // After an unsafe latch, NO work-plane call — not even the deactivating ClearActive, which is
  // itself a mutating op on the stranded tier (spec §8). Only local teardown runs.
  if (!a.safety.isUnsafe) {
    await a.backend.activate(null).catch(() => {});
  } else {
    // local teardown only: close transports/children, never activate.
    await closeIfSupported(a.backend).catch(() => {});
  }
  // Layer 5C-B1 (design §6 step 5): stop the heartbeat and release the lease — op-gated, so a
  // tier with an unresolved operation marker is left held (and durably quarantined) rather than
  // handed to the next session. Last in the teardown so the backend's own deactivating
  // ClearActive (above) still runs under the lease it was taken with.
  if (a.leaseSession !== undefined) await a.leaseSession.finish();
  // R499: one bounded wait for control requests still in flight (a stop or readback a non-scored
  // last call left behind), so a refusal landing on one is taken below rather than lost. Never
  // throws, so it never skips the release above; after the release, the server's lease fence decides.
  await (
    a.backend as { drainControlRequests?: (ms: number) => Promise<void> }
  ).drainControlRequests?.(CONTROL_DRAIN_MS);
  a.emit({ type: "phase-left", phase: "teardown", elapsedMs: monoNow() - teardownStartedMs });
  // R-496: a redirect to an unfiltered extensions query that arrived after the last call returned
  // has no next call to throw it. R507: so has one a lease call met (taken after `finish()`, so a
  // refusal on its own calls is included). Handed back AFTER the cleanup above, for the caller to
  // throw: the FIRST, with every other one warned, never dropped.
  const refusals: Error[] = [];
  const leaseRefusal = a.leaseSession?.takeRefusal();
  if (leaseRefusal !== undefined) refusals.push(leaseRefusal);
  const late = (a.backend as { takeLateRefusal?: () => Error | undefined }).takeLateRefusal?.();
  if (late !== undefined) refusals.push(late);
  const [first, ...rest] = refusals;
  for (const other of rest) {
    a.emit({
      type: "warning",
      code: "lease-refusal-extra",
      message: `[lethal] another refused unfiltered extensions query: ${other.message}`,
    });
  }
  return first;
}

/**
 * R-496: throw the refusal `closeLeaseScope` handed back, unless the session is already failing:
 * then the earlier error stays and the refusal is logged (a warning line), never dropped silently.
 * R507: when the session was latched, the latch reason is logged first, so a reason that is NOT
 * the refusal (a quarantine, a lease loss) is never hidden behind it.
 */
function surfaceLateRefusal(
  late: Error | undefined,
  alreadyFailing: boolean,
  safety: SessionSafety,
  emit: RunEmitter,
): void {
  if (late === undefined) return;
  if (!alreadyFailing) {
    if (safety.isUnsafe) {
      emit({
        type: "warning",
        code: "session-latched",
        message: `[lethal] the session was latched: ${safety.reason ?? "unknown"}`,
      });
    }
    throw late;
  }
  emit({
    type: "warning",
    code: "late-refusal-while-failing",
    message: `[lethal] a refused unfiltered extensions query (on the lease path, or after the session's last call) while the session was already failing: ${late.message}`,
  });
}

/** R1227: the note a degraded window's verdicts carry, in the report and in the store. */
function degradedWindowNote(streak: number, seconds: number, since: string): string {
  return `${RENEW_UNANSWERED_REASON_PREFIX} the BC tier stopped answering lease renews (${streak} in a row, no answer for ${seconds} s since ${since}); this verdict was recorded after the window began and is dropped (R1227) — re-run it with --resume (restart the service tier first if it still does not answer)`;
}

/**
 * R1227: the run's degraded window could not be written to the store, so its rows may still be
 * carried by `--resume`. Conservative, like `LostBatchNotStoredError`.
 */
export class DegradedWindowNotStoredError extends Error {
  constructor(
    readonly runId: number,
    cause: unknown,
    note?: string,
  ) {
    super(
      `run ${runId}: its BC tier was degraded${note !== undefined ? ` (${note})` : ""}, and the stored verdicts from that window were NOT dropped (${messageOf(cause)}); do not --resume run ${runId}`,
      { cause },
    );
    this.name = "DegradedWindowNotStoredError";
  }
}

/**
 * R1227: the session's teardown writes the degraded window again (the second chance after
 * `onDegraded`), which rewrites a row recorded after the stop by the operation still in flight. A
 * failed write throws `DegradedWindowNotStoredError`; the errors it would replace are warned first.
 */
export function invalidateDegradedWindow(
  store: ResultsStore,
  runId: number,
  leaseSession: LeaseSession | undefined,
  emit: RunEmitter,
  late: Error | undefined,
  earlier: { readonly error: unknown } | undefined,
  slowdown?: TierSlowdownMonitor,
): void {
  const w = leaseSession?.degradedWindow;
  const s = slowdown?.stop;
  if (w === undefined && s === undefined) return;
  // PR-466: the renew window AND the slowdown window are both written; the store keeps the earlier one.
  let note: string | undefined;
  try {
    if (w !== undefined) {
      note = w.note;
      store.markDegradedWindow(runId, w.afterMutantId, w.afterSnapshotId, w.note);
    }
    if (s !== undefined) {
      note = tierSlowdownNote(s);
      store.markDegradedWindow(runId, s.afterMutantId, s.afterSnapshotId, note);
    }
  } catch (err) {
    if (earlier !== undefined) {
      emit({
        type: "warning",
        code: "degraded-window-error-replaced",
        message: `[lethal] ${messageOf(earlier.error)}`,
      });
    }
    if (late !== undefined) {
      emit({
        type: "warning",
        code: "degraded-window-error-replaced",
        message: `[lethal] ${late.message}`,
      });
    }
    throw new DegradedWindowNotStoredError(runId, err, note);
  }
}

/**
 * PR-466 (R1228): what the tier-slowdown stop does the moment it fires, synchronously, from the `record()` row loop.
 * It spends the budget (`stopForTierSlowdown`: no new mutant, the work in flight finishes; NOT a signal, so no
 * quarantine), writes the window at once (never throws: a failed write warns, the teardown writes again), then says it.
 * `renewWindow` is the lease session's own window, for the warning when that one is the earlier.
 */
export function onTierSlowdownStop(
  d: {
    readonly store: ResultsStore;
    readonly runId: number;
    readonly timeBudget: TimeBudget;
    readonly emit: RunEmitter;
    readonly renewWindow?: () => { readonly afterSeq: number } | undefined;
  },
  stop: TierSlowdownStop,
): void {
  d.timeBudget.stopForTierSlowdown(stop);
  const note = tierSlowdownNote(stop);
  let stored = { afterMutantId: stop.afterMutantId, afterSeq: stop.afterSeq };
  try {
    const w = d.store.markDegradedWindow(d.runId, stop.afterMutantId, stop.afterSnapshotId, note);
    if (w.afterMutantId < stop.afterMutantId) {
      stored = {
        afterMutantId: w.afterMutantId,
        afterSeq: d.renewWindow?.()?.afterSeq ?? stop.afterSeq,
      };
    }
  } catch (err) {
    d.emit({
      type: "warning",
      code: "degraded-window-store-not-corrected",
      message: `[lethal] could not drop run ${d.runId}'s verdicts after mutant row ${stop.afterMutantId} for the tier-slowdown window (${messageOf(err)}); the session's teardown tries again. Its note: ${note}`,
    });
  }
  d.emit({ type: "degraded-window", afterSeq: stop.afterSeq, reason: note });
  d.emit({
    type: "warning",
    code: "tier-slowdown-stop",
    message: tierSlowdownWarning(stop, stored),
  });
}

/**
 * PR-466 (r5): the SHADOW trigger, the default. It records the figures (an event that is NOT a warning, so no gate's
 * warning set moves, and one console line) and does NOTHING else: no budget stop, no window, no store write.
 */
export function onTierSlowdownShadow(
  emit: RunEmitter,
  line: (l: string) => void,
  stop: TierSlowdownStop,
): void {
  emit({
    type: "tier-slowdown-would-stop",
    atMs: stop.atMs,
    median: stop.median,
    rows: stop.rows,
    spanMs: stop.spanMs,
    psi: stop.psi,
    load1: stop.load1,
    onsetMutantId: stop.afterMutantId + 1,
    onsetSeq: stop.afterSeq + 1,
    ...(stop.droppedSuspended !== undefined ? { droppedSuspended: stop.droppedSuspended } : {}),
    ...(stop.droppedSleepUnknown !== undefined
      ? { droppedSleepUnknown: stop.droppedSleepUnknown }
      : {}),
  });
  line(tierSlowdownWouldStopLine(stop));
}

/**
 * R1014: does the spent budget cut a mutant's walk between two covering steps (the mutant is then dropped unrecorded)?
 * Not for the memory guard's stop, nor PR-250's churn stop, nor PR-466's tier-slowdown stop unless a real signal came
 * too: those kill nothing, so the walk in flight finishes (and a slowdown's rows land inside its window).
 */
export function budgetCutsWalk(b: TimeBudget | undefined): boolean {
  return (
    b?.exhausted === true &&
    b.memory === undefined &&
    (b.churn === undefined || b.signalled) &&
    (b.slowdown === undefined || b.signalled)
  );
}

/**
 * PR-466 (R1228): one stored test row, offered to the monitor. Only a PASSING row that carries a mutant code and an
 * own duration counts: failed, timed-out and unmutated confirmation rows (no mutant code) never feed the window.
 * The caller records the row first, so a mutant's rows reach the monitor contiguously, in recording order.
 * Review S1: in SHADOW mode (the default) an error in the monitor, its store reads or its trigger is caught and
 * counted (`noteShadowError`), never rethrown, so the default mode cannot fail a session. The opt-in stop rethrows.
 */
export function feedTierSlowdown(
  monitor: TierSlowdownMonitor | undefined,
  t: {
    readonly mutantCode: string | null;
    readonly outcome: string;
    readonly ownDurationMs?: number;
    readonly ref: TestMethodRef;
    /** PR-589 (R1293): when the row's call returned (wall clock); the monitor judges its own window from it. */
    readonly endWallMs?: number;
  },
  batchIndex: number,
  mutantRowId: number,
): void {
  if (monitor === undefined || t.mutantCode === null || t.outcome !== "pass") return;
  if (t.ownDurationMs === undefined) return;
  const row = {
    codeunitId: t.ref.codeunitId,
    method: t.ref.method,
    batchIndex,
    ownMs: t.ownDurationMs,
    ...(t.endWallMs !== undefined ? { endWallMs: t.endWallMs } : {}),
  };
  if (monitor.stopMode) {
    monitor.feed(row, mutantRowId);
    return;
  }
  try {
    monitor.feed(row, mutantRowId);
  } catch (e) {
    monitor.noteShadowError(e);
  }
}

/** PR-466: the `time-budget-reached` field a slowdown stop adds (nothing when none fired). */
function slowdownFields(b: TimeBudget): {
  readonly stoppedByTierSlowdown?: {
    readonly median: number;
    readonly rows: number;
    readonly spanMs: number;
    readonly psi: number;
    readonly afterMutantId: number;
    readonly afterSeq: number;
    readonly droppedSuspended?: number;
    readonly droppedSleepUnknown?: number;
  };
} {
  const s = b.slowdown;
  return s === undefined
    ? {}
    : {
        stoppedByTierSlowdown: {
          median: s.median,
          rows: s.rows,
          spanMs: s.spanMs,
          psi: s.psi,
          afterMutantId: s.afterMutantId,
          afterSeq: s.afterSeq,
          // PR-589 (R1293): the readings the suspend log left out before the stop.
          ...(s.droppedSuspended !== undefined ? { droppedSuspended: s.droppedSuspended } : {}),
          ...(s.droppedSleepUnknown !== undefined
            ? { droppedSleepUnknown: s.droppedSleepUnknown }
            : {}),
        },
      };
}

/** The note a lease-lost batch's verdicts carry, in the report and in the store. */
function lostBatchNote(safety: SessionSafety): string {
  return `lease-lost: this batch's artifact was deployed under a lease this session could no longer prove it held (${safety.reason ?? "unknown"}) — verdicts discarded (design §6)`;
}

/**
 * R1079: a line filter (`--lines`, `--changed-since`) kept no deployable mutation site. A refusal,
 * not a failure: `lethal run` exits `NO_MUTABLE_LINES_EXIT_CODE` for it so a CI can pass a pull
 * request that changes no mutable line. Extends `Error` directly, like every typed error here.
 */
export class NoMutableLinesError extends Error {}

/** PR-472: `--no-kill-ledger` on a backend that is not bcdev. Extends `Error` directly. */
export class KillLedgerFlagBackendError extends Error {
  constructor(backendKind: string) {
    super(
      `kill-ledger-flag-backend: --no-kill-ledger is for the bcdev backend only (R1174's re-walk exists only there); this run's backend is ${backendKind}. Drop the flag.`,
    );
    this.name = "KillLedgerFlagBackendError";
  }
}

/**
 * R508: the lease was lost, and writing the lost batch's correction to the store failed, so its
 * stored verdicts may still be carried by `--resume`. Conservative: `onLost` may already have
 * written, but this write cannot prove it.
 */
export class LostBatchNotStoredError extends Error {
  constructor(
    readonly runId: number,
    readonly batchIndex: number,
    cause: unknown,
  ) {
    super(
      `run ${runId} batch ${batchIndex}: the lease was lost, and the stored verdicts were NOT corrected (${messageOf(cause)}); do not --resume run ${runId}`,
      { cause },
    );
    this.name = "LostBatchNotStoredError";
  }
}

/**
 * The teardown's store corrections: the lost batch (R508), then the degraded window (R1227). Both
 * always run. When both fail, the lost-batch error is thrown and the window's is warned
 * (`degraded-window-error-replaced`), never silently dropped.
 */
export function correctStoreAtEnd(
  store: ResultsStore,
  runId: number,
  leaseSession: LeaseSession | undefined,
  safety: SessionSafety,
  emit: RunEmitter,
  late: Error | undefined,
  earlier: { readonly error: unknown } | undefined,
  slowdown?: TierSlowdownMonitor,
): void {
  let lostFailure: { readonly error: unknown } | undefined;
  try {
    invalidateLostBatch(store, runId, leaseSession, safety, emit, late, earlier);
  } catch (err) {
    lostFailure = { error: err };
  }
  try {
    invalidateDegradedWindow(store, runId, leaseSession, emit, late, earlier, slowdown);
  } catch (err) {
    if (lostFailure === undefined) throw err;
    emit({
      type: "warning",
      code: "degraded-window-error-replaced",
      message: `[lethal] ${messageOf(err)}`,
    });
  }
  if (lostFailure !== undefined) throw lostFailure.error;
}

/**
 * C02-04 + R508: design section 6's invalidation of the batch a lost lease was measured under —
 * the event for the report, then the durable store write (the second chance after `onLost`, for a
 * verdict recorded after the loss note). The event goes first so a failing write cannot hide it.
 * A failed write throws `LostBatchNotStoredError`; the errors it would replace (`late`, the
 * teardown's late refusal, and `earlier`, the error the session was already failing with) are
 * warned first so neither is lost.
 */
function invalidateLostBatch(
  store: ResultsStore,
  runId: number,
  leaseSession: LeaseSession | undefined,
  safety: SessionSafety,
  emit: RunEmitter,
  late: Error | undefined,
  earlier: { readonly error: unknown } | undefined,
): void {
  const lost = leaseSession?.lostBatchIndex;
  if (lost === undefined) return;
  const note = lostBatchNote(safety);
  emit({ type: "batch-invalidated", batchIndex: lost, reason: note });
  try {
    store.markBatchLost(runId, lost, note); // R513: a second chance if `onLost`'s insert failed
    store.invalidateBatch(runId, lost, note);
    store.dropBaselineSnapshot(runId, lost);
  } catch (err) {
    if (earlier !== undefined) {
      emit({
        type: "warning",
        code: "lost-batch-error-replaced",
        message: `[lethal] ${messageOf(earlier.error)}`,
      });
    }
    if (late !== undefined) {
      emit({
        type: "warning",
        code: "lost-batch-error-replaced",
        message: `[lethal] ${late.message}`,
      });
    }
    throw new LostBatchNotStoredError(runId, lost, err);
  }
}

const REFUSAL_FOUND: Record<BeginPublishRefusal, string> = {
  "owned-released": "The ownership probe found the lease still ours, and the session releases it",
  "owned-kept-under-marker":
    "The ownership probe found the lease still ours but an operation marker set, so the session keeps the lease (see lease-kept-under-marker)",
  lost: "The ownership probe found the lease lost, or could not prove it held, so nothing is released",
};

/**
 * R232: a hook that publishes through the lease's publication fence, with one set of rules for
 * both callers (runSession's `afterLeaseAcquired`, runNamedMutants' `inLease`). A failure the
 * server answered and refused (`isConfirmedTerminalPublishFailure`) was tombstoned by the fence,
 * so it propagates and the caller's `finally` releases the lease. Any other failure cannot prove
 * the publish stopped: the session latches, the fence has left its marker set, and `finish()` then
 * keeps the lease. A refused EndPublish (lease loss) or an unreconciled lost ack latches without
 * throwing, so the latch is checked once `run` returns, before any server-side work follows.
 */
async function runLeaseHook(a: {
  run: () => Promise<unknown>;
  safety: SessionSafety;
  emit: RunEmitter;
  /** The `assertSafe` label. */
  who: string;
  /** How the uncertain-failure reason names the hook. */
  what: string;
}): Promise<void> {
  try {
    await a.run();
    a.safety.assertSafe(a.who);
  } catch (err) {
    if (err instanceof SessionUnsafeError) throw err;
    if (err instanceof LeaseUnavailableError && err.beginPublishRefusal !== undefined) {
      // R362: a refused BeginPublish is a parsed answer, the server never began. The fence already
      // latched (R249); say what its probe found instead of "no proof the server stopped".
      a.emit({
        type: "warning",
        code: "after-lease-acquired-refused",
        message: `[lethal] ${a.what}: the server refused to begin the publish, so nothing was applied. ${REFUSAL_FOUND[err.beginPublishRefusal]}: ${messageOf(err)}`,
      });
    } else if (!isConfirmedTerminalPublishFailure(err)) {
      const reason = `${a.what} failed with no proof that the server stopped, so the session is latched and the lease is kept unless the server shows no operation in progress: ${messageOf(err)}`;
      a.safety.latchUnsafe(reason);
      a.emit({
        type: "warning",
        code: "after-lease-acquired-uncertain",
        message: `[lethal] ${reason}`,
      });
    }
    throw err;
  }
}

/**
 * R-236c: the synthetic `skip` for a test with a reachable call that may open a TestPage, or
 * `undefined` when the test is not refused. Shared by a fresh baseline and a reused one, so a
 * `--resume` cannot bring back as green a test this session refuses.
 */
function testPageRefusedVerdict(scope: BatchScope, ref: TestMethodRef): TestVerdict | undefined {
  const reason = scope.testPageRefused?.get(testKeyOf(ref));
  return reason === undefined
    ? undefined
    : { ref, outcome: "skip", durationMs: 0, failureMessage: testPageNotRunMessage(reason) };
}

/**
 * One unmutated run of `ref` (no mutant active), recorded as a baseline row, with the lease and
 * in-flight rules a baseline run needs. `stop: true` means the session can do nothing more: the
 * lease answer was handled or the run was quarantined in flight, and `verdict` is not a result.
 * Shared by `scoreBatch`'s baseline and C02-06's second unmutated run (decision 11).
 * PR-583 (R1292): `record = false` is the `--bcdev-warm-up` throwaway: the same call, timeout and R-236c, lease and
 * in-flight rules, but no baseline row is written.
 */
async function dispatchUnmutated(
  scope: BatchScope,
  ref: TestMethodRef,
  record = true,
): Promise<{ readonly verdict: TestVerdict; readonly stop: boolean }> {
  const {
    backend,
    caps,
    safety,
    leaseSession,
    quarantineStore,
    resourceKey,
    nowIso,
    store,
    runId,
  } = scope;
  // R-236c: a test with a reachable call that may open a TestPage is never sent. Its verdict is a
  // synthetic `skip` carrying the reason, recorded like any baseline row, so the report names it and
  // nothing downstream mistakes it for an answer from BC.
  const refused = testPageRefusedVerdict(scope, ref);
  if (refused !== undefined) {
    if (record) store.recordTestResult(runId, null, null, ref, "skip", 0, refused.failureMessage);
    return { verdict: refused, stop: false };
  }
  const v = ownStopAsTimeout(
    await runOnce(
      backend,
      safety,
      ref,
      {
        coverage: caps.coverage,
        timeoutMs: scope.baselineTimeoutMs,
      },
      scope.resyncOpSeq,
      scope.emit,
    ),
  );
  // Baseline test results are not tied to any mutant: mutant_row_id stays NULL. R206: the
  // session id rides along as data (the store's liveness check counts baseline rows too).
  if (record)
    store.recordTestResult(
      runId,
      null,
      null,
      ref,
      v.outcome,
      v.durationMs,
      v.failureMessage,
      undefined,
      v.sessionId,
      v.measuredDurationMs,
    );
  // Layer 5C-B1 (design §5/§6/§8): a lease answer must be classified BEFORE the generic
  // `requiresUnsafeLatch` quarantine below, which would otherwise record a durable tier
  // quarantine for a lease loss that leaves the container perfectly healthy, and would
  // treat a same-attempt duplicate claim as a loss.
  const baselineLease = classifyLeaseVerdict(v);
  if (baselineLease !== "none") {
    await handleBaselineLeaseOutcome({
      kind: baselineLease,
      safety,
      leaseSession,
      ref,
      verdict: v,
    });
    return { verdict: v, stop: true };
  }
  if (v.operation !== undefined && requiresUnsafeLatch(v.operation)) {
    // The server may still be executing this baseline test. Latch unsafe, record a
    // durable tier quarantine, and stop collecting baseline results: no further
    // work-plane call (spec §8, §12). A stranded baseline test leaves nothing safe to
    // do with `greenTests`/mutant scheduling either way, so there's nothing left but to
    // stop (the caller checks `safety.isUnsafe`, same as the post-batch guard).
    await quarantineInFlight({
      safety,
      quarantineStore,
      resourceKey,
      nowIso,
      detail: `${record ? "baseline test" : "--bcdev-warm-up test (not counted)"} in-flight-unknown running ${ref.method}: ${v.failureMessage ?? "no failure message"}${tombstoneSentence(v.stopState)}`,
    });
    return { verdict: v, stop: true };
  }
  return { verdict: v, stop: false };
}

/**
 * R658: OUR stop's two clean endings of an UNMUTATED run, read as the `timeout` they are: R204's
 * `stopped-after-completion` (BC's 408 came, but the method had recorded its completion) and
 * R203's `op-stopped` (the session finished and phase 3 refused an op our stop had tombstoned).
 * Either way the op is over and the server is clean. `operation` and `leaseInvalidReason` are
 * DROPPED (D3), or `classifyLeaseVerdict`/`requiresUnsafeLatch` would still read a lease loss or
 * a strand. Only with a `stopState`: without one, no stop of ours was sent and nothing is ours.
 * BC's own 408 (`outcome: "timeout"` with a `stopState`) needs no mapping.
 */
function ownStopAsTimeout(v: TestVerdict): TestVerdict {
  if (v.stopState === undefined) return v;
  if (v.stopRefusal !== "stopped-after-completion" && v.leaseInvalidReason !== "op-stopped") {
    return v;
  }
  const { operation: _operation, leaseInvalidReason: _reason, ...kept } = v;
  return { ...kept, outcome: "timeout" };
}

/** R658: an unmutated run that ran past its budget and that OUR stop ended. */
function stoppedByUs(v: TestVerdict): boolean {
  return v.outcome === "timeout" && v.stopState !== undefined;
}

/**
 * R658 (M7): a stop LethAL sent that BC never answered with its 408. A `confirmed` stop
 * tombstoned the op (an `unknown` one may have), so the control-app lease reads clean to the next
 * session while the AL session may still run. Empty when no stop was sent or it was refused.
 */
function tombstoneSentence(s: StopState | undefined): string {
  if (s !== "confirmed" && s !== "unknown") return "";
  const did = s === "confirmed" ? "was confirmed and tombstoned" : "may have tombstoned";
  return `. LethAL's stop ${did} the op, but BC never sent its 408; the control-app lease will read clean and must not be trusted until an NST restart (R658)`;
}

/**
 * C02-04: one batch's baseline, its stale-test-app refusal, the covering loop and the design
 * section G attestation gate, in exactly the order `runSession` ran them inline. Which mutants
 * run against which tests is the caller's `select`; this function does not choose.
 */
/** R192/R462: the per-batch test-app read, by `testAppHashFor`'s rule over the backend's package
 *  read. The request identity is read ONCE, so a re-read at a refusal asks for the same app even if
 *  the local app.json changed meanwhile. */
async function batchTestAppReader(
  backend: ExecutionBackend,
  testDir: string,
  /** R389: the session's closed-world answer, bound into the hash as the run's identity is. */
  closedWorld: ClosedWorld,
): Promise<() => Promise<BatchTestAppRead>> {
  const packageReader = backend.fetchPublishedAppPackage;
  const manifest = packageReader === undefined ? undefined : await readTestAppManifest(testDir);
  return async () => {
    const h = await testAppReadFor(
      packageReader === undefined
        ? undefined
        : async () =>
            manifest === undefined
              ? undefined
              : packageReader.call(backend, { publisher: manifest.publisher, name: manifest.name }),
      testDir,
    );
    // R389: a snapshot taken under another guard answer is never reused. R630: a failed read
    // passes through as itself, so the refusal it leads to can name its cause.
    // PR-476: the tag goes on BOTH values of a read, or on neither.
    return h === undefined || "unread" in h
      ? h
      : {
          identity: guardedTestAppHash(h.identity, closedWorld),
          bytesHash: guardedTestAppHash(h.bytesHash, closedWorld),
        };
  };
}

/** PR-476: a batch's test-app read: both values (c2 identity, bytes hash), a failed read, or unknown. */
type BatchTestAppRead = TestAppRead | PackageUnread | undefined;

/** R630: a test-app read as the hash it gives, or `undefined` (failed or unknown). Every use as a
 *  hash goes through this ONCE per site, so a failed read is never compared or reused as one.
 *  PR-476: `hashOf` is the string-only form (`testAppHashFor`); `identityOf` is a read's cross-session
 *  identity and `bytesOf` its within-session republish signal (`hashPackage`). */
const hashOf = (r: string | PackageUnread | undefined): string | undefined =>
  typeof r === "string" ? r : undefined;
const identityOf = (r: BatchTestAppRead): string | undefined =>
  r === undefined || "unread" in r ? undefined : r.identity;
const bytesOf = (r: BatchTestAppRead): string | undefined =>
  r === undefined || "unread" in r ? undefined : r.bytesHash;
const unreadOf = (r: BatchTestAppRead): string | undefined =>
  r !== undefined && "unread" in r ? r.unread : undefined;

/**
 * R495: a session that PROVED its test app (`proven`) and reads a different one (`now`) at a batch
 * clears its run's identity and flag, so no later session borrows from it, then throws before the
 * batch records anything. A failed read (`undefined`) is treated the same (sol, final review): it
 * cannot show the proven app still runs, and carrying, skipping or recording under the proof would
 * rest on that. A session with nothing proven has nothing to lend or borrow. The read runs at the
 * top of each batch (and again before its baseline), so a republish during a batch's mutant loop is
 * caught at the next one, and an install-only change is not caught.
 */
function assertNoTestAppDrift(
  store: ResultsStore,
  runId: number,
  /** PR-476: the proven `bytesHash` (`hashPackage`), never the c2 identity: within one session only a
   *  moved `hashPackage` shows that something was PUBLISHED meanwhile. */
  proven: string | undefined,
  read: BatchTestAppRead,
  batchIdx: number,
): void {
  const now = bytesOf(read);
  if (proven === undefined || now === proven) return;
  store.setRunTestAppHash(runId, null, false, null);
  throw new TestAppDriftedError(proven, now, batchIdx, unreadOf(read));
}

/**
 * R896: `isolation: "auto"`, once per session, inside the baseline bracket of the first batch whose
 * baseline ran live. Every candidate codeunit (`isolationCandidates`) goes to `method`, its tests are
 * run again, and it keeps `method` only if that passed strictly more of them. A switched codeunit's
 * `method` rows replace its `test` rows in `baseline` (the `test` rows stay in the store). The
 * backend's refusal notes are re-made from the chosen rows (review 4). The choice is stored on the
 * run, compared with a resumed run's first (review 3), then reported.
 */
async function chooseIsolationAuto(
  scope: BatchScope,
  batchIdx: number,
  baseline: Array<{ ref: TestMethodRef; verdict: TestVerdict }>,
  resumedRunId: number | undefined,
  mutantCount: number,
): Promise<void> {
  const { backend, store, runId, emit } = scope;
  const choose = (cu: number, mode: "test" | "method"): void => {
    if (backend.chooseIsolation === undefined) {
      throw new Error(`isolation "auto" on a backend with no chooseIsolation (R896)`);
    }
    backend.chooseIsolation(cu, mode);
  };
  const allCandidates = isolationCandidates(baseline);
  // R956: a codeunit with 0 green under `test` stays there, with no per-test baseline.
  const zeroGreen = new Set(
    allCandidates.filter((cu) => isZeroGreen(baseline.filter((b) => b.ref.codeunitId === cu))),
  );
  const candidates = allCandidates.filter((cu) => !zeroGreen.has(cu));
  for (const cu of candidates) choose(cu, "method");
  const methodVerdicts = new Map<string, TestVerdict>();
  for (const b of baseline) {
    if (!candidates.includes(b.ref.codeunitId)) continue;
    // R955: out of budget mid re-baseline: every candidate goes back to `test`, no choice is made,
    // and the stop is recorded as one in the auto re-baseline; `scoreBatch` then scores nothing.
    if (scope.timeBudget?.exhausted === true) {
      scope.timeBudget.reach(mutantCount, batchIdx + 1, {
        testsRun: baseline.length,
        testsTotal: baseline.length,
        inAutoRebaseline: true,
      });
      for (const cu of candidates) choose(cu, "test");
      return;
    }
    const { verdict, stop } = await dispatchUnmutated(scope, b.ref);
    // R955: a call a stop signal ended may be a killed al-runner, not a result: dropped, so it never
    // feeds the choice.
    if (scope.timeBudget?.signalled === true) {
      scope.timeBudget.reach(mutantCount, batchIdx + 1, {
        testsRun: baseline.length,
        testsTotal: baseline.length,
        inAutoRebaseline: true,
      });
      for (const cu of candidates) choose(cu, "test");
      return;
    }
    if (stop) {
      // The session stops (`safety`); nothing is chosen, stored or reported. Build review 3: every
      // candidate goes back to `test`, so the backend matches the `test` rows `baseline` holds.
      for (const cu of candidates) choose(cu, "test");
      return;
    }
    methodVerdicts.set(testKeyOf(b.ref), verdict);
  }
  const rows: IsolationChoiceRow[] = [];
  const choice: Record<string, "test" | "method"> = {};
  for (const cu of allCandidates) {
    const testRows = baseline.filter((b) => b.ref.codeunitId === cu);
    if (zeroGreen.has(cu)) {
      backend.noteReusedBaseline?.(testRows);
      choice[String(cu)] = "test";
      rows.push(zeroGreenIsolationRow(testRows));
      continue;
    }
    const methodRows = testRows.map((b) => {
      const verdict = methodVerdicts.get(testKeyOf(b.ref));
      if (verdict === undefined)
        throw new Error(`R896: no method row for ${qualifiedTestName(b.ref)}`);
      return { ref: b.ref, verdict };
    });
    const row = chooseCodeunitIsolation(testRows, methodRows);
    choose(cu, row.chosen);
    if (row.chosen === "method") {
      for (const [i, b] of baseline.entries()) {
        const verdict = methodVerdicts.get(testKeyOf(b.ref));
        if (b.ref.codeunitId === cu && verdict !== undefined) baseline[i] = { ref: b.ref, verdict };
      }
    }
    backend.noteReusedBaseline?.(row.chosen === "method" ? methodRows : testRows);
    choice[String(cu)] = row.chosen;
    rows.push(row);
  }
  if (resumedRunId !== undefined) {
    const was = store.runIsolationChoice(resumedRunId);
    // A run that never chose ran no baseline, so none of its verdicts depends on a mode.
    if (was !== null) {
      const before = methodCodeunits(was);
      const now = methodCodeunits(choice);
      if (before.join(",") !== now.join(",")) {
        throw new IsolationChoiceChangedError(resumedRunId, before, now);
      }
    }
  }
  store.setRunIsolationChoice(runId, choice);
  emit({ type: "baseline-isolation-chosen", batchIndex: batchIdx, codeunits: rows });
}

async function scoreBatch(scope: BatchScope, input: ScoreBatchInput): Promise<ScoreBatchResult> {
  // PR-479 round 3b: a bcdev-client run scores through whole-codeunit client ops; nothing below runs for it.
  if (isBcdevClient(scope.caps.kind)) return scoreClientBatch(scope, input);
  const {
    backend,
    caps,
    safety,
    leaseSession,
    quarantineStore,
    resourceKey,
    nowIso,
    store,
    runId,
    emit,
    outcomes,
    killLedger,
    testCosts,
    sessionReuse,
    groupRuns,
  } = scope;
  const batchIdx = input.batchIndex;
  const tests = input.tests;
  // 4. baseline
  emit({
    type: "phase-entered",
    phase: "baseline",
    testCount: tests.length,
    batchIndex: batchIdx,
  });
  const baselineStartedMs = monoNow();
  const baseline: Array<{ ref: TestMethodRef; verdict: TestVerdict }> = [];
  // R192 (second half): on `--resume`, a prior run's COMPLETED baseline for this exact
  // instrumented source against this exact test app stands in for re-running it. Both hashes
  // are computed up front, once, so that a run whose baseline IS measured can record it under
  // the same key for the next resume. The test-app hash is the published package where the
  // backend can read it, else the test source tree; `undefined` means never reuse.
  // C02-04: all of it only with `input.snapshot`; without one the baseline always runs and
  // nothing is recorded.
  let snapshotKey:
    | {
        readonly batchHash: string;
        /** The c2 identity: the snapshot key. */
        readonly testAppHash: string | undefined;
        /** PR-476: the first read's `hashPackage` form, for the within-session re-read compare. */
        readonly beforeBytes: string | undefined;
      }
    | undefined;
  let reused: BaselineSnapshot | undefined;
  // R462: read again at a stale-test-app refusal, to tell "changed mid-baseline" from "older".
  let hashTestApp: (() => Promise<BatchTestAppRead>) | undefined;
  // R630: why the read before the baseline failed, for the refusal below.
  let firstUnread: string | undefined;
  // R272: the tests whose baseline ran IN THIS SESSION. Only their durations reach the report: a
  // reused snapshot's (R192) may predate R272, and so be al-runner `--server`'s shared suite time.
  const ranHere = new Set<TestMethodRef>();
  // R635 §4 (Q1): the baseline bracket, from the null activation through the baseline loop (also
  // when a reused snapshot leaves the loop over []). The only null activation inside it.
  backend.baselinePhase?.(true);
  // PR-297: true only when the baseline loop ran to its end (every test has a verdict); a throw or a stop leaves it false.
  let baselineCompleted = false;
  try {
    await activateOnce(backend, safety, null);
    if (input.snapshot !== undefined) {
      const {
        batchDir,
        testDir,
        allowReuse,
        closedWorld,
        provenTestApp,
        serverGeneration,
        sessionBuild,
        resumedRunId,
      } = input.snapshot;
      const batchHash = await hashAlTree(batchDir);
      hashTestApp = await batchTestAppReader(backend, testDir, closedWorld);
      const read = await hashTestApp();
      // R495: before `select` carries anything or a snapshot is reused.
      assertNoTestAppDrift(store, runId, provenTestApp?.bytesHash, read, batchIdx);
      const testAppHash = identityOf(read);
      const testAppBytes = bytesOf(read);
      firstUnread = unreadOf(read);
      // R492 (sol run 001), R495 for every session: the test app that runs is the PROVEN one; a read
      // here that differs from it (or a session with nothing proven) reuses nothing.
      // R496: and the snapshot's run must have recorded the same dependency fingerprint.
      const runsWhatWasRead = provenTestApp !== undefined && testAppHash === provenTestApp.hash;
      const reusable =
        allowReuse && testAppHash !== undefined && runsWhatWasRead
          ? store.findBaselineSnapshot(
              batchHash,
              testAppHash,
              provenTestApp.deps,
              caps.coverage,
              serverGeneration,
              caps.kind, // PR-479: a bcdev-client baseline is never lent to another backend, nor the other way
              // PR-559 (review S1): with a generation, only a snapshot recorded on the same build and control version.
              serverGeneration !== undefined ? (sessionBuild ?? {}) : undefined,
            )
          : null;
      reused = snapshotApplies(reusable, batchHash, testAppHash) ? reusable : undefined;
      // R619: the one lend decision (`runMayLend`), on the snapshot's OWN run, since
      // `findBaselineSnapshot` can lend one from ANY run. Step 1 (R586): it selects by hash and
      // coverage mode, not by backend, and v3 records coverage mode "al-runner" (as the retired
      // .NET al-runner did, R654). A refused snapshot is not reused, and this batch re-runs its
      // baseline.
      if (reused !== undefined) {
        const snap = reused;
        const snapshotRun = store.getRun(snap.runId);
        // Ruling (b): `findBaselineSnapshot` returns only a snapshot whose run row exists.
        if (snapshotRun === null) {
          throw new Error(
            `run ${snap.runId}'s batch ${snap.batchIndex} baseline snapshot names run ${snap.runId}, which this database does not hold (R619)`,
          );
        }
        const refused = store.runMayLend(snapshotRun, input.snapshot.lendingSession, {
          site: "snapshot",
        });
        if (refused !== undefined) {
          const notReused = `run ${snap.runId}'s batch ${snap.batchIndex} baseline snapshot`;
          switch (refused.step) {
            case "backend-build":
              emit({
                type: "warning",
                code: "snapshot-backend-build-changed",
                message: `[lethal] ${notReused} is not reused: ${refused.why}. Batch ${batchIdx}'s baseline is re-run.`,
              });
              break;
            case "site":
              throw new Error(
                `${notReused}: refused by a site check this site does not pass (R619)`,
              );
          }
          reused = undefined;
        }
      }
      // R1131: a bcdev snapshot is reused only on an equal start WorkDate. A snapshot without one (stored
      // before control app 1.0.0.28) is never reused; this batch's baseline runs again.
      if (reused !== undefined && backend.refuseReusedBaselineDate !== undefined) {
        const why = backend.refuseReusedBaselineDate(reused.workDate);
        if (why !== undefined) {
          emit({
            type: "warning",
            code: "resume-baseline-not-reused",
            message: `[lethal] resume-baseline-not-reused: run ${reused.runId}'s batch ${reused.batchIndex} baseline is not reused, because ${why}; batch ${batchIdx}'s baseline runs again (R1131).`,
          });
          reused = undefined;
        }
      }
      // R-236c: a snapshot is found by its two hashes from ANY run of this identity scheme (R318), so
      // it can come from a run with a wider --tests-only. The TestPage scan read only this session's
      // tests, so a saved row for any other test is DROPPED: it must not come back green and be
      // sent. A snapshot missing one of this session's tests is not reused at all, since that test
      // would then never be measured.
      if (reused !== undefined) {
        const inScope = new Set(tests.map(testKeyOf));
        const kept = reused.baseline.filter((b) => inScope.has(testKeyOf(b.ref)));
        const have = new Set(kept.map((b) => testKeyOf(b.ref))).size;
        if (have === inScope.size) {
          reused = { ...reused, baseline: kept };
        } else {
          // PR-47: the drop was silent. Named now; the decision is unchanged.
          emit({
            type: "warning",
            code: "resume-baseline-not-reused",
            message: `[lethal] resume-baseline-not-reused: the stored baseline (run ${reused.runId} batch ${reused.batchIndex}) lacks ${inScope.size - have} of this session's ${inScope.size} tests, so batch ${batchIdx}'s baseline runs again (R-236c).`,
          });
          reused = undefined;
        }
      }
      // PR-47: warn only when the RESUMED run stored this batch's baseline for another tree. Any
      // other miss (coverage mode, server generation, dependencies, a batch never stored) is
      // silent. (A test app that differs from the proven one is R492's own report.)
      if (allowReuse && runsWhatWasRead && reusable === null && resumedRunId !== undefined) {
        const stored = store.snapshotBatchHash(resumedRunId, batchIdx);
        if (stored !== null && stored.batchHash !== batchHash) {
          // PR-66: the resumed run may have reused an earlier run's snapshot and stored none.
          const reuse =
            stored.runId === resumedRunId ? "" : `; resumed run ${resumedRunId} reused it`;
          emit({
            type: "warning",
            code: "resume-baseline-not-reused",
            message: `[lethal] resume-baseline-not-reused: run ${stored.runId} stored batch ${batchIdx}'s baseline for another instrumented tree (the emitted AL changed)${reuse}; batch ${batchIdx}'s baseline runs again.`,
          });
        }
      }
      snapshotKey = { batchHash, testAppHash, beforeBytes: testAppBytes };
      // PR-21 (L5): a backend that needs its own baseline state (serve-entries, R1008) reuses a
      // snapshot only after re-checking it on its daemon; any reason not to falls back to the
      // baseline as today, by name (docs/superpowers/specs/2026-11-15-pr21-l5-baseline-reuse.md).
      if (
        reused !== undefined &&
        backend.resumeRunsBaseline === true &&
        backend.recheckReusedBaseline !== undefined
      ) {
        const storedCoverage = new Map(
          reused.baseline.map((b) => [
            `codeunit${b.ref.codeunitId}.${b.ref.method}`.toLowerCase(),
            JSON.stringify(b.verdict.coverage ?? null),
          ]),
        );
        const why = await backend.recheckReusedBaseline(
          reused.backendState,
          storedCoverage,
          scope.baselineTimeoutMs,
        );
        if (why !== undefined) {
          emit({
            type: "warning",
            code: "resume-baseline-not-reused",
            message: `[lethal] resume-baseline-not-reused: run ${reused.runId}'s batch ${reused.batchIndex} baseline is not reused, because ${why}; batch ${batchIdx}'s baseline runs again (PR-21). The stored run may itself be the odd one: this run's baseline is stored, and the next --resume compares against it.`,
          });
          reused = undefined;
        }
      }
      if (reused !== undefined) {
        // PR-66: remember which snapshot this batch ran on, for a later resume's tree-changed warning.
        store.recordSnapshotReuse(runId, batchIdx, reused.runId, reused.batchIndex);
        emit({
          type: "warning",
          code: "resume-baseline-reused",
          message: `[lethal] --resume: batch ${batchIdx}'s baseline was not re-run. Its instrumented source and the published test app hash the same as run ${reused.runId}'s batch ${reused.batchIndex}, so that run's ${reused.baseline.length} baseline verdict(s), coverage and durations are reused (R192). ${backend.recheckReusedBaseline !== undefined && backend.resumeRunsBaseline === true ? "Re-checked on this session's daemon: every test's outcome, and three codeunits' coverage (PR-21); a test that flips only sometimes can pass that check." : "Not re-checked: the environment's DATA, which a re-run baseline would have observed; a test that has gone red since is not detected here."} A timeout is confirmed unmutated, with R53's 2x margin, before it is scored (R514).`,
        });
        for (const saved of reused.baseline) {
          // R-236c: the scan outranks the snapshot. A refused test's stored verdict (a pass from a
          // hub-mode run before R-236c, or BC's own refusal) is replaced by the refused skip, and
          // its stored coverage is dropped with it, so it can never enter a covering set.
          const refused = testPageRefusedVerdict(scope, saved.ref);
          const b = refused !== undefined ? { ref: saved.ref, verdict: refused } : saved;
          baseline.push(b);
          store.recordTestResult(
            runId,
            null,
            null,
            b.ref,
            b.verdict.outcome,
            b.verdict.durationMs,
            b.verdict.failureMessage,
            undefined,
            b.verdict.sessionId,
            b.verdict.measuredDurationMs,
          );
        }
        // R678: the reused verdicts stand in for this batch's baseline calls, so the backend
        // records from them what a baseline call would have (v3: its refused tests).
        backend.noteReusedBaseline?.(baseline);
      }
    }
    // PR-583 (R1292): `--bcdev-warm-up`, once per baseline that runs live (no reused snapshot), before its first test,
    // so a cold server's first-touch load cannot time out a counted test. No row; its outcome is logged and listed in
    // the report and read by nothing that scores. A lease loss or an in-flight-unknown answer stops the session exactly
    // as it would for the first baseline test, and the baseline then runs nothing.
    let warmUpStopped = false;
    const warm = scope.warmUp;
    if (warm !== undefined && reused === undefined && scope.timeBudget?.exhausted !== true) {
      const { verdict: wv, stop: wStop } = await dispatchUnmutated(scope, warm, false);
      emit({
        type: "baseline-warm-up",
        batchIndex: batchIdx,
        test: qualifiedTestName(warm),
        outcome: wv.outcome,
        durationMs: wv.durationMs,
        ...(wv.failureMessage !== undefined ? { failureMessage: wv.failureMessage } : {}),
        ...(wStop ? { stopped: true as const } : {}),
        // Review SHOULD 4: OUR stop ended it on the server (R658's stopState); a reader can tell it from BC's own end.
        ...(wv.stopState !== undefined ? { stoppedByUs: true as const } : {}),
      });
      warmUpStopped = wStop;
    }
    for (const ref of reused !== undefined || warmUpStopped ? [] : tests) {
      // R955: the budget bounds the baseline too: no new baseline call once it has run out.
      if (scope.timeBudget?.exhausted === true) {
        scope.timeBudget.reach(input.mutantCount ?? 0, batchIdx + 1, {
          testsRun: baseline.length,
          testsTotal: tests.length,
        });
        break;
      }
      const { verdict: v, stop } = await dispatchUnmutated(scope, ref);
      // R955: a stop signal reaches the whole process group, so a call that ended while it arrived
      // may be a killed al-runner, not a test result: its row is dropped, never kept as a red test.
      if (scope.timeBudget?.signalled === true) {
        scope.timeBudget.reach(input.mutantCount ?? 0, batchIdx + 1, {
          testsRun: baseline.length,
          testsTotal: tests.length,
        });
        break;
      }
      if (stop) break;
      baseline.push({ ref, verdict: v });
      ranHere.add(ref);
    }
    // R896 (review 2): INSIDE the bracket, so the `method` pass's calls are baseline calls (their
    // coverage, their refusals); its chosen rows replace the superseded ones in `baseline`.
    const auto = scope.isolationAuto;
    if (
      auto !== undefined &&
      !auto.decided &&
      reused === undefined &&
      baseline.length === tests.length
    ) {
      auto.decided = true;
      await chooseIsolationAuto(
        scope,
        batchIdx,
        baseline,
        auto.resumedRunId,
        input.mutantCount ?? 0,
      );
    }
    baselineCompleted = baseline.length === tests.length;
  } finally {
    await backend.baselinePhase?.(false, baselineCompleted); // R948: closes the baseline's own daemon
  }
  // Computed and emitted BEFORE the early exits below, for the same reason the deploy clock
  // is: both the quarantine path (`return "unsafe"` below) and `select` returning undefined
  // (`return "nothing-to-run"` below) leave this function without reaching the success-path
  // emit, so a baseline that aborted used to report 0 ms and silently
  // reattribute its whole cost to "overhead". Measured on a run quarantined mid-baseline:
  // baseline 0.0s, overhead 70.1s, when essentially all of it was baseline.
  const baselineElapsedMs = monoNow() - baselineStartedMs;
  emit({ type: "phase-left", phase: "baseline", elapsedMs: baselineElapsedMs });
  scope.slowdown?.noteBaselineEnd(); // PR-466: the host's PSI when the first baseline ended, for the arming line
  if (safety.isUnsafe) return "unsafe"; // the caller stops the session: no mutant scheduling, no next batch
  // R192 (second half): a baseline that ran EVERY test to a verdict is recorded under its two
  // hashes for the next resume. `baseline.length === tests.length` is what "completed" means
  // here: the lease and in-flight branches above `break` out of the loop short, and a partial
  // baseline must never be reused as a whole one. A reused baseline is not re-recorded; the
  // snapshot it came from is still there.
  const testAppHash = snapshotKey?.testAppHash;
  if (
    snapshotKey !== undefined &&
    reused === undefined &&
    testAppHash !== undefined &&
    baseline.length === tests.length &&
    // R857: nothing can reuse it, and as the newest match it would hide a default run's own.
    backend.isolatesTests !== true &&
    // PR-235: the key does not say whether the baseline was batched; a knob-off run records none.
    backend.baselineBatchingKnobOff !== true &&
    // R896 (review 1): nor under auto, whose rows depend on the session's choice.
    scope.isolationAuto === undefined &&
    // R658 (D5): the key does not include --baseline-timeout-ms, so a snapshot holding a stopped
    // test would bring it back stopped on a `--resume` that raised the budget.
    !baseline.some((b) => stoppedByUs(b.verdict))
  ) {
    store.recordBaselineSnapshot({
      runId,
      batchIndex: batchIdx,
      batchHash: snapshotKey.batchHash,
      // R389: a closed-world snapshot stays pending (unmatchable) until the run's recheck confirms.
      testAppHash:
        input.snapshot !== undefined && isClosedWorld(input.snapshot.closedWorld)
          ? `${testAppHash}${PENDING_SUFFIX}`
          : testAppHash,
      baseline: baseline as BaselineObservation[],
      // PR-21 (L5): the backend's own baseline state, for a serve resume to take back
      ...(await (async () => {
        const state = await backend.baselineState?.();
        return state !== undefined ? { backendState: state } : {};
      })()),
    });
  }
  // baseline-batch-finished: the moment of observation IS the batch's baseline RETURNING (see
  // events.ts's doc comment) — emitted here, unconditionally, so it still fires on the
  // all-red path in the caller's `select` callback (`greenTests.length === 0`) rather than only
  // on the happy path.
  // Classification is computed directly against `describeTestPermissionsRefusal`/
  // `describeTestPageRefusal` (TestPage, Linux page, request page)/the stale-test-app sentinel — the SAME pure checks the
  // `refusedThisBatch`/`testPageThisBatch` loop in the caller's `select` callback also runs,
  // over the SAME domain: the permission/testpage regexes are gated on
  // `didNotPassAtBaseline(b.verdict.outcome)` here for
  // exactly the reason that loop is scoped to `unsupportedBaseline` (its own
  // `didNotPassAtBaseline`-filtered view of `baseline`) — a `pass`/`skip`/`timeout` verdict
  // cannot be a permissions refusal or a TestPage refusal by construction (coordinator review,
  // final wave, Fix 1: an earlier version of this gate ran the regexes over EVERY verdict, which
  // widened `SessionReport.permissionsRefused`/`.testPageUnsupported` beyond what the pre-refactor
  // bag could ever contain — unreachable on bcdev, where every regex-matching `failureMessage` is
  // paired with `outcome:"error"`/`"fail"`, but reachable on al-runner). `stale-test-app` stays
  // UNCONDITIONAL: the pre-refactor loop for it (`missingFromServer`) already ran over ALL of
  // `baseline`, not just `unsupportedBaseline` — this event correctly mirrors both domains, not
  // one. This is also the ONLY place `unsupportedTests`/`staleTestApp`/`testPageUnsupported` are
  // now sourced from — report-fold.ts folds them from `classification` here, not from a
  // session-level accumulator in this function (event-stream refactor, spec 2026-08-05 §A).
  const batchWorkDate = backend.batchWorkDate?.();
  emit({
    type: "baseline-batch-finished",
    batchIndex: batchIdx,
    // R658: the budget a stopped test ran past, for the banner. Only with one, so older streams
    // and every unstopped batch read as before.
    ...(baseline.some((b) => stoppedByUs(b.verdict))
      ? { stoppedBudgetMs: scope.baselineTimeoutMs }
      : {}),
    // R1131: the start WorkDate this batch's baseline ran under (bcdev outside hub mode).
    ...(batchWorkDate !== undefined ? { workDate: batchWorkDate } : {}),
    verdicts: baseline.map((b) => {
      const classification: BaselineClassification[] = [];
      // R139: a line-count answer is the transport reporting that RunMutant did not return one
      // test line, so the test BODY never executed. Since the server's own error text is now
      // carried in that message, BC wording about suite management would otherwise reach the
      // two classifiers below and be reported as a property of the test: a permission failure
      // on the suite tables would collect R35's remedy ("declare TestPermissions = Disabled on
      // your test codeunit"), which cannot fix it. Both classifiers describe what happened
      // INSIDE a test, so neither may read a message that proves nothing ran.
      const bodyNeverRan = isRunMutantLineCountMessage(b.verdict.failureMessage);
      if (
        !bodyNeverRan &&
        didNotPassAtBaseline(b.verdict.outcome) &&
        describeTestPermissionsRefusal(b.verdict.failureMessage) !== undefined
      ) {
        classification.push("tests-permission-refused");
      }
      if (
        !bodyNeverRan &&
        didNotPassAtBaseline(b.verdict.outcome) &&
        describeTestPageRefusal(b.verdict.failureMessage, input.frameSource) !== undefined
      ) {
        classification.push("tests-testpage-unsupported");
      }
      if (describeStaleTestApp(b.verdict.failureMessage) !== undefined) {
        classification.push("stale-test-app");
      }
      if (isTestPageNotRunMessage(b.verdict.failureMessage)) {
        classification.push("tests-testpage-refused");
      }
      // R658: ran past --baseline-timeout-ms and OUR stop ended it (`ownStopAsTimeout`).
      if (stoppedByUs(b.verdict)) classification.push("baseline-test-stopped");
      const measured = b.verdict.measuredDurationMs;
      return {
        name: qualifiedTestName(b.ref),
        outcome: b.verdict.outcome,
        classification,
        // PR-387: the body never ran (an infrastructure operation row, a hub row, a line-count answer).
        // bcdev only: on v3 an `operation` row (e.g. completed-accepted) DID run.
        ...(isBcServer(caps.kind) &&
        (b.verdict.operation !== undefined || b.verdict.bodyNeverRan === true || bodyNeverRan)
          ? { notRun: true as const }
          : {}),
        ...(b.verdict.failureMessage !== undefined
          ? { failureMessage: b.verdict.failureMessage }
          : {}),
        // A pass only (the event's contract): since R934 al-runner sets `measuredDurationMs` on a fail too.
        ...(ranHere.has(b.ref) && b.verdict.outcome === "pass" && measured !== undefined
          ? { durationMs: measured }
          : {}),
        // R907: al-runner's flagged pass, this session's own baseline only (as `durationMs`).
        ...(ranHere.has(b.ref) && b.verdict.flagged === true ? { flagged: true as const } : {}),
        // R949: a serve daemon answered, so flagged is unknown (never unflagged).
        ...(ranHere.has(b.ref) && b.verdict.outcome === "pass" && b.verdict.flaggedUnknown === true
          ? { flaggedUnknown: true as const }
          : {}),
      };
    }),
  });
  // R955: the budget ran out inside this baseline (the event above carries the tests that ran): the
  // partial baseline selects and scores nothing.
  if (scope.timeBudget?.reached?.baselineStopped !== undefined) return "budget-in-baseline";
  // R139: REFUSE rather than measure. Placed after the emit above so the event stream and the
  // store still record what this baseline observed, and before any mutant of this batch runs.
  //
  // Why this one diagnosis refuses when R35's and R69's only annotate: those describe a test
  // that could not run, and the rest of the session is still measuring the suite the source
  // describes. This one says the SERVER HAS NEVER SEEN a test the source declares, so the run
  // is measuring a different suite, every mutant covered only by those tests would be scored
  // `no-coverage` (R55), and the report would put a plausible number on a suite nobody can
  // reconstruct. Twice, three days apart, that is exactly what a live gate run produced.
  //
  // The throw is caught by the caller's own try/finally (runSession today), so the lease is
  // released and every worker backend disposed on the way out. `buildReport` never runs, which
  // is deliberate but has a cost: `StaleTestAppError`'s message is the ONLY diagnosis the
  // operator receives, so it carries the names AND the remedy rather than pointing at a report
  // that will not exist.
  const missingFromServer = baseline.flatMap((b) => {
    const described = describeStaleTestApp(b.verdict.failureMessage);
    // The description travels INTO the error rather than being recomputed or dropped: it is the
    // server's own account, per test, and it is the only thing a reader can use to overrule the
    // matcher when the refusal is the only output the run produces.
    return described === undefined
      ? []
      : [
          {
            name: qualifiedTestName(b.ref),
            description: described,
            // R686: whose codeunit, and whether it is the found-0 form an OnRun raise also gives.
            codeunit: b.ref.codeunitName,
            foundNone: isRunMutantFoundNone(b.verdict.failureMessage),
            // R689: BC's own OnRun error text, when the control app proved it is this codeunit's.
            ...(b.verdict.discoveryError !== undefined
              ? { discoveryError: b.verdict.discoveryError }
              : {}),
          },
        ];
  });
  if (missingFromServer.length > 0) {
    // R462: a failed re-read proves nothing, so it is `undefined`, never a guess.
    const reread = await hashTestApp?.().catch(() => undefined);
    // PR-476: the re-read is compared as `hashPackage` (a republish of the same source is still one).
    const after = bytesOf(reread);
    // R495 (sol, final review): a re-read that is not the proven test app (changed, or unreadable)
    // withdraws the run's proof, so neither this run's snapshots, the one just recorded included,
    // nor its verdicts lend anything later.
    const proven = input.snapshot?.provenTestApp?.bytesHash;
    if (proven !== undefined && after !== proven) store.setRunTestAppHash(runId, null, false, null);
    // R686: a codeunit whose OnRun raises gives the same found-0 answer; named only when proven.
    const unread = unreadOf(reread) ?? firstUnread;
    const testsPerCodeunit = new Map<string, number>();
    for (const b of baseline) {
      const c = b.ref.codeunitName;
      testsPerCodeunit.set(c, (testsPerCodeunit.get(c) ?? 0) + 1);
    }
    throw baselineFoundNoneRefusal({
      missing: missingFromServer,
      testsPerCodeunit,
      proven,
      before: snapshotKey?.beforeBytes,
      after,
      compiledInPublishedPackage: input.testsCompiledInPublishedPackage === true,
      ...(unread !== undefined ? { unread } : {}),
    });
  }

  // R738: tests the INSTALLED tests app still has but that call a member this run's own build of
  // the target removed or re-signed (an altool publish is accepted over them, R728). After the
  // found-0 refusal above and before `select`, so no mutant is scored and they never leave the
  // green set silently.
  const targetIds = input.targetObjectIds;
  if (targetIds !== undefined) {
    const stale = baseline.flatMap((b) => {
      const objectId = staleTargetMember(b.verdict.failureMessage, targetIds);
      return objectId === undefined ? [] : [{ name: qualifiedTestName(b.ref), objectId }];
    });
    if (stale.length > 0) throw new StaleTargetMemberError(stale);
    // R740: the same sentence naming an object the target does not declare: a stale DEPENDENCY
    // member, which drops the test just as silently (measured). After R738's, before `select`.
    const dependency = baseline.flatMap((b) => {
      const found = staleDependencyMember(b.verdict.failureMessage, targetIds);
      return found === undefined ? [] : [{ name: qualifiedTestName(b.ref), ...found }];
    });
    if (dependency.length > 0) throw new StaleDependencyMemberError(dependency);
  }

  // PR-21 addendum 2, PR-25 (R1034): the rows whose line coverage counts as this session's evidence
  // (R926, R975): the rows that ran here, and a reused snapshot's rows on every transport (R192
  // already builds the covering sets from them; leaving their lines out made a resumed session
  // decide trigger mutants differently from an uninterrupted one).
  const lineEvidence = lineEvidenceOf(ranHere, baseline, reused !== undefined);
  // PR-456 (r5 #5): a resume across a restart that lost the database decides here, per batch, whether
  // this batch's survivors may carry: after the fresh baseline and every refusal above, before `select`
  // and so before any of this batch's mutants is scheduled.
  const restartDecision: RestartBatchDecision | undefined =
    scope.restart !== undefined
      ? decideRestartBatch({
          prior:
            snapshotKey === undefined || snapshotKey.testAppHash === undefined
              ? null
              : store.priorRestartSnapshot(
                  scope.restart.priorRunId,
                  snapshotKey.batchHash,
                  snapshotKey.testAppHash,
                ),
          fresh: baseline,
          freshComplete: baseline.length === tests.length,
          reused: reused !== undefined,
          isolationMode:
            backend.isolatesTests === true ||
            backend.baselineBatchingKnobOff === true ||
            scope.isolationAuto !== undefined,
          isStopped: stoppedByUs,
        })
      : undefined;
  // PR-595 (R1298): on a resume, every earlier carried run's baseline for this batch's tree (found by hash, as the
  // restart decision above finds it), so `select` can name a test whose grade changed between them and this run.
  const resumedRunId = input.snapshot?.resumedRunId;
  let priors: ResumePriors | undefined;
  if (resumedRunId !== undefined) {
    const chain = store.resumeChain(resumedRunId);
    const key = snapshotKey;
    const compared: PriorBaseline[] = [];
    for (const r of chain.runs) {
      const stored =
        key === undefined || key.testAppHash === undefined
          ? undefined
          : store.priorRestartSnapshot(r, key.batchHash, key.testAppHash)?.baseline;
      // Review 2: a run with no stored baseline that never scored this batch carries none of its verdicts, so it
      // is not compared here (not "unknown"); one that scored the batch and stored nothing is unknown.
      if (stored === undefined && !store.scoredInBatch(r, batchIdx)) continue;
      compared.push({
        runId: r,
        // Review 4: the same R-236c rewrite this session's reused rows get, so a refused TestPage test stored as a
        // pass is not a flip.
        baseline: stored?.map((b) => {
          const refused = testPageRefusedVerdict(scope, b.ref);
          return refused !== undefined ? { ref: b.ref, verdict: refused } : b;
        }),
      });
    }
    priors = { priors: compared, chainCut: !chain.complete };
  }
  const plan = input.select(baseline, lineEvidence, restartDecision, priors);
  if (plan === undefined) return "nothing-to-run";
  const {
    mutants: toExecute,
    perMutantTests,
    coverageAttribution,
    baselineDuration,
    measuredDuration,
    memberCountsByTest: memberCounts,
  } = plan;
  // R954: the floor every mutant budget uses; v3's own rule after its baseline, else the configured one.
  // R1015: from each green test's OWN time (al-runner stops a test by its own time); `baselineDuration`
  // is the call's wall, a whole codeunit's run on serve (DO: 87.8 s for a 1.3 s test, so 1,762 s).
  const minMutantBudgetMs = applyV3MutantStop(scope, measuredDuration);
  // R926: read now, after any `isolation: "auto"` choice, while `baseline` holds the chosen rows.
  const baselineReach = baselineReachOf(baseline, lineEvidence, backend);
  // PR-303: the PRUNED plan map feeds everything that plans or runs; `perMutantTests` (the FULL map)
  // feeds everything that reports. Flag off: the same object, so nothing moves.
  let plannedTests: ReadonlyMap<string, readonly TestMethodRef[]> = perMutantTests;
  if (scope.reachPrune === true) {
    const pruned = new Map(perMutantTests);
    const isolates = backend.isolatesTests === true;
    let entriesLeftOut = 0;
    let prunedSurvived = 0;
    for (const m of toExecute) {
      const full = perMutantTests.get(m.mutantId);
      // All-green attribution ran these tests BECAUSE coverage saw nothing of the object: never pruned.
      if (full === undefined || coverageAttribution.get(m.mutantId) === "all-green") continue;
      const kept = pruneCodeunitsForReach(
        m,
        full,
        baselineReach,
        (cu) => backend.isolationOf?.(cu) ?? "test",
        tests,
      );
      if (kept.length === full.length) continue;
      pruned.set(m.mutantId, kept); // an empty list keeps its key: an absent key reads as uncovered
      entriesLeftOut += entryCount(full, isolates) - entryCount(kept, isolates);
      if (kept.length === 0) prunedSurvived += 1;
    }
    plannedTests = pruned;
    emit({
      type: "warning",
      code: "reach-prune",
      message: reachPruneMessage(batchIdx, entriesLeftOut, prunedSurvived),
    });
  }

  // 6. per-mutant loop, on scope.backend (R671: no fan-out).
  const fallbackTimeoutMs = scope.baselineTimeoutMs;
  // Layer 5C-A Task 8, Task 10 (design §G): per-ARTIFACT clean-attestation ledger. Declared
  // fresh for each batch (each batch republishes its own artifactId) — `clean` flips true the
  // first time ANY covered run (across every worker/shard sharing this one artifact) reports
  // `attestation.observedAny === true && identityMismatch !== true`. Checked against
  // `contributed` right after the mutant work below finishes, before the next batch (or the
  // final `buildReport`) ever sees this batch's verdicts.
  // R512: the snapshot IN USE (the reused one, else this run's own) is marked suspect at the
  // batch's first unattested answer, before any clean one, and that mark is cleared at the first
  // clean one (`feedAttestation`). Written at the answer, not at the gate below, so it also holds
  // when the session throws or is killed before the gate. Without a snapshot, nothing to mark.
  const suspectKey =
    reused !== undefined
      ? { runId: reused.runId, batchIndex: reused.batchIndex }
      : { runId, batchIndex: batchIdx };
  const attestation: AttestationLedger =
    input.snapshot !== undefined
      ? {
          clean: false,
          markTried: false,
          suspect: false,
          markSuspect: () => store.markSnapshotSuspect(suspectKey, runId),
          clearSuspect: () => store.clearSnapshotSuspect(suspectKey, runId),
        }
      : unmarkedLedger();
  // R912: the estimate, from the baseline: covered mutants and their covering tests' summed
  // baseline time (a whole-codeunit call counts the whole codeunit). It rides the phase's `detail`.
  const estimate = estimateCovered(
    toExecute,
    plannedTests,
    costModelOf(scope.parallel?.owner ?? backend, measuredDuration, fallbackTimeoutMs),
  );
  // R912 follow-up: the "long" note rides the same `detail`, never a warning code. The estimate comes
  // from measured baseline times, so a warning would appear or not with machine speed, and a gate's
  // pinned warning set (v3 leg D1 sat at 2.1 h against the 2 h line) must not depend on that.
  const longNote =
    estimate.ms > ESTIMATE_WARN_MS
      ? ". That is long: narrow the run (--only, --lines), or set --time-budget <seconds> and continue with --resume (R912)"
      : "";
  emit({
    type: "phase-entered",
    phase: "mutants",
    detail: `estimate: ${estimate.covered} covered mutant(s), about ${formatEstimate(estimate.ms)} of their covering tests' baseline time (${ESTIMATE_NOT_A_BOUND})${longNote}`,
  });
  const mutantsStartedMs = monoNow();
  const baselineReused: ReusedBaseline | undefined =
    reused !== undefined ? { runId: reused.runId, batchIndex: reused.batchIndex } : undefined;
  // PR-552 (R1278): one warm-replay cache per batch (one deployed build), shared by every lane of it.
  const warmReplayCache = new WarmReplayCache<WarmDecision>(emit);
  const prune =
    scope.bcReachPrune === undefined
      ? undefined
      : await pruneBatchOf({
          settings: scope.bcReachPrune,
          backend,
          baseline,
          lineEvidence,
          mutants: toExecute,
          coverageAttribution,
          artifactId: input.artifactId,
          server: resourceKey ?? "unknown",
          batchIndex: batchIdx,
        });
  const mutantLoopArgs = {
    ...(prune !== undefined ? { prune } : {}),
    safety,
    warmReplayCache,
    ...(leaseSession !== undefined ? { leaseSession } : {}),
    mutants: toExecute,
    perMutantTests: plannedTests,
    ...(plannedTests !== perMutantTests ? { fullPerMutantTests: perMutantTests } : {}),
    coverageAttribution,
    baselineDuration,
    measuredDuration,
    fallbackTimeoutMs,
    minMutantBudgetMs,
    store,
    runId,
    batchIndex: batchIdx,
    outcomes,
    quarantineStore,
    resourceKey,
    nowIso,
    attestation,
    emit,
    killLedger,
    testCosts,
    memberCountsByTest: memberCounts,
    groupRuns,
    sessionReuse,
    ...(scope.stopHungSessions !== undefined ? { stopHungSessions: scope.stopHungSessions } : {}),
    ...(scope.killLedgerOff === true ? { killLedgerOff: true } : {}),
    baselineReused,
    baselineReach,
    ...(scope.reachTrace !== undefined ? { reachTrace: scope.reachTrace } : {}),
    ...(scope.timeBudget !== undefined ? { timeBudget: scope.timeBudget } : {}),
    ...(scope.slowdown !== undefined ? { slowdown: scope.slowdown } : {}),
    ...(scope.carryWalk === true ? { carryWalk: true as const } : {}), // PR-340
  };
  if (scope.parallel !== undefined) {
    await runMutantsParallel({ ...mutantLoopArgs, ...scope.parallel });
  } else {
    await runMutantsOnBackend({ ...mutantLoopArgs, backend });
  }
  warmReplayCache.finish();
  emit({ type: "phase-left", phase: "mutants", elapsedMs: monoNow() - mutantsStartedMs });
  // Layer 5C-A Task 8, Task 10 (design §G): per-artifact fail-closed attestation gate. A
  // batch "contributed verdicts" if any mutant it scheduled had >=1 covering test (a batch
  // with nothing but no-coverage/unsupported mutants has nothing a wrong binary could fake).
  // For an authoritative backend, a contributing batch that never earned a single clean
  // attestation means no covered run ever confirmed the deployed binary is actually running
  // — a wrong/stale container legitimately returns observedAny=false on every run (coverage
  // over-approximates) and every test would pass, silently accumulating false "survived"
  // verdicts. Invalidate this batch's verdicts and quarantine BEFORE any of them can leave
  // the orchestrator (`buildReport` only runs once: the caller, `runSession`, builds the report
  // at its own return).
  // al-runner (non-authoritative) carries no attestation at all — `attestation.clean` would
  // always be false there, so this gate is scoped to `caps.authoritative` to avoid misfiring
  // on every al-runner session.
  //
  // MUST run even when this batch already latched `safety` unsafe for a DIFFERENT, more
  // specific reason (e.g. mutant M2 hit an in-flight-unknown mid-batch): an earlier mutant M1
  // in the SAME batch may already have been recorded a (false) "survived" — from the SAME
  // unattested binary — before M2 ever ran, and skipping the gate here would let that false
  // survivor ship in `report.mutants`/`counts` untouched. The `batch-invalidated` event this
  // emits (below) is what the fold (`foldEvents`, report-fold.ts) reads to rewrite this batch's
  // verdicts — including protecting M2's own specific diagnostic (`cause` already set) from
  // being clobbered by this gate's generic note, not a guard here.
  // `toExecute`, not `execute`: under `--resume` a batch may schedule nothing at all because
  // every one of its mutants carried a prior verdict. Such a batch issues no covered run, so
  // it can never earn an attestation — gating it on `execute` would fail the artifact and
  // quarantine the container for the crime of having nothing left to do. A carried verdict is
  // not a verdict this artifact produced, so it is correctly outside this gate's scope.
  // R912: when the time budget stopped the session, a covered mutant that was never scheduled
  // contributed nothing either; a planned stop is not an unattested artifact.
  gateUnattestedBatch(scope, input, toExecute, perMutantTests, attestation);
  return "scored";
}

/**
 * Design §G's per-artifact attestation gate, shared by `scoreBatch` and (PR-479) `scoreClientBatch`, whose ledger is
 * fed from the client rows. See the comment above its call in `scoreBatch`.
 */
function gateUnattestedBatch(
  scope: BatchScope,
  input: ScoreBatchInput,
  toExecute: readonly MutantManifestEntry[],
  perMutantTests: ReadonlyMap<string, readonly TestMethodRef[]>,
  attestation: AttestationLedger,
): void {
  const { caps, emit, store, runId, safety, outcomes } = scope;
  const batchIdx = input.batchIndex;
  const budgetStopped = scope.timeBudget?.reached !== undefined;
  const contributed = toExecute.some(
    (m) =>
      (perMutantTests.get(m.mutantId)?.length ?? 0) > 0 &&
      (!budgetStopped ||
        outcomes.some((o) => o.batchIndex === batchIdx && o.mutant.mutantId === m.mutantId)),
  );
  if (isBcServer(caps.kind) && contributed && !attestation.clean) {
    const note = `unattested artifact: no covered run observed the deployed binary's selector (artifactId ${input.artifactId ?? "unknown"}) — verdicts discarded, container quarantined (design §G)`;
    emit({ type: "batch-invalidated", batchIndex: batchIdx, reason: note });
    // R47: and durably, in the store. `--resume` reads a run's stored verdicts by
    // `finished_at IS NULL` — the exact set the fold's own (in-memory-only) correction above
    // relies on `priorSurvivorKeys` filtering OUT. Without this, resuming a quarantined run
    // would resurrect the false survivors the gate exists to destroy.
    store.invalidateBatch(runId, batchIdx, note);
    safety.latchUnsafe(note);
  }
}

/** PR-479 round 3b: a TestPage method's baseline row on a client run: it ran, and is never scored (479b). */
function clientUnscoredNote(outcome: string): string {
  return `client-ran-testpage-unscored: ran in the client session (${outcome}); a TestPage test is never a killer and never counted until 479b`;
}

/** PR-479 round 3b: how one mutant of a client run ended. */
type ClientMutantDecision =
  | {
      readonly verdict: "survived";
      readonly reach: ReturnType<typeof clientReach>;
    }
  | {
      readonly verdict: "killed";
      readonly ref: TestMethodRef;
      readonly failure: string | undefined;
      readonly reproducedFailure: string | undefined;
      readonly byAny: boolean;
      readonly redBefore: readonly string[];
      readonly reach: ReturnType<typeof clientReach>;
    }
  | {
      readonly verdict: "error";
      readonly cause: MutantErrorCause;
      readonly note: string;
    };

/**
 * PR-479 (479a) round 3b: one batch of a bcdev-client run (base spec section 1 items 4-7, amendments 1-3). Coverage
 * is off, so every mutant runs every test codeunit, each as its full declared run in a fresh `/cs` session.
 * - Baseline: each codeunit once with no mutant, in the fixed codeunit order; a red method is left out of scoring
 *   but still runs. The first op's WorkDate is the batch baseline's. A `ClientRunFailure` stops the run.
 * - Per mutant: codeunits in order; the first failing scored method (by `testMethodRuns`) is a candidate kill. It is
 *   killed only with reach at or before it, then (a) the codeunit with no mutant passes every scored method
 *   (else `ClientConfirmationFailedError` stops the run), then (b) the codeunit under the mutant fails the same
 *   method again with reach in its own rows. A survivor ran every codeunit with no scored failure.
 * - An op that may still be running (an overrun, a dead driver, a lost answer, a lost Activate) quarantines the lane
 *   and stops the run. There is no `timeout-killed`.
 * - The attestation ledger is fed from the mutant-phase rows, then design §G's gate runs as for headless.
 */
/**
 * PR-511 amendment 4 item 2: puts the user's coverage settings back after the run's last client op. A backend that
 * never opened a client op does nothing. A failure is a `client-suite-restore-failed` warning (console and the report's
 * caveat), never a throw: the run's own outcome stands.
 */
export async function restoreClientSuite(
  backend: ExecutionBackend,
  emit: RunEmitter,
  unsafe = false,
): Promise<void> {
  if (backend.restoreClientCoverageSettings === undefined) return;
  // Round 3b: a lost lease or a quarantine means no server call is allowed: a restore would be one, without the lease.
  // The warning only when the run had changed the settings (a run that never reached page 130455 has nothing to say).
  if (unsafe) {
    if ((await backend.restoreClientCoverageSettings(true)) !== "skipped") return;
    emit({
      type: "warning",
      code: "client-suite-restore-failed" satisfies Caveat,
      message:
        "[lethal] client-suite-restore-failed: the lease was lost or the run was quarantined; the coverage settings were not restored.",
    });
    return;
  }
  try {
    await backend.restoreClientCoverageSettings();
  } catch (err) {
    emit({
      type: "warning",
      code: "client-suite-restore-failed" satisfies Caveat,
      message: `[lethal] client-suite-restore-failed: the test suite's coverage settings (page 130455: tracking type, map, track all sessions) could not be put back to what they were before the run: ${describeThrown(err)}. They stay as the run left them.`,
    });
  }
}

async function scoreClientBatch(
  scope: BatchScope,
  input: ScoreBatchInput,
): Promise<ScoreBatchResult> {
  const { backend, safety, store, runId, emit, outcomes } = scope;
  const runOp = backend.runClientCodeunit?.bind(backend);
  if (runOp === undefined)
    throw new Error("runSession: a bcdev-client backend must implement runClientCodeunit");
  const batchIdx = input.batchIndex;
  const unscored = scope.clientUnscored ?? new Set<string>();
  const codeunits = clientCodeunitsOf(input.tests);
  let workDate: string | undefined;
  // Amendment 7 item 4: counted on every client batch, reported by one warning.
  let longCodeunits = 0;
  let incompleteOps = 0;
  const emitCounts = (): void =>
    emit({
      type: "warning",
      code: "client-run-counts",
      message: `[lethal] client-run-counts: ${longCodeunits} of ${codeunits.length} test codeunit(s) were longer than page 130455's first viewport; ${incompleteOps} op(s) ended client-incomplete (PR-479).`,
    });
  const countIncomplete = (err: unknown): void => {
    if (err instanceof ClientRunFailure && err.reason === "client-incomplete") incompleteOps += 1;
  };
  const cov = scope.clientCoverage;
  // PR-511 amendment 3 item 1: coverage is collected ONLY by the one explicit baseline op below (`collect`), never
  // inferred from the empty mutant id: the no-mutant confirmation and the reproduction send an empty id too.
  const op = async (
    cu: ClientCodeunit,
    mutantId: string,
    collect = false,
  ): Promise<ClientCodeunitResult> => {
    const r = await runOp({
      codeunitId: cu.codeunitId,
      declaredMethods: cu.refs.map((r) => r.method),
      mutantId,
      ...(workDate !== undefined ? { baselineWorkDate: workDate } : {}),
      ...(collect && cov !== undefined
        ? { collectCoverage: true, coverageIdRanges: cov.idRanges }
        : {}),
    });
    workDate ??= r.workDates.before;
    return r;
  };
  // An op that may still be running is recovered only by an NST restart plus ForceResetLease: quarantine the lane.
  const quarantineIfInFlight = async (err: unknown, what: string): Promise<void> => {
    if (!(err instanceof ClientRunFailure)) return;
    if (!err.inFlight && err.reason !== "client-activation-unknown") return;
    await quarantineInFlight({
      safety,
      quarantineStore: scope.quarantineStore,
      resourceKey: scope.resourceKey,
      nowIso: scope.nowIso,
      detail: `client op in-flight-unknown ${what}: ${err.message}. Recover with an NST restart plus ForceResetLease`,
    });
  };

  // 4. baseline
  emit({
    type: "phase-entered",
    phase: "baseline",
    testCount: input.tests.length,
    batchIndex: batchIdx,
  });
  const baselineStartedMs = monoNow();
  const baseline: BaselineRow[] = [];
  const cuBaselines: ClientCodeunitBaseline[] = [];
  const redNotRun = new Set<string>();
  const coverageOps: Array<ReadonlyMap<string, readonly FencedCoverageRow[]>> = [];
  let pageRowCount = 0; // amendment 4 item 4: a page a test reached is not an empty run
  for (const cu of codeunits) {
    let r: ClientCodeunitResult;
    try {
      r = await op(cu, "");
    } catch (err) {
      countIncomplete(err);
      emitCounts();
      await quarantineIfInFlight(err, `in the baseline of codeunit ${cu.codeunitName}`);
      throw err;
    }
    if (r.viewportComplete === false) longCodeunits += 1;
    // PR-511 amendment 3 item 2 (option B): the coverage-off op above is THE baseline (its verdicts are the
    // verdicts). ONE more op collects coverage; its per-method outcomes must equal the off op's, else the run stops.
    let covMaps: ReadonlyMap<string, CoverageMap> | undefined;
    if (cov !== undefined) {
      let c: ClientCodeunitResult;
      try {
        c = await op(cu, "", true);
      } catch (err) {
        countIncomplete(err);
        emitCounts();
        await quarantineIfInFlight(err, `in the coverage baseline of codeunit ${cu.codeunitName}`);
        throw err;
      }
      assertNoInterference(cu.codeunitName, r.methods, c.methods);
      const rows = c.coverageRows;
      if (rows === undefined || c.coverage === undefined)
        throw new Error(
          `runClientCodeunit returned no coverage for codeunit ${cu.codeunitName} though it was asked to collect it`,
        );
      checkWitness(
        rows,
        testMethodBodies(cov.testFiles, cu.codeunitId),
        r.methods.filter((x) => x.outcome === "pass").map((x) => x.method),
      );
      coverageOps.push(targetRowsOnly(rows, (_t, id) => inRanges(id, cov.targetRanges)));
      // Round 3b: TARGET pages only, as for the target rows above; a test-app page a test opened is no target reached.
      for (const pr of c.coveragePageRows?.values() ?? [])
        pageRowCount += pr.filter((r) => inRanges(r.objectId, cov.targetRanges)).length;
      covMaps = c.coverage;
    }
    const scored = new Set<string>();
    const red = new Set<string>();
    for (const ref of cu.refs) {
      const m = r.methods.find((x) => x.method === ref.method);
      if (m === undefined)
        throw new Error(`runClientCodeunit returned no result for ${qualifiedTestName(ref)}`);
      // Amendment 3 item 6: EVERY method carries its map, baseline-red ones too (R140's index reads them).
      const refCoverage = covMaps?.get(ref.method);
      if (covMaps !== undefined && refCoverage === undefined)
        throw new Error(`the coverage op returned no map for ${qualifiedTestName(ref)}`);
      const isUnscored = unscored.has(testKeyOf(ref));
      if (!isUnscored && m.outcome === "pass") scored.add(ref.method);
      // N3: an unscored (TestPage) method that failed in the baseline is red too: it runs before a later killer.
      if (m.outcome === "fail") red.add(ref.method);
      // Amendment 7: a scored method red at the baseline is left out of scoring, so it is a test not run, as on a
      // headless run; `notRun` is what the report's `notRunAtBaseline` and the not-run survivors note read.
      if (!isUnscored && m.outcome === "fail") redNotRun.add(testKeyOf(ref));
      const verdict: TestVerdict = {
        ref,
        outcome: isUnscored ? "skip" : m.outcome,
        durationMs: 0,
        sessionId: r.boundSessionId,
        ...(refCoverage !== undefined ? { coverage: refCoverage } : {}),
        ...(isUnscored
          ? { failureMessage: clientUnscoredNote(m.outcome) }
          : m.failureMessage !== undefined
            ? { failureMessage: m.failureMessage }
            : {}),
      };
      baseline.push({ ref, verdict });
      store.recordTestResult(
        runId,
        null,
        null,
        ref,
        verdict.outcome,
        0,
        verdict.failureMessage,
        undefined,
        r.boundSessionId,
      );
    }
    cuBaselines.push({ declared: cu.refs.map((x) => x.method), scored, red });
  }
  emit({ type: "phase-left", phase: "baseline", elapsedMs: monoNow() - baselineStartedMs });
  emit({
    type: "baseline-batch-finished",
    batchIndex: batchIdx,
    ...(workDate !== undefined ? { workDate } : {}),
    verdicts: baseline.map((b) => ({
      name: qualifiedTestName(b.ref),
      outcome: b.verdict.outcome,
      classification: [],
      ...(redNotRun.has(testKeyOf(b.ref)) ? { notRun: true as const } : {}),
      ...(b.verdict.failureMessage !== undefined
        ? { failureMessage: b.verdict.failureMessage }
        : {}),
    })),
  });
  // Amendment 3 item 8: emptiness is judged once per RUN of this batch, after every codeunit, never per op.
  if (cov !== undefined)
    checkRunCoverageNotEmpty(
      coverageOps,
      baseline.filter((b) => b.verdict.outcome === "pass").length,
      pageRowCount,
    );
  const plan = input.select(baseline, new Set(baseline.map((b) => b.ref)));
  if (plan === undefined) {
    emitCounts();
    return "nothing-to-run";
  }
  const { mutants: toExecute, perMutantTests, coverageAttribution } = plan;

  // 6. per mutant
  const attestation = unmarkedLedger();
  const attest = (r: ClientCodeunitResult): void => {
    for (const { row } of r.methods)
      feedAttestation(attestation, {
        observedAny: row.loaded && row.observedAny,
        identityMismatch: row.observedIdentityMismatch,
      });
  };
  emit({
    type: "phase-entered",
    phase: "mutants",
    detail:
      cov === undefined
        ? `client mode: ${toExecute.length} mutant(s), each against ${codeunits.length} test codeunit(s) in full (coverage off)`
        : `client mode: ${toExecute.length} mutant(s), each against the test codeunit(s) that cover it, in full (coverage on, of ${codeunits.length})`,
  });
  const mutantsStartedMs = monoNow();
  const decide = async (
    m: MutantManifestEntry,
    covering: readonly TestMethodRef[],
  ): Promise<ClientMutantDecision> => {
    const failed = async (err: unknown, what: string): Promise<ClientMutantDecision> => {
      if (!(err instanceof ClientRunFailure)) throw err;
      countIncomplete(err);
      await quarantineIfInFlight(err, `${what} (mutant ${m.mutantId})`);
      // Amendment 8, ruling 2 (R1244): after a lost or inconsistent attestation read the run STOPS, so no further op
      // calls a server that just lost an answer (on bcwin a second call after a lost answer wedged the server).
      if (
        err.reason === "client-attestation-unreadable" ||
        err.reason === "client-attestation-pages"
      )
        throw err;
      if (err.reason === "client-activation-unknown")
        return {
          verdict: "error",
          cause: "client-activation-unknown",
          note: `${err.message} (${what})`,
        };
      if (err.inFlight)
        return {
          verdict: "error",
          cause: "stranded",
          note: `${STRANDED_NOTE_PREFIX}${what}: ${err.message}`,
        };
      return {
        verdict: "error",
        cause: err.reason === "workdate-changed" ? "workdate-changed" : "client-run-failed",
        note: `${err.message} (${what})`,
      };
    };
    const ran: { cu: ClientCodeunit; result: ClientCodeunitResult }[] = [];
    for (const [ci, cu] of codeunits.entries()) {
      const base = cuBaselines[ci];
      if (base === undefined) throw new Error("unreachable: one baseline per codeunit");
      // PR-511 amendment 1 item 1: coverage chooses the covering CODEUNITS; each runs its full declared run, and a
      // codeunit that does not cover this mutant is not run for it. Coverage off: every codeunit, as in 479a.
      if (cov !== undefined && !covering.some((t) => t.codeunitId === cu.codeunitId)) continue;
      let r: ClientCodeunitResult;
      try {
        r = await op(cu, m.mutantId);
      } catch (err) {
        return failed(err, `running ${cu.codeunitName} under the mutant`);
      }
      attest(r);
      ran.push({ cu, result: r });
      const killer = firstScoredFailure(r, base.scored);
      if (killer === undefined) continue;
      const ref = cu.refs.find((x) => x.method === killer.method);
      if (ref === undefined) throw new Error("unreachable: the killer is a declared method");
      const name = qualifiedTestName(ref);
      const reach = killReach(r, killer, m.mutantId, m.reachGrain);
      if (reach === undefined)
        return {
          verdict: "error",
          cause: "client-kill-unreached",
          note: `${name} failed under the mutant, but no row at or before it shows the mutant reached (the mutated run)`,
        };
      // (a) the no-mutant confirmation, in a fresh session
      let a: ClientCodeunitResult;
      try {
        a = await op(cu, "");
      } catch (err) {
        return failed(err, `confirming ${name} with no mutant`);
      }
      attest(a);
      const bad = confirmationFailures(a, base.scored);
      if (bad.length > 0) throw new ClientConfirmationFailedError(m.mutantId, cu.codeunitName, bad);
      // (b) the reproduction under the mutant
      let b: ClientCodeunitResult;
      try {
        b = await op(cu, m.mutantId);
      } catch (err) {
        return failed(err, `reproducing ${name} under the mutant`);
      }
      attest(b);
      const again = b.methods.find((x) => x.method === killer.method);
      if (again === undefined || again.outcome !== "fail")
        return {
          verdict: "error",
          cause: "kill-not-reproduced",
          note: `${name} failed under the mutant and passed with no mutant, but passed again under the mutant in a fresh session`,
        };
      if (killReach(b, again, m.mutantId, m.reachGrain) === undefined)
        return {
          verdict: "error",
          cause: "client-kill-unreached",
          note: `${name} failed again under the mutant, but no row at or before it shows the mutant reached (the reproduction)`,
        };
      return {
        verdict: "killed",
        ref,
        failure: killer.failureMessage,
        reproducedFailure: again.failureMessage,
        byAny: reach === "by-any",
        redBefore: redBefore(base, killer.method),
        reach: clientReach(ran, m.mutantId, m.reachGrain),
      };
    }
    return { verdict: "survived", reach: clientReach(ran, m.mutantId, m.reachGrain) };
  };
  const killedAfterRed: string[] = [];
  for (const [at, m] of toExecute.entries()) {
    if (scope.timeBudget?.exhausted === true) {
      const left = toExecute.slice(at).filter((x) => perMutantTests.has(x.mutantId)).length;
      if (left > 0) reachBudget(scope.timeBudget, left, batchIdx + 1);
      break;
    }
    const covering = perMutantTests.get(m.mutantId);
    if (covering === undefined) continue; // recorded by `select`
    const started = monoNow();
    const d = await decide(m, covering);
    const spent = monoNow() - started;
    // Amendment 3 item 5: with coverage on, the covering tests are EVERY declared method of each covering codeunit
    // (they all run), so a kill is credited to its codeunit and a survivor's note names them all.
    const coveringNames =
      cov === undefined
        ? covering.map(qualifiedTestName)
        : codeunits
            .filter((cu) => covering.some((t) => t.codeunitId === cu.codeunitId))
            .flatMap((cu) => cu.refs.map(qualifiedTestName));
    if (d.verdict === "killed") {
      if (d.redBefore.length > 0)
        killedAfterRed.push(
          `${m.mutantId} (${qualifiedTestName(d.ref)} after ${d.redBefore.join(", ")})`,
        );
      record(
        store,
        runId,
        m,
        "killed",
        outcomes,
        batchIdx,
        emit,
        d.ref.method,
        d.byAny
          ? "reach-by-any: the kill's reach is an observed guard of this mutant (observedAny), not its statement marker (enclosing or unplaced grain)"
          : undefined,
        undefined, // cause
        spent,
        coveringNames,
        coverageAttribution.get(m.mutantId),
        undefined, // guardObserved
        undefined, // carried
        undefined, // strandedSkip
        undefined, // runner
        undefined, // runnerDisagreement
        undefined, // runnerDisagreementTest
        undefined, // fromRunId
        undefined, // permissionRefusedTest
        d.failure,
        undefined, // unplaceable
        undefined, // killPosition: N7, left off client kills (it reads with headless meaning elsewhere)
        d.reach,
        d.ref,
        d.reproducedFailure !== undefined ? { reproducedFailure: d.reproducedFailure } : {},
      );
    } else if (d.verdict === "survived") {
      record(
        store,
        runId,
        m,
        "survived",
        outcomes,
        batchIdx,
        emit,
        undefined, // killingTest
        undefined, // failureNote
        undefined, // cause
        spent,
        coveringNames,
        coverageAttribution.get(m.mutantId),
        undefined, // guardObserved
        undefined, // carried
        undefined, // strandedSkip
        undefined, // runner
        undefined, // runnerDisagreement
        undefined, // runnerDisagreementTest
        undefined, // fromRunId
        undefined, // permissionRefusedTest
        undefined, // killingTestFailure
        undefined, // unplaceable
        undefined, // killPosition
        d.reach,
      );
    } else {
      record(
        store,
        runId,
        m,
        "error",
        outcomes,
        batchIdx,
        emit,
        undefined,
        d.note,
        d.cause,
        spent,
        coveringNames,
      );
    }
    if (safety.isUnsafe) break;
  }
  emit({ type: "phase-left", phase: "mutants", elapsedMs: monoNow() - mutantsStartedMs });
  if (killedAfterRed.length > 0) {
    emit({
      type: "warning",
      code: "kill-after-red-method",
      message: `[lethal] kill-after-red-method: ${killedAfterRed.length} kill(s) in a codeunit whose baseline-red method ran before the killer, so the killer ran after a failed method, as a headless run never runs it: ${killedAfterRed.join("; ")}. Do not compare these kills with headless ones (PR-479).`,
    });
  }
  emitCounts();
  gateUnattestedBatch(scope, input, toExecute, perMutantTests, attestation);
  return "scored";
}

/**
 * PR-584: reads the server1 suspend log for the run's window and emits its warning (`suspendLogWarning`). Nothing when
 * the host has no log. A malformed log is said, never thrown: it must not end the run that just measured everything.
 */
function emitSuspendLog(emit: RunEmitter, startWallMs: number, clockSuspends: number): void {
  let verdict: ReturnType<typeof readSleepVerdict> | Error;
  try {
    verdict = readSleepVerdict(startWallMs, Date.now());
  } catch (err) {
    verdict = err instanceof Error ? err : new Error(String(err));
  }
  const w = suspendLogWarning(verdict, clockSuspends);
  if (w !== undefined) emit({ type: "warning", code: w.code, message: w.message });
}

/** R912/R955: the exit code of a run its time budget or a stop signal ended (the CLI's `TIME_BUDGET_EXIT_CODE`). */
export const SIGNAL_STOP_EXIT_CODE = 7;
/** PR-277: how long a second signal waits for the report before it ends the process. */
export const SECOND_SIGNAL_GRACE_MS = 10_000;

/**
 * R955: the default `SessionConfig.registerStopSignal`. The FIRST SIGTERM or SIGINT spends the time
 * budget (the run stops at its next check and writes its report). PR-277 (R1158): the SECOND calls `again`
 * (abandon the recheck, close the daemons, so the report can still be written) and ends the process with the
 * signal stop's exit code after `graceMs` if it has not ended by then; a third ends it at once. The returned
 * remover runs when the session ends: it also clears a pending grace timer, so the CLI writing the report is
 * never cut off; a signal after that takes the default action.
 */
export function registerProcessStopSignal(
  stop: () => void,
  again: () => void,
  opts: {
    readonly exit?: (code: number) => void;
    readonly graceMs?: number;
    /** Test seam: the grace timer. */
    readonly timer?: { set: (fn: () => void, ms: number) => unknown; clear: (h: unknown) => void };
  } = {},
): () => void {
  const signals = ["SIGTERM", "SIGINT"] as const;
  const exit = opts.exit ?? ((code: number) => process.exit(code));
  const timer = opts.timer ?? {
    set: (fn: () => void, ms: number) => setTimeout(fn, ms).unref(),
    clear: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>),
  };
  let seen = 0;
  let grace: unknown;
  const handler = (): void => {
    seen += 1;
    if (seen === 1) stop();
    else if (seen > 2) exit(SIGNAL_STOP_EXIT_CODE);
    else {
      again();
      grace = timer.set(() => exit(SIGNAL_STOP_EXIT_CODE), opts.graceMs ?? SECOND_SIGNAL_GRACE_MS);
    }
  };
  for (const s of signals) process.on(s, handler);
  return () => {
    for (const s of signals) process.off(s, handler);
    if (grace !== undefined) timer.clear(grace);
  };
}

export async function runSession(cfg: SessionConfig): Promise<SessionReport> {
  // R631: a link in the target or test root refuses BY NAME before anything compiles. alc and
  // al-runner follow links, so measuring around one would measure a different build.
  await refuseProjectLinks([cfg.projectDir, cfg.testDir]);
  const cleanups: Array<() => void> = [];
  try {
    return await runSessionBody(cfg, cleanups);
  } finally {
    for (const c of cleanups) c();
  }
}

async function runSessionBody(
  cfg: SessionConfig,
  cleanups: Array<() => void>,
): Promise<SessionReport> {
  // Constructed once for the whole session and threaded to every activateOnce call site
  // (baseline activation below, and the per-mutant loop in runMutantsOnBackend) — the latch is
  // per-SESSION (spec §8), not per-call, so every activation attempt must consult and be able
  // to trip the same one. The quarantine consult immediately below runs BEFORE status() so an
  // already-stranded tier refuses even a readiness probe; the `finally` teardown at the bottom of
  // this function is latch-gated so no mutating ClearActive ever runs once unsafe.
  const safety = new SessionSafety();
  // PR-298: carried rows have no reach, so a resumed session cannot trace; refused before any run.
  const reachTrace =
    cfg.reachTrace === null ? undefined : (cfg.reachTrace ?? ReachTrace.fromEnv(process.env));
  if (reachTrace !== undefined && cfg.resume !== undefined) {
    throw new ReachTraceError(
      "reach-trace-resume-refused: LETHAL_REACH_TRACE cannot be used with --resume: a carried verdict has no reach to trace (PR-298)",
    );
  }
  // PR-303: read and checked before any run, and before the trace file is truncated.
  const reachPrune = cfg.reachPrune === false ? false : readReachPrune(process.env, cfg.backend);
  // PR-340: `LETHAL_V3_CARRY_WALK=off|on` (default on), refused by name when it is anything else.
  const carryWalk = readCarryWalk(process.env);
  // PR-410: `LETHAL_V3_CARRY_SKIP=off` (only "off" or unset), refused by name when it is anything else.
  const carrySkip = readCarrySkip(process.env);
  reachTrace?.start();
  const caps = cfg.backend.capabilities();
  // R1296: refused by name before any BC call (status, preflight and lease reads included).
  assertBcCallLimits(
    caps.kind,
    cfg,
    cfg.mutantTimeoutMs ?? MIN_MUTANT_BUDGET_MS,
    cfg.baselineTimeoutMs ?? BASELINE_TIMEOUT_DEFAULT,
  );
  // PR-472: refused by name before any run on a backend that never re-walks.
  if (cfg.killLedger === false && !isBcdev(caps.kind))
    throw new KillLedgerFlagBackendError(caps.kind);
  // PR-479: a bcdev-client run is never mixed with another backend's runs, and switches no method off. Each is
  // refused by name before any backend call.
  if (isBcdevClient(caps.kind)) {
    if (cfg.experimentalClientMode !== true) throw new BcdevClientExperimentalError();
    if (cfg.stopHungSessions === true) {
      throw new ClientModeRefusedError(
        "stop-hung-sessions",
        "a client run sends no stop: a mutant that never ends blocks the server until it is restarted",
      );
    }
    if (cfg.confirm !== undefined) {
      throw new ClientNeverMixedError(
        "--confirm-from",
        "a confirm run re-measures an al-runner-v3 report's survivors on headless BC",
      );
    }
    if (cfg.resume !== undefined) {
      throw new ClientNeverMixedError(
        cfg.resume === "last" ? "--resume" : `--resume-run ${String(cfg.resume)}`,
        "a bcdev-client run cannot be resumed, and cannot resume a run",
      );
    }
    if (cfg.excludeTests !== undefined && cfg.excludeTests.length > 0) {
      throw new ClientModeRefusedError(
        "exclude-test",
        "every mutant runs every test codeunit as its full declared run, and no method is switched off. A method-level exclusion such as --exclude-test would always end in a methods-mismatch refusal from the driver, because page 130455 lists every declared method",
      );
    }
    if (Math.floor(cfg.workers ?? 1) > 1) {
      throw new ClientModeRefusedError(
        "workers",
        "one client session at a time against one server tier",
      );
    }
  }
  // PR-466: likewise for `--tier-slowdown-stop` (headless bcdev only, so a bcdev-client run refuses it too).
  if (cfg.tierSlowdownStop === true && !isBcdev(caps.kind))
    throw new TierSlowdownFlagBackendError(caps.kind);
  const nowIso = cfg.nowIso ?? (() => new Date().toISOString());
  if (
    cfg.timeBudgetSeconds !== undefined &&
    (!Number.isInteger(cfg.timeBudgetSeconds) || cfg.timeBudgetSeconds < 1)
  ) {
    throw new Error(
      `time-budget-invalid: SessionConfig.timeBudgetSeconds must be a positive integer, got ${cfg.timeBudgetSeconds} (R912)`,
    );
  }
  // `record()`'s own `emit` parameter is REQUIRED (see its doc comment) so no call site can write
  // a store row without emitting. `runSession` builds its OWN canonical, seq-stamped stream here —
  // the one every `emit(...)` call site in this file already uses, unchanged — and keeps a full
  // in-process copy of it (`collectedEvents`) so `buildReport` at the very end can fold the SAME
  // stream a caller-supplied subscriber saw, never a second, independently-reconstructed one.
  // `cfg.emit`'s subscribers (the stderr progress renderer, the `--progress-out` NDJSON sink) are
  // forwarded to as ADDITIONAL subscribers of that stream; none of them is the canonical stream, so
  // a caller that never sets it (every test today) still gets full event collection for the fold.
  // This is the ONLY fan-out — R104 deleted `cli.ts`'s `fanOutEmit`, which existed only to squeeze
  // several subscribers through a single-subscriber `cfg.emit` that this line then unwrapped again.
  const collectedEvents: RunEvent[] = [];
  // PR-250: the daemon-churn guard reads the stream LAST, so its warning follows the close that tripped it
  // in every subscriber; it stops through the budget (`timeBudget`, made below, before any daemon starts).
  // PR-545: a mutant that ended at its refusal-close cap does not reset it.
  const churn = new DaemonChurnGuard((id) => cfg.backend.mutantChurnCapped?.(id) === true);
  const suspendWatch = createSuspendWatch();
  // PR-584: the run's wall-clock start (the suspend log is wall-clock) and how many suspends LethAL's own clock saw.
  const runStartWallMs = Date.now();
  let clockSuspends = 0;
  const onChurn: { stop?: (s: DaemonChurnStop) => void } = {};
  // R1227: the `seq` of the last `mutant-scored` event, where a degraded window starts in the stream.
  let lastScoredSeq = 0;
  const emit: RunEmitter = createEmitter([
    (e) => collectedEvents.push(e),
    (e) => {
      if (e.type === "mutant-scored") lastScoredSeq = e.seq;
    },
    // PR-298: one trace row per scored mutant: the loop's full row, or a bare one for a mutant that
    // never reached the loop (no coverage, an error row). Not a mutant a probe scored: its events
    // are never emitted here.
    (e) => {
      if (reachTrace === undefined || e.type !== "mutant-scored") return;
      reachTrace.append(
        reachTrace.takeStaged(e.mutant.mutantId) ?? {
          file: e.mutant.file,
          startLine: e.mutant.startLine,
          operatorName: e.mutant.operatorName,
          startIndex: e.mutant.startIndex,
          endIndex: e.mutant.endIndex,
          verdict: e.verdict,
          reachGrain: e.mutant.reachGrain ?? null,
          reachLine: e.mutant.reachLine ?? null,
          killingTest: e.killingTest ?? null,
          reachOverCovering: null,
          reachOverRan: null,
          killerBaselineHit: null,
          nullCause: "other",
          reachFinal: e.guardReached ?? null,
        },
      );
    },
    ...(cfg.emit ?? []),
    (e) => {
      const s = churn.see(e);
      if (s !== undefined) onChurn.stop?.(s);
    },
    // PR-252: a suspend is seen at the next event (ponytail: no timer; events are frequent in a run).
    () => {
      const s = suspendWatch.sample();
      if (s !== undefined) clockSuspends += 1;
      if (s !== undefined)
        emit({
          type: "warning",
          code: "run-suspended",
          message: suspendMessage(Math.round(s.ms / 1000), new Date(s.atWallMs).toISOString()),
        });
    },
  ]);
  // R631: a tripwire. LethAL-built trees hold no links (the roots refused above), so this never
  // fires unless something LethAL builds starts carrying one; then the report says so.
  cleanups.push(
    onSkippedLinks((root, links) =>
      emit({
        type: "warning",
        // The warning code is the caveat `buildReport` raises from it.
        code: "project-symlink-skipped" satisfies Caveat,
        message: `[lethal] ${links.length} link(s) under ${root} were skipped, not followed (R631): ${links.slice(0, 10).join(", ")}`,
      }),
    ),
  );
  // run-configured (spec 2026-08-05 §A, AMENDED): the closed statics set `{ caps, only, testsOnly,
  // stopHungSessions }`, echoed once from the same `cfg` values the `statics` object built at the
  // end of this function (and passed to `buildReport`) also reads — one source, two carriages. No
  // later event may repeat or update any of these.
  // R127: resolve `--operator` to its registered spellings ONCE, here, before anything is
  // published — three consequences, all wanted. An unregistered name fails at the very start of
  // the session rather than after a deploy; the fingerprint treats `empty-block` and
  // `lethal.empty-block` as the same scope, because they are; and the REPORT records the resolved
  // name, so a reader months later is not left guessing what an abbreviation meant.
  // R832: `--exclude-operator` resolves to the operators it leaves in, so the fingerprint and the
  // report treat it as the same scope as naming them all.
  const admittedForRun = admittedOperatorNames(cfg, [...operatorTiers.keys()]);
  const resolvedOperators = admittedForRun === undefined ? undefined : [...admittedForRun].sort();
  const slimIsOlderDefault =
    cfg.profile === "slim" &&
    resolvedOperators !== undefined &&
    JSON.stringify(resolvedOperators) ===
      JSON.stringify(slimOperatorNames([...operatorTiers.keys()]));
  // PR-171: every refusal that needs only the flags and the v3 file, before the run is announced.
  const confirmPlan =
    cfg.confirm === undefined
      ? undefined
      : planConfirm({
          ...cfg.confirm,
          skipKnownSurvivors: cfg.skipKnownSurvivors === true,
          resume: cfg.resume !== undefined,
          exactSites: cfg.exactSites !== undefined,
        });
  // PR-556 (R1279): likewise for `--hybrid-from` (bcdev only; R1-R6 run after generation, R3 before the first batch).
  if (cfg.hybrid !== undefined && !isBcdev(caps.kind))
    throw new HybridBackendNotBcdevError(caps.kind);
  const hybridPlan =
    cfg.hybrid === undefined
      ? undefined
      : planHybrid(cfg.hybrid, {
          confirm: cfg.confirm !== undefined,
          skipKnownSurvivors: cfg.skipKnownSurvivors === true,
          exactSites: cfg.exactSites !== undefined,
        });
  emit({
    type: "run-configured",
    caps,
    ...(confirmPlan !== undefined ? { confirm: confirmPlan.given } : {}),
    ...(hybridPlan !== undefined ? { hybrid: hybridPlan.given } : {}),
    ...(cfg.only !== undefined ? { only: { patterns: cfg.only } } : {}),
    ...(cfg.exclude !== undefined ? { exclude: { patterns: cfg.exclude } } : {}),
    ...(resolvedOperators !== undefined ? { operators: { names: resolvedOperators } } : {}),
    ...(cfg.lines !== undefined
      ? {
          lines: {
            ranges: cfg.lines,
            ...(cfg.changedSince !== undefined ? { changedSince: cfg.changedSince } : {}),
          },
        }
      : {}),
    ...(cfg.testsOnly !== undefined ? { testsOnly: cfg.testsOnly } : {}),
    ...(cfg.stopHungSessions === true ? { stopHungSessions: true } : {}),
    // R172 proposal 3. Passed through as GIVEN; `buildReport` decides which marks matched, went
    // stale, or were contradicted, because those are questions about the finished verdicts.
    ...(cfg.equivalenceMarks !== undefined && cfg.equivalenceMarks.length > 0
      ? { equivalenceMarks: cfg.equivalenceMarks }
      : {}),
  });
  // R325: a mark made under another identity scheme is reported stale by `buildReport`; this is
  // the one line that says why, before anything runs.
  const marksWarning = marksSchemeWarning(
    marksUnderOtherScheme(cfg.equivalenceMarks ?? [], IDENTITY_SCHEME),
    IDENTITY_SCHEME,
  );
  if (marksWarning !== undefined) {
    emit({ type: "warning", code: "equivalence-marks-identity-scheme", message: marksWarning });
  }
  // Layer 5C-B1 (design §6): an authoritative backend that CAN be fenced — it exposes `setLease`,
  // as bcdev does — MUST be given a lease. Without one every RunMutant runs unfenced, and a
  // `lease-lost` answer could then only be latched, never scoped: the current batch's
  // already-recorded verdicts would ship as measured under a lease this session cannot prove it
  // held. Fail loudly on the caller contract instead of degrading to a plausible default (this
  // project's signature bug), and do it before ANY backend call — not even a readiness probe runs
  // unfenced. Scoped by `isLeaseBindable` rather than `caps.authoritative` alone because the
  // in-memory authoritative stubs the unit suite drives carry no fence at all and legitimately
  // have no lease to take; a real bcdev session always does.
  assertLeaseConfigured(caps, cfg.lease, cfg.backend, "runSession");
  // R745: bcdev runs exactly one test method per call, so an excluded method never executes.
  // al-runner-v3 runs a whole codeunit, so the method would still run and could change what the
  // kept tests see. Refused before any backend call rather than reported as excluded.
  if (cfg.excludeTests !== undefined && cfg.excludeTests.length > 0 && !isBcdev(caps.kind)) {
    throw new Error(
      `--exclude-test is refused on backend ${caps.kind}: al-runner-v3 runs whole codeunits, so an excluded test method would still run (and could change what the kept tests see) while the report called it excluded. Use --backend bcdev, or leave out whole test files with --tests-only <glob>.`,
    );
  }
  // Quarantine consult (spec §8/§9): a tier a PRIOR session marked stranded must refuse this
  // session outright, before even a non-mutating status() probe. Only meaningful for an
  // authoritative backend with a known tier identity — see SessionConfig.resourceServer's doc
  // comment for why an authoritative caller missing the identity fields is tolerated (skip, not
  // throw) rather than treated as a configuration error here.
  //
  // `resourceKey`/`quarantineStore` are a destructured const returned by `consultQuarantine`
  // below (not values this function conditionally assigns inline) so the mutant loop (Task 12)
  // can also record a NEW quarantine when a test run comes back in-flight-unknown mid-session;
  // they stay `undefined` for exactly the backends that legitimately have no shared tier to
  // strand (al-runner) or omit identity fields, and the
  // mutant loop treats "no store" as "latch only, nothing durable to record" (see
  // `runMutantsOnBackend`'s deadline branch).
  const { resourceKey, quarantineStore } = await consultQuarantine({
    who: "runSession",
    caps,
    ...(cfg.resourceServer !== undefined ? { resourceServer: cfg.resourceServer } : {}),
    ...(cfg.resourceServerInstance !== undefined
      ? { resourceServerInstance: cfg.resourceServerInstance }
      : {}),
    ...(cfg.quarantineDir !== undefined ? { quarantineDir: cfg.quarantineDir } : {}),
    ...(cfg.quarantineStore !== undefined ? { quarantineStore: cfg.quarantineStore } : {}),
    emit,
  });
  cleanups.push(handNotify(cfg.backend, emit));
  // PR-511 amendment 4 item 5: the route refusal needs only the test files, so it comes before any server call (status()).
  // The OnRun refusal needs the selected set and stays below, still before any lease, publish or op.
  if (isBcdevClient(caps.kind) && isClientFencedMode(caps.coverage)) {
    await initParser(); // the check parses the test files; the init further down comes after status()
    assertNoUnmeasuredRoutes(await readTestAppSources(cfg.testDir));
  }
  const status = await cfg.backend.status();
  // R109: `status.details` is kept VERBATIM here — this call site knows only that string, so
  // naming a SPECIFIC cause ("environment stopped") would be an invented plausible default, this
  // project's signature bug. It names the NEXT ACTION instead: `lethal doctor --config <path>`
  // runs every pre-flight check read-only and reports them all at once, rather than this
  // one-at-a-time refusal. Contrast `env-tool-session.ts`'s R34 refusal, which DOES measure the
  // actual reported status and so can honestly name both cause and remedy — that message is
  // deliberately left alone; the two are symmetric in SHAPE (both name what to do next), never in
  // CONTENT. Review round 1 (Minor): the invocation must be COPY-PASTEABLE — `lethal doctor
  // <config>` (no `--config`) is rejected by the real parser, which is a small honesty cost with
  // no upside for a message that exists to be acted on.
  if (!status.ok) {
    throw new Error(
      `backend not ready: ${status.details} — run \`lethal doctor --config <path>\` for a full read-only diagnosis before retrying.`,
    );
  }
  // PR-479: the `/cs` probe and the control version of a bcdev-client run, before anything is published.
  if (isBcdevClient(caps.kind)) {
    if (cfg.backend.clientPreflight === undefined)
      throw new ClientSessionUnavailableError("this backend cannot probe /cs");
    await cfg.backend.clientPreflight();
  }

  // R377: the backend the build's symbols are decided for, once, and the same value reaches
  // generation below. R586 (plan r2 §9): v3 runs only what LethAL's alc proof compiled, and alc
  // predefines no symbol. That v3 predefines none either is the contract probe's
  // `predefined-symbols` fact, measured in the backend's `status()` (a `diverged` fact refuses the
  // session). R654 removed the .NET al-runner's provisioning, pin, selector and symbol probes here.
  const buildBackend: BuildBackend =
    caps.kind === "al-runner-v3"
      ? { kind: "al-runner-v3" }
      : // PR-479: the collapse is gone; a client run is stored and fingerprinted under its own name.
        { kind: caps.kind };

  // NOTE: a prior preflight here scanned [Test] codeunit sources for
  // `TestIsolation = Function;` and aborted session-isolation backends when
  // it was missing. That was factually wrong: `TestIsolation` is a
  // TestRunner-codeunit property in real BC (AL0223 if set on a
  // `Subtype = Test` codeunit) and cannot be verified by scanning test
  // sources — it's chosen by whichever TestRunner codeunit invokes the
  // tests. Removed; isolation is a TestRunner-side concern verified out of
  // band, not something Layer 4 checks.

  // R403: the parser first, on every path: arm-aware discovery parses each test file that holds a
  // `[Test]`, and the scan and digests below parse them again.
  await initParser();
  // R403: the TEST app's derived symbol set: the config's symbols, the test `app.json`'s own
  // (`buildBackend`, decided above). Read from disk: the snapshot below is the TARGET's.
  const testBuildSymbols = await effectiveBuildSymbols(
    cfg.testDir,
    cfg.preprocessorSymbols ?? [],
    undefined,
    buildBackend,
  );
  const discovery = await discoverTests(cfg.testDir, {
    ...(cfg.testsOnly !== undefined ? { only: cfg.testsOnly } : {}),
    buildSymbols: testBuildSymbols,
  });
  // R420: a test declaration discovery read and could not take (a header split by `#if`, R424) is
  // named, not dropped silently. A warning code, so no report field or caveat changes. Emitted
  // before bcdev's membership check, which refuses such a test as published-only.
  for (const w of discovery.warnings) emit({ type: "warning", code: w.code, message: w.message });
  // R403 phase B: R139's one read of the published test app, moved here from `testAppIdentity`
  // (below) so its compiled membership is known before the suite is fixed. Its warnings are still
  // emitted below, where they always were.
  const publishedRead = await fetchPublishedTestApp(cfg);
  // R403: which suite runs. al-runner compiles the tests itself from exactly `testBuildSymbols`, so
  // its suite is the FILTERED list. bcdev runs whatever test app was published, and only a compiled
  // package says which build that is (plan §3(b)): the env-tool `publishApps` file the lease hook
  // will publish when one is the test app, else the R139 download. With one, the FILTERED list runs
  // and must equal its compiled membership; without one, the UNFILTERED list runs, as before R403
  // (a compiled-out test there still meets R31's refusal at baseline), and the evidence record says
  // so. Phase C reports it: `tests-discovered` below carries `testBuildSymbols`, `excludedTests`
  // and the `tests-compiled-out` / `test-symbols-unverified` caveats.
  // R373/R486: what the env-tool hook will publish, read once here, before the lease. `undefined`
  // when no hook runs under a lease (and on al-runner, which publishes nothing).
  const envPublishes = isLocalRunner(buildBackend.kind) ? undefined : await envToolPublishes(cfg);
  const { evidence: testArmEvidence, deferredCheck: deferredTestAppCheck } = resolveTestArmEvidence(
    buildBackend.kind,
    publishedRead,
    discovery,
    envPublishes?.testApp,
  );
  const chosen = chooseTestSuite(discovery, testArmEvidence);
  const { armPolicyApplied } = chosen;
  // R745: `--exclude-test`, at this ONE point: after the suite is chosen (R403's membership check
  // reads `discovery`, so filtering earlier would trip TestAppDiffersError) and before everything
  // that reads the suite (`useSessionTests`, `tests-discovered`, the TestPage scan, the test scope,
  // the test-app identity). A name matching no test in THIS run's suite is refused here, before the
  // lease and any deploy.
  let tests = chosen.tests;
  // PR-212: one parse of the test app, read before the suite is narrowed (the company-write check needs it) and
  // shared with the TestPage scan and the digests below.
  const testFiles = await readTestAppSources(cfg.testDir);
  const testModel = buildTestAppModel(testFiles);
  const excludeTestRecords: { test: string; file: string; reason: "exclude-test" }[] = [];
  // R759: the same tests by `testKeyOf`, recorded on the run row for `lethal verify`.
  const excludeTestKeys: string[] = [];
  const companyWriteKeys: string[] = [];
  if (cfg.excludeTests !== undefined && cfg.excludeTests.length > 0) {
    const split = excludeNamedTests(chosen.tests, cfg.excludeTests);
    if (split.unmatched.length > 0) {
      throw new Error(
        `--exclude-test matched no test for ${split.unmatched.map((n) => `"${n}"`).join(", ")}. A name is Codeunit.Method (the codeunit's AL name, as the report lists tests), compared whole, ignoring case and double quotes, against the tests THIS run has: after --tests-only and the #if arm filter. Refusing rather than running with nothing excluded.`,
      );
    }
    if (split.kept.length === 0) {
      throw new Error(
        "every test in this run's suite was excluded by --exclude-test; nothing would run. Refusing rather than reporting every mutant as no-coverage.",
      );
    }
    tests = split.kept;
    for (const t of split.excluded) {
      if (t.file === undefined) {
        throw new Error(
          `--exclude-test: discovery gave no file for ${qualifiedTestName(t)}; refusing to record an exclusion without one.`,
        );
      }
      excludeTestRecords.push({ test: qualifiedTestName(t), file: t.file, reason: "exclude-test" });
      excludeTestKeys.push(testKeyOf(t));
    }
  }
  // PR-583 (R1292): `--bcdev-warm-up`, resolved here against the suite BEFORE `--exclude-test` (so an excluded test may
  // serve), with the same name matching; refused by name before the lease. Not part of `tests` or the fingerprint.
  let warmUpRef: TestMethodRef | undefined;
  if (cfg.bcdevWarmUp !== undefined) {
    if (!isBcdev(caps.kind)) {
      throw new Error(
        `--bcdev-warm-up is for the bcdev backend (not client mode); this run's backend is ${caps.kind}. Refusing rather than ignoring it.`,
      );
    }
    const [w, ...more] = excludeNamedTests(chosen.tests, [cfg.bcdevWarmUp]).excluded;
    if (w === undefined || more.length > 0) {
      throw new Error(
        `--bcdev-warm-up matched ${w === undefined ? "no test" : `${more.length + 1} tests`} for "${cfg.bcdevWarmUp}". A name is Codeunit.Method (the codeunit's AL name), compared whole, ignoring case and double quotes, against this run's tests after --tests-only and the #if arm filter (an --exclude-test test may serve).`,
      );
    }
    if (scanTestPageModel(testModel, [w]).size > 0) {
      throw new Error(
        `--bcdev-warm-up names ${qualifiedTestName(w)}, which may open a TestPage; the fenced session never sends such a test (R-236c). Name another test.`,
      );
    }
    // PR-583 review BLOCK 1: a BC run leaves Company-writing tests out by default (PR-212, R1113: one left a tier
    // answering 401 to every call); the warm-up runs before every baseline, so it may not bring one back silently.
    if (companyWriteMethods(testModel, [w]).length > 0 && cfg.keepCompanyTests !== true) {
      throw new Error(
        `--bcdev-warm-up names ${qualifiedTestName(w)}, which writes the Company table; a BC run leaves such tests out by default (R1113). Name another test, or pass --keep-company-tests.`,
      );
    }
    warmUpRef = w;
  }
  // PR-212 (R1113): on a BC backend, the test methods that write the Company table are left out by name, through
  // the same records as `--exclude-test`, unless `--keep-company-tests`. al-runner-v3 opens no BC tier: untouched.
  const companyWrites = isBcServer(caps.kind) ? companyWriteMethods(testModel, tests) : [];
  // PR-479: a client run switches no method off, so company-write methods are refused by name, never left out.
  if (isBcdevClient(caps.kind) && companyWrites.length > 0 && cfg.keepCompanyTests !== true) {
    throw new ClientModeRefusedError(
      "client-company-writes",
      `${companyWrites.length} test method(s) write the Company table (${companyWrites
        .slice(0, 5)
        .map((m) => qualifiedTestName(m.test))
        .join(
          ", ",
        )}${companyWrites.length > 5 ? ", ..." : ""}) and a client run leaves no method out. Pass --keep-company-tests to run them, or narrow the suite with --tests-only`,
    );
  }
  // PR-511 (479b): the static refusals of client coverage, before any op, deploy or publish: an OnRun that holds code
  // and a subscriber to a test-runner event not measured as seen. Then the id ranges the coverage op filters by.
  let clientCoverage: BatchScope["clientCoverage"];
  if (isBcdevClient(caps.kind) && isClientFencedMode(caps.coverage)) {
    assertNoOnRunCode(testFiles, new Set(tests.map((t) => t.codeunitId)));
    const rangesOf = async (dir: string): Promise<IdRange[]> =>
      parseIdRanges(
        JSON.parse(await readFile(join(dir, "app.json"), "utf8")) as Record<string, unknown>,
      );
    const targetRanges = await rangesOf(cfg.projectDir);
    clientCoverage = {
      idRanges: [...targetRanges, ...(await rangesOf(cfg.testDir))],
      targetRanges,
      testFiles,
    };
  }
  const companyLeftOut = cfg.keepCompanyTests === true ? [] : companyWrites;
  const companyRecords: { test: string; file: string; reason: "company-write" }[] = [];
  if (companyLeftOut.length > 0) {
    const out = new Set(companyLeftOut.map((m) => testKeyOf(m.test)));
    if (tests.every((t) => out.has(testKeyOf(t)))) {
      throw new Error(
        "every test in this run's suite writes the Company table and would be left out; nothing would run. Refusing rather than reporting every mutant as no-coverage. Pass --keep-company-tests to run them.",
      );
    }
    tests = tests.filter((t) => !out.has(testKeyOf(t)));
    for (const { test: t } of companyLeftOut) {
      if (t.file === undefined) {
        throw new Error(
          `company-write: discovery gave no file for ${qualifiedTestName(t)}; refusing to record an exclusion without one.`,
        );
      }
      companyRecords.push({ test: qualifiedTestName(t), file: t.file, reason: "company-write" });
      companyWriteKeys.push(testKeyOf(t));
    }
  }
  // §2c (i): the objects the left-out methods name. A no-coverage mutant in one is not measured (see `record`).
  // Set on every session, so a store reused by a later session never keeps an earlier one's set.
  setLeftOutReach(
    cfg.store,
    new Set(companyLeftOut.flatMap((m) => [...m.reach])),
    caps.coverage === "none",
  );
  // PR-144: the recheck's nested session runs exactly its targets' covering tests. Each runs alone under
  // method isolation, so leaving the others out cannot change what a kept test sees; under any other mode it
  // could, so it is refused. A name with no test is refused: a smaller suite than asked for is a wrong baseline.
  if (cfg.keepOnlyTests !== undefined) {
    if (cfg.backend.methodIsolation !== true) {
      throw new Error(
        "keepOnlyTests (the withheld-kill recheck, PR-144) needs a backend running method isolation: under any other mode a test left out could change what a kept test sees.",
      );
    }
    const want = new Set(cfg.keepOnlyTests);
    const kept = tests.filter((t) => want.has(qualifiedTestName(t)));
    const found = new Set(kept.map((t) => qualifiedTestName(t)));
    const missing = [...want].filter((n) => !found.has(n));
    if (missing.length > 0) {
      throw new Error(
        `keepOnlyTests (PR-144) matched no test for ${missing
          .slice(0, 5)
          .map((n) => `"${n}"`)
          .join(
            ", ",
          )}${missing.length > 5 ? ` and ${missing.length - 5} more` : ""} in this run's suite. Refusing rather than running a smaller suite than asked for.`,
      );
    }
    tests = kept;
  }
  // R488: the UNFILTERED list, every arm read: a look-alike al-runner would also select must be
  // excluded whether or not this session runs it. Given again to every worker below.
  cfg.backend.useDiscoveredTests?.(discovery.unfiltered);
  // R761: the transport is decided here, before the first deploy and the first backend process.
  await cfg.backend.decideTransport?.({ resume: cfg.resume !== undefined });
  // R557 (I3): the suite this session runs, and the tests kept in an `#if` arm discovery could not
  // decide: al-runner stops on a session-suite test it has no row for, except one of those. Given
  // again to every worker below.
  const undecidedKeptTests = discovery.excluded
    .filter((x) => x.reason === "preproc-undecided-kept")
    .map((x) => x.test);
  cfg.backend.useSessionTests?.(tests, undecidedKeptTests);
  // Discovery returns the whole list in one parse — 1,000+ per-item events at one instant would
  // be false granularity, not liveness (see events.ts's doc comment on `tests-discovered`).
  // R403 phase C. With no compiled evidence the unfiltered suite runs, so a `compiled-out` record
  // would claim a test was dropped that was in fact sent: only the undecided records are listed.
  // Each field rides the event only when non-empty, so an ordinary session's stream is unchanged.
  const excludedTests: ExcludedTestRecord[] = discovery.excluded
    .filter((x) => armPolicyApplied || x.reason === "preproc-undecided-kept")
    .map((x) => ({ test: qualifiedTestName(x.test), file: x.file, reason: x.reason }));
  // R745: the tests `--exclude-test` left out ride the same list, reason `exclude-test`.
  excludedTests.push(...excludeTestRecords, ...companyRecords);
  const unverifiedTestFiles = testArmEvidence.kind === "none" ? [...testArmEvidence.files] : [];
  // PR-197 (R1113 fix 2): the TestHttpRequestPolicy of every codeunit in the FINAL list, the one the baseline runs.
  // A nested recheck session (keepOnlyTests) does not repeat it; a failure never stops the run.
  let httpPolicy: HttpPolicySummary | undefined;
  let httpPolicyFailed: string | undefined;
  if (cfg.keepOnlyTests === undefined) {
    try {
      httpPolicy = await httpPolicyOf(cfg.testDir, tests);
    } catch (err) {
      httpPolicyFailed = err instanceof Error ? err.message : String(err);
    }
  }
  emit({
    type: "tests-discovered",
    tests,
    ...(testBuildSymbols.length > 0 ? { testBuildSymbols } : {}),
    ...(excludedTests.length > 0 ? { excludedTests } : {}),
    ...(unverifiedTestFiles.length > 0 ? { unverifiedTestFiles } : {}),
    ...(httpPolicy !== undefined ? { httpPolicy } : {}),
    ...(httpPolicyFailed !== undefined ? { httpPolicyFailed } : {}),
  });
  if (cfg.testsOnly !== undefined && cfg.testsOnly.length > 0) {
    emit({
      type: "warning",
      code: "tests-only-narrowed-baseline",
      message: `[lethal] --tests-only narrowed the baseline to ${tests.length} test(s) from ${cfg.testsOnly.length} pattern(s). A mutant whose killing test was excluded is reported SURVIVED — narrowing tests trades accuracy for speed, unlike --only.`,
    });
  }
  if (excludeTestRecords.length > 0) {
    emit({
      type: "warning",
      code: "exclude-test-narrowed-baseline",
      message: `[lethal] --exclude-test left ${excludeTestRecords.length} test(s) out of the run and they never run: ${excludeTestRecords.map((r) => r.test).join(", ")}. A mutant only they kill is reported SURVIVED or NO-COVERAGE.`,
    });
  }
  // PR-212 (R1113): names each method, its path and `commits`, and the opt-in. The main session only (a recheck repeats it).
  if (cfg.keepOnlyTests === undefined) {
    // Two codes: `company-write-tests-left-out` (they were left out) and `company-write-tests-kept`
    // (--keep-company-tests: they run). R736: no fixture under fixtures/ writes a company (parse and grep, PR-212), so
    // no BC gate leg sees either code.
    const kept = cfg.keepCompanyTests === true;
    const lines = companyWriteLines(companyWrites, kept, chosen.tests.length);
    if (lines.length > 0)
      emit({
        type: "warning",
        code: kept ? "company-write-tests-kept" : "company-write-tests-left-out",
        message: lines.join("\n"),
      });
  }
  if (tests.length === 0) throw new Error("no tests discovered");
  // PR-307 (R1168): the tests of the FINAL list (after --tests-only, the #if arm filter, --exclude-test and the
  // company-write leave-out) that can change with the session kind. Unset `ciSessionKind` with one of them is refused here,
  // before the TestPage scan, the lease work and every baseline or mutant run. The bcdev scan is H only: its TestPage tests
  // are refused and labelled already.
  // PR-479: a client run takes the TestPage and unreadable-source reasons too (it can open a TestPage); only headless bcdev is H only.
  const sessionKindSensitive = sessionKindSensitiveTests(testModel, tests, !isBcdev(caps.kind));
  if (sessionKindSensitive.length > 0) {
    if (cfg.ciSessionKind === undefined)
      throw new SessionKindUnsetError(sessionKindSensitive, cfg.configPath);
    emit({
      type: "tests-session-kind-sensitive",
      tests: sessionKindSensitive,
      backendSessionKind: backendSessionKind({
        bcdev: isBcdev(caps.kind),
        client: isBcdevClient(caps.kind),
        noClient: cfg.backend.noClient === true,
      }),
      ciSessionKind: cfg.ciSessionKind,
    });
  }
  // R-236c: before the run row and before any test is sent (status and quarantine checks run
  // earlier). In every bcdev coverage mode, since a hub-mode baseline would make the test green and
  // send it FENCED in the covering loop, and on a resume as well. Throws TestPageScanError when
  // source a test can reach cannot be read: an unread test is not sent.
  // R-278: one read of the test sources serves the scan and, where nothing is published (R-372),
  // the per-test digests `lethal verify` compares against, recorded on the run row below.
  // (The parser was initialised before discovery, R403.)
  // R-371: ONE parse of the test sources, shared by the scan and the digests.
  const testPageScan: ReadonlyMap<string, string> = isBcServer(caps.kind)
    ? scanTestPageModel(testModel, tests)
    : new Map();
  // PR-479: a client session can open a TestPage, so a bcdev-client run refuses none of them: they run, and are named
  // below (`client-ran-testpage-unscored`).
  const testPageRefused: ReadonlyMap<string, string> = isBcdevClient(caps.kind)
    ? new Map()
    : testPageScan;
  // PR-511 (amendment 1 item 6): with coverage on a TestPage method is scored, so nothing is "unscored" to warn about.
  if (isBcdevClient(caps.kind) && !isClientFencedMode(caps.coverage)) {
    const ran = tests.filter((t) => testPageScan.has(testKeyOf(t))).map(qualifiedTestName);
    if (ran.length > 0) {
      emit({
        type: "warning",
        code: "client-ran-testpage-unscored",
        message: `[lethal] ${ran.length} test(s) open a TestPage and ran in the client session: ${ran.join(", ")}. A headless run refuses them. How a TestPage test behaves in this backend's session is not measured, so what they do to a verdict is not scored.`,
      });
    }
  }
  const testPageRefusedNames = tests
    .filter((t) => testPageRefused.has(testKeyOf(t)))
    .map((t) => ({ qualifiedName: qualifiedTestName(t), method: t.method }));
  // R585: this session's test scope (every discovered test the baseline is given, by key), recorded
  // on the run and compared with the history source's. A TestPage-refused test stays in it: the
  // same test app refuses it in every session alike.
  const sessionTestScope = [...new Set(tests.map(testKeyOf))].sort();
  if (testPageRefusedNames.length > 0) {
    emit({
      type: "tests-testpage-refused",
      tests: testPageRefusedNames.map((t) => t.qualifiedName),
    });
  }
  // PR-36 (R1048, upstream #8160): on al-runner-v3 only (on BC the refusal is BC's own, which R35's
  // `tests-permission-refused` names), the tests al-runner passes that BC would refuse under the Restrictive
  // default. A label for the report; nothing here changes what runs or how it is scored.
  if (!isBcServer(caps.kind) && (await testAppInstallsPermissionsMock(cfg.testDir))) {
    const restrictive = restrictiveDefaultAtRisk(testModel, tests);
    if (restrictive.length > 0)
      emit({ type: "tests-restrictive-default-at-risk", tests: restrictive });
  }

  // R139 check 2: ask the server what test app it holds BEFORE measuring, so a stale one is named
  // in seconds rather than after a full baseline round trip. Reports, never refuses — check 1 owns
  // the refusal, on the server's own words. See `published-test-app.ts`.
  // R247: it also returns this session's test-app identity, recorded on the run and compared by
  // `--resume` and `--skip-known-survivors`.
  // C02-06 decision 8: the source is read ONCE into a snapshot, hashed, and generation parses that
  // snapshot rather than the disk, so the first hash is of the bytes generation consumed by
  // construction (review r1: a separate earlier read let an edit undone before the last read slip
  // through). Hashed again after the last batch is prepared (below), which brackets the per-batch
  // copies of the uninstrumented files; recorded only when the two agree.
  // R205: `runFromCli` hands over the snapshot it took before anything else read the source (the
  // `--changed-since` lines, the coverage guard); a caller that did not is read here, before the
  // first reader below (`testAppIdentity`). An unreadable source refuses the run
  // (`SourceSnapshotUnreadableError`): every batch copies its files and `app.json` from this one
  // snapshot, so each compiles exactly the hashed bytes.
  const sourceSnapshot = cfg.source ?? (await readTargetSource(cfg.projectDir));
  // R738: the target's declared object ids, for the stale-member refusal at each baseline.
  const sessionTargetIds = targetObjectIdsOf(
    [...sourceSnapshot].map(([p, b]) => [p, b.toString("utf8")] as const),
  );
  // R629: a warning only, once per session; it changes no deploy decision.
  const nestedWarning = nestedProjectWarning(cfg.projectDir);
  if (nestedWarning !== undefined) {
    emit({ type: "warning", code: "nested-project", message: nestedWarning });
  }
  // R680: the server's generation, read ONCE, before the first guard ask. The run row records it, a
  // resume compares it, and the lease is asked at it, so a restart after this read is refused by the
  // server itself (`generation-changed`) before anything is deployed. No lease: no server, none.
  const sessionGeneration =
    cfg.lease !== undefined ? await cfg.lease.serverGeneration() : undefined;
  if (sessionGeneration === "") {
    throw new LeaseUnavailableError(
      "the harness reported an empty serverGeneration, so this session cannot record which server generation it runs on, nor ask the lease at one (R680)",
    );
  }
  // R969: the database id, read right after the generation. Recorded on the run row; a resume
  // across a generation change carries verdicts only when it is unchanged.
  const sessionDatabaseId =
    cfg.lease?.databaseId !== undefined ? await cfg.lease.databaseId() : undefined;
  if (sessionDatabaseId === "") {
    throw new LeaseUnavailableError(
      "the harness reported an empty databaseId, so this session cannot record which database it runs on (R969)",
    );
  }
  // PR-559 (R1280): the BC build and the LethAL Control version, read right after the generation, by app id only
  // (R433). Every BC session records what it can read, on its run row and its report; a resume of a session WITH A
  // LEASE refuses a prior that recorded others or none. Not readable leaves it undefined, recorded NULL, and such a
  // resume refuses that too (unknown is not equal).
  const sessionBuild = isBcServer(caps.kind) ? await readSessionBuild(cfg.backend) : {};
  // PR-606 (review M3): the prune's control check before the baseline, not after it (pruneBatchOf checks again).
  if (cfg.bcReachPrune !== undefined) {
    if (sessionBuild.controlVersion === undefined)
      throw new BcReachPruneRefusedError(
        "bc-reach-prune-control-too-old",
        `the LethAL Control version could not be read (${sessionBuild.why ?? "not a BC server"})`,
      );
    assertReplayControlVersion(sessionBuild.controlVersion);
  }
  // Review S3: said NOW, not hours later at --resume: a leased session whose build is unknown cannot be resumed.
  if (cfg.lease !== undefined && sessionBuild.why !== undefined) {
    emit({
      type: "warning",
      code: "bc-build-unknown",
      message: `[lethal] the BC build or the LethAL Control version could not be read (${sessionBuild.why}); this run records it as unknown, and a later --resume of it will be refused (R1280). Run to the end, or fix the read and start fresh.`,
    });
  }
  // R-372: the digests come from the same read, so they describe the body the server RUNS.
  const {
    testAppHash,
    bytesHash: testAppBytesHash,
    testDigests,
    testDigestParts,
    testDigestDependencies,
    closedWorld: pendingClosedWorld,
    openWorldWhy,
  } = await testAppIdentity(
    cfg,
    publishedRead,
    tests,
    testModel,
    emit,
    // R403 phase B: R139's source-to-source comparison filters both sides alike.
    armPolicyApplied ? testBuildSymbols : undefined,
    sourceSnapshot,
    envPublishes !== undefined,
  );
  // R389: the session's closed-world answer, bound into every test-app hash it reads or records.
  const sessionClosedWorld = pendingClosedWorld?.guard.closedWorld ?? OPEN_WORLD;
  // R389: a closed-world run's identity is recorded PENDING (unmatchable) until its
  // post-execution recheck confirms it; a run killed before that never supplies a baseline, and
  // supplies a verdict only through R601's rule (`resumableTestApp`).
  const recordedTestAppHash = (h: string): string =>
    pendingClosedWorld !== undefined ? `${h}${PENDING_SUFFIX}` : h;
  // R495: the identity resume, history and the R192 snapshot may use, `undefined` unless proven.
  // A hook session proves it after the hook, under the lease (below); this read may be outgoing.
  const provenTestAppHash =
    envPublishes === undefined &&
    testAppHash !== undefined &&
    (await provenWithoutHook(cfg, buildBackend.kind, publishedRead))
      ? testAppHash
      : undefined;
  // PR-476: its within-session twin (`hashPackage` form; for al-runner the same `source:` identity).
  // Set together with `testAppHash` by `reportPublishedTestApp`, so defined whenever it is proven.
  const provenTestAppBytes = provenTestAppHash === undefined ? undefined : testAppBytesHash;
  if (
    envPublishes === undefined &&
    !isLocalRunner(buildBackend.kind) &&
    publishedRead.kind === "bytes" &&
    servedWithoutSource(publishedRead.bytes)
  ) {
    emit({ type: "warning", code: "test-app-identity-unproven", message: SOURCE_LESS_UNPROVEN });
  }
  // R496: al-runner has no lease and no server, so its dependency fingerprint (its app.json and
  // package folders) is complete here and is recorded with the run row. Every other session takes
  // it under the lease (below).
  let alRunnerTestApp: TestAppIdentity | undefined;
  if (
    provenTestAppHash !== undefined &&
    provenTestAppBytes !== undefined &&
    isLocalRunner(buildBackend.kind)
  ) {
    const got = await takeTestAppDependencies(cfg, "not-published", sourceSnapshot);
    if ("deps" in got) {
      alRunnerTestApp = { hash: provenTestAppHash, bytesHash: provenTestAppBytes, deps: got.deps };
    } else
      warnTestAppDependenciesUnproven(
        emit,
        `its dependencies could not be fingerprinted: ${got.why}`,
      );
  }
  const sourceSymbols = cfg.preprocessorSymbols ?? [];
  const sourceHashAtGeneration = hashSourceSnapshot(sourceSnapshot, sourceSymbols);
  // PR-556 (R1279): the TEST project's source, hashed the same way on every backend, so a hybrid run can refuse a v3
  // report made from another test source. A test dir that cannot be read leaves it unrecorded, which the hybrid gate
  // refuses by name; no other reader depends on it.
  const testSnapshot = await readTargetSource(cfg.testDir).catch(() => undefined);
  const testSourceHash =
    testSnapshot === undefined ? undefined : hashSourceSnapshot(testSnapshot, []);
  // PR-558 (N9): the same test source as a CONTENT set of its .al files, and, when this run fetched the published
  // test app (bcdev), the set BC will actually run. A package that cannot be read or has no source leaves it unset.
  const testAlSetHash =
    testSnapshot === undefined
      ? undefined
      : alSourceSetSha256(
          [...testSnapshot].filter(([rel]) => isAlSourceEntry(rel)).map(([, b]) => b),
        );
  // PR-558 review S1: on a hook session the pre-lease read may be the OUTGOING build. The test app that will run is
  // the hook's own test-app file (its after-lease read-back proves those bytes run, R495); a hook with no test-app
  // file leaves the hash unset, so the hybrid gate refuses rather than compare against the outgoing build.
  const servedTestAppBytes = testAppBytesThatRun(envPublishes, publishedRead);
  const publishedTestAlSetHash =
    servedTestAppBytes === undefined
      ? undefined
      : (() => {
          try {
            return publishedAlSourceSetSha256(servedTestAppBytes);
          } catch {
            return undefined;
          }
        })();
  // R214: the EFFECTIVE symbols (config plus app.json), read from the same snapshot generation
  // parses. Recorded on the run and compared by history, resume and marks: a key names a site
  // within one build.
  // R377: the backend is decided once (above, with R392's measured set), and the same value
  // reaches generation below.
  const backendName = buildBackend.kind;
  // R586 (plan r2 §10): the run row's `runner_build` and `runMayLend` step 1's session side.
  const v3Build = await runnerBuildOf(cfg.backend, caps.kind);
  const lendingSession: LendingSession = {
    backend: backendName,
    // R857: part of what lends, so a run under --isolate-tests lends nothing to a default run, and
    // the other way, by the one check every lend passes.
    runnerBuild:
      v3Build !== undefined
        ? lendingRunnerBuild(cfg.backend, v3Build)
        : cfg.killLedger === false // PR-472: bcdev only (refused elsewhere); a default run stays undefined
          ? NO_KILL_LEDGER_BUILD_TAG
          : undefined,
  };
  // R886: the v3 settings a resume must find unchanged; undefined on a backend with none.
  const resumeInputs = await resumeInputsOf(cfg.backend);
  const buildSymbols = await effectiveBuildSymbols(
    cfg.projectDir,
    cfg.preprocessorSymbols ?? [],
    sourceSnapshot,
    buildBackend,
  );
  // R-300b: the al-runner coverage index evaluates `#if` arms under this same set. Structural,
  // like `usePlatformAppsDir`: a backend without it builds no such index.
  handBuildSymbols(cfg.backend, buildSymbols);
  const symbolsWarning = marksSymbolsWarning(
    marksUnderOtherSymbols(cfg.equivalenceMarks ?? [], buildSymbols),
    buildSymbols,
  );
  if (symbolsWarning !== undefined) {
    emit({ type: "warning", code: "equivalence-marks-build-symbols", message: symbolsWarning });
  }

  // R47: computed for EVERY run, not just a resuming one — a run that does not record its own
  // fingerprint cannot be resumed later, and the run worth resuming is precisely the one nobody
  // knew would abort.
  const fingerprintBase: SessionFingerprintInput = {
    // PR-556 (R1279): a hybrid run's digest names its v3 report, audit size and seed, so it resumes only a run that
    // gated and drew exactly as it will (build review S3: another draw would refuse at merge, after the whole run).
    ...(hybridPlan !== undefined
      ? {
          hybrid: JSON.stringify([
            hybridPlan.given.inputSha256,
            hybridPlan.given.audit,
            hybridPlan.given.seed,
          ]),
        }
      : {}),
    projectDir: cfg.projectDir,
    testDir: cfg.testDir,
    backend: backendName,
    skipKnownSurvivors: cfg.skipKnownSurvivors ?? false,
    // R325: always in the digest, so a run keyed under another scheme never matches.
    identityScheme: IDENTITY_SCHEME,
    // R354: ALWAYS passed, so no run recorded before R354 (no mode in its digest) can match.
    coverageMode: caps.coverage,
    selectorIds: cfg.selectorIds,
    ...(cfg.backend.isolatesTests === true ? { isolateTests: true } : {}),
    ...(cfg.backend.noClient === true ? { noClient: true } : {}), // R907
    ...(cfg.backend.methodIsolation === true ? { methodIsolation: true } : {}),
    ...(cfg.backend.isolationAuto === true ? { isolationAuto: true } : {}), // R896
    ...(cfg.backend.environmentChoice !== undefined
      ? { v3Environment: cfg.backend.environmentChoice.value }
      : {}), // R938
    ...(cfg.backend.license !== undefined ? { v3License: cfg.backend.license.sha256 } : {}), // R956
    ...(cfg.backend.companies !== undefined ? { v3Companies: cfg.backend.companies } : {}), // PR-282
    ...(cfg.backend.stopGroups === true ? { v3StopGroups: true } : {}), // PR-256
    ...(cfg.backend.loginReplay === true ? { v3LoginReplay: true } : {}), // PR-402
    ...(cfg.only !== undefined ? { only: cfg.only } : {}),
    // R221: in the fingerprint for exactly the reason `only` is. Two runs with different
    // exclusions deployed different mutant sets, and a resume that carried verdicts across an
    // exclusion change would report them as this run's own measurement.
    ...(cfg.exclude !== undefined ? { exclude: cfg.exclude } : {}),
    // R127: part of the fingerprint for the same reason `only` is — two runs that deployed
    // different mutant sets are not resumable into one another, and a resume that carried
    // verdicts across an operator-scope change would report them as this run's own measurement.
    // PR-209 (M6): `--profile slim` with no other exclusion IS the older default set, so it keeps
    // the older digest (no key) and resumes, and compares with, every older store.
    ...(resolvedOperators !== undefined && !slimIsOlderDefault
      ? { operators: resolvedOperators }
      : {}),
    // Issue #19: a different line scope deployed a different mutant set.
    ...(cfg.lines !== undefined ? { lines: cfg.lines } : {}),
    ...(cfg.testsOnly !== undefined ? { testsOnly: cfg.testsOnly } : {}),
    // R745: the tests actually left out (matched, discovered spelling), only when non-empty.
    ...(excludeTestRecords.length + companyRecords.length > 0
      ? { excludeTests: [...excludeTestRecords, ...companyRecords].map((r) => r.test) }
      : {}),
    // C02-06, R214: the EFFECTIVE symbols (config plus app.json), so an app.json change also
    // breaks a resume.
    ...(buildSymbols.length > 0 ? { preprocessorSymbols: buildSymbols } : {}),
    // R900: only when non-empty (the function drops an empty list too), so older digests stand.
    ...(cfg.assemblyProbingPaths !== undefined
      ? { assemblyProbingPaths: cfg.assemblyProbingPaths }
      : {}),
    // R403: the test app's derived set, which can change while the target's does not (plan §3(e)).
    // Only when some test file in scope holds a directive line: without one no symbol set can
    // change the suite, so the pre-R403 digest is kept.
    ...(testBuildSymbols.length > 0 && discovery.anyDirective ? { testBuildSymbols } : {}),
    // R403: only when the arm policy changed the suite this session runs, or kept a file it could
    // not decide. The policy is applied on al-runner and on bcdev with compiled evidence; on the
    // no-evidence path the unfiltered suite runs, so the digest is unchanged there.
    // R420: `tree-v1` whenever the tree finder returned a test the regex did not, whether or not
    // the arm policy was applied: the no-evidence path runs that test too.
    // R424: `split-v1` whenever a discovered test is an arm of a split-header procedure.
    ...testDiscoveryMarker(
      armPolicyApplied && discovery.excluded.length > 0,
      discovery.treeOnlyTests.length > 0,
      discovery.splitTests.length > 0,
    ),
  };
  // PR-209 (M6): a run with no operator narrowing carries the marker; the same input WITHOUT it is
  // the digest an older default run recorded, so `resolveResume` can name that store.
  // PR-303: the prune flag is in the digest only when on, so a flag-off run keeps every digest. The same
  // digest with the flag the other way names the store of a run the flag change must refuse to resume.
  // PR-340: the carry-walk knob is in the digest only when OFF on al-runner-v3 (default on), so a walk-on
  // run keeps every digest; the same digest with the knob the other way names the store a change must refuse.
  const carryApplies = isLocalRunner(caps.kind);
  // PR-347: `refusedCutTail` (PR-297) is on unless `false`; the key is in the digest only when on. A backend with no such
  // getter (every other backend) has `undefined` here and never gets the key or the cross-flag search.
  const cutTailOn = cfg.backend.refusedCutTail === true;
  // PR-472: `--no-kill-ledger` (bcdev only, checked above); in the digest only when on.
  const ledgerOffOn = cfg.killLedger === false;
  // PR-466: `--tier-slowdown-stop` (bcdev only, checked above); in the digest only when on.
  const slowdownStopOn = cfg.tierSlowdownStop === true;
  const fingerprintWith = (
    prune: boolean,
    carryOn: boolean = carryWalk,
    cutTail: boolean = cutTailOn,
    ledgerOff: boolean = ledgerOffOn,
    slowdownStop: boolean = slowdownStopOn,
  ) =>
    sessionFingerprint({
      ...fingerprintBase,
      ...(ledgerOff ? { killLedgerOff: true as const } : {}), // PR-472
      ...(slowdownStop ? { tierSlowdownStop: true as const } : {}), // PR-466
      ...(cutTail ? { v3RefusedCutTail: true as const } : {}), // PR-297
      ...(prune ? { v3ReachPrune: true as const } : {}),
      ...(carryApplies && !carryOn ? { v3CarryWalkOff: true as const } : {}),
      ...(carryApplies && !carrySkip ? { v3CarrySkipOff: true as const } : {}), // PR-410
      ...(resolvedOperators === undefined ? { defaultOperators: 2 as const } : {}),
    });
  // PR-556 (R1279): the verdict-moving al-runner-v3 settings, named as resume's fingerprint names them (the one list
  // of what can move a v3 verdict), recorded on the report so a hybrid run can prove its configuration. A key is
  // present only when on, as in the fingerprint; the record's presence says the settings were recorded.
  const v3Settings: Readonly<Record<string, string | boolean>> | undefined =
    caps.kind === "al-runner-v3" // PR-556 v3Settings: recorded for a v3 run only
      ? {
          ...(fingerprintBase.isolateTests === true ? { isolateTests: true } : {}),
          ...(fingerprintBase.noClient === true ? { noClient: true } : {}),
          ...(fingerprintBase.methodIsolation === true ? { methodIsolation: true } : {}),
          ...(fingerprintBase.isolationAuto === true ? { isolationAuto: true } : {}),
          ...(fingerprintBase.v3Environment !== undefined
            ? { v3Environment: fingerprintBase.v3Environment }
            : {}),
          ...(fingerprintBase.v3License !== undefined
            ? { v3License: fingerprintBase.v3License }
            : {}),
          ...(fingerprintBase.v3Companies !== undefined
            ? { v3Companies: fingerprintBase.v3Companies }
            : {}),
          ...(fingerprintBase.v3StopGroups === true ? { v3StopGroups: true } : {}),
          ...(fingerprintBase.v3LoginReplay === true ? { v3LoginReplay: true } : {}),
          ...(cutTailOn ? { v3RefusedCutTail: true } : {}),
          ...(reachPrune ? { v3ReachPrune: true } : {}),
          ...(!carryWalk ? { v3CarryWalkOff: true } : {}),
          ...(!carrySkip ? { v3CarrySkipOff: true } : {}),
          ...(ledgerOffOn ? { killLedgerOff: true } : {}),
        }
      : undefined;
  const configFingerprint = fingerprintWith(reachPrune);
  const otherPruneFingerprint = fingerprintWith(!reachPrune);
  const otherCarryFingerprint = fingerprintWith(reachPrune, !carryWalk);
  const olderDefaultFingerprint =
    resolvedOperators === undefined
      ? sessionFingerprint({
          ...fingerprintBase,
          ...(cutTailOn ? { v3RefusedCutTail: true as const } : {}),
          ...(reachPrune ? { v3ReachPrune: true as const } : {}),
          ...(carryApplies && !carryWalk ? { v3CarryWalkOff: true as const } : {}),
          ...(carryApplies && !carrySkip ? { v3CarrySkipOff: true as const } : {}), // PR-410
          ...(ledgerOffOn ? { killLedgerOff: true as const } : {}), // PR-472
          ...(slowdownStopOn ? { tierSlowdownStop: true as const } : {}), // PR-466
        })
      : undefined;
  const resolvedResume = resolveResume(
    cfg,
    backendName,
    configFingerprint,
    caps.coverage,
    provenTestAppHash,
    emit,
    buildSymbols,
    testPageRefusedNames,
    envPublishes !== undefined,
    lendingSession,
    {
      resourceKey,
      openWorldWhy,
      serverGeneration: sessionGeneration,
      ...(sessionDatabaseId !== undefined ? { databaseId: sessionDatabaseId } : {}),
      // PR-559: compared only for a BC session with a lease (the same condition the read had).
      ...(cfg.lease !== undefined && isBcServer(caps.kind) ? { build: sessionBuild } : {}),
    },
    resumeInputs,
    olderDefaultFingerprint,
    { otherPruneFingerprint, reachPrune },
    carryApplies ? { otherCarryFingerprint, carryWalk } : undefined,
    tests,
    // PR-347: only al-runner-v3 (the getter exists there and only there), and only with a recorded build.
    cfg.backend.refusedCutTail !== undefined && v3Build !== undefined
      ? {
          otherFingerprint: fingerprintWith(reachPrune, carryWalk, !cutTailOn),
          otherRunnerBuild: lendingRunnerBuild(cfg.backend, v3Build, !cutTailOn),
          on: cutTailOn,
        }
      : undefined,
    // PR-472: bcdev only; the flag is refused elsewhere.
    isBcdev(caps.kind)
      ? {
          otherFingerprint: fingerprintWith(reachPrune, carryWalk, cutTailOn, !ledgerOffOn),
          killLedgerOff: ledgerOffOn,
        }
      : undefined,
    // PR-466: bcdev only; the flag is refused elsewhere.
    isBcdev(caps.kind)
      ? {
          otherFingerprint: fingerprintWith(
            reachPrune,
            carryWalk,
            cutTailOn,
            ledgerOffOn,
            !slowdownStopOn,
          ),
          stopOn: slowdownStopOn,
        }
      : undefined,
  );
  // PR-606 (review S3): a run measured in the prune's planned calls never carries into a run without them (a prune run
  // refuses any resume itself, in the CLI).
  if (resolvedResume !== undefined && cfg.store.hasPruneShadow(resolvedResume.runId))
    throw new BcReachPruneRefusedError(
      "bc-reach-prune-resume",
      `run ${resolvedResume.runId} ran under LETHAL_BC_REACH_PRUNE (planned calls), so its verdicts are not carried into this run; drop the resume flag`,
    );

  const runId = cfg.store.createRun({
    ...(resumeInputs !== undefined ? { resumeInputs } : {}), // R886
    identityScheme: IDENTITY_SCHEME,
    buildSymbols,
    // R585: the tests this session's baseline is given; history lends only to a session whose
    // tests are all in it.
    testScope: sessionTestScope,
    // R759: and what it was narrowed by, always written (empty lists mean "nothing left out"), so
    // `lethal verify` can tell a test this run left out from a new one.
    testNarrowing: {
      testsOnly: cfg.testsOnly ?? [],
      excludeTests: excludeTestKeys,
      ...(companyWriteKeys.length > 0 ? { companyWrites: companyWriteKeys } : {}),
    },
    // R586: a v3 run records its build; `runMayLend` lends it only to that build.
    ...(lendingSession.runnerBuild !== undefined
      ? { runnerBuild: lendingSession.runnerBuild }
      : {}),
    coverageMode: caps.coverage,
    // R391: rule 1's "same source" fact, recorded with the row so no mutant row exists without it.
    generationSourceSha256: sourceHashAtGeneration,
    // R360: the group `finishRun` prunes installed bundles within, with the run's app id.
    ...(resourceKey !== undefined ? { resourceKey } : {}),
    // R680: the generation this session runs on (read before the guard ask, the lease asked at it).
    ...(sessionGeneration !== undefined ? { serverGeneration: sessionGeneration } : {}),
    // R969: and the database id, from the same moment.
    ...(sessionDatabaseId !== undefined ? { databaseId: sessionDatabaseId } : {}),
    // PR-559 (R1280): the BC build and the control version, from the same moment; a resume compares both.
    ...(sessionBuild.bcBuild !== undefined ? { bcBuild: sessionBuild.bcBuild } : {}),
    ...(sessionBuild.controlVersion !== undefined
      ? { controlVersion: sessionBuild.controlVersion }
      : {}),
    // R492: an env-tool session records its test app only once the read-back after the hook is
    // proven installed (below), never the pre-lease read, which can hold the OUTGOING one.
    // R495: any other session records it only when proven, and the flag with it.
    // R496: and with its dependency fingerprint. Only al-runner has one here; a bcdev session
    // records all three under the lease, after its fingerprint is taken there.
    ...(alRunnerTestApp !== undefined
      ? {
          testAppHash: recordedTestAppHash(alRunnerTestApp.hash),
          testAppProven: true,
          testAppDeps: alRunnerTestApp.deps,
        }
      : {}),
    ...(testDigests !== undefined ? { testDigests } : {}),
    ...(testDigestParts !== undefined ? { testDigestParts } : {}),
    projectPath: cfg.projectDir,
    backend: backendName,
    configFingerprint,
    // Authoritative backends: whatever lands here is corrected below (3d) once the real
    // compiled version is known, so there's no need to read app.json twice — "0.0.0.0" is a
    // harmless placeholder there. Non-authoritative (deploy:"none") backends never get that
    // correction (see readAppVersionBestEffort's doc comment), so fall back to the project's
    // own app.json version instead of the placeholder when the caller didn't already supply one.
    appVersion:
      cfg.appVersion ??
      (isBcServer(caps.kind) ? undefined : readAppVersionBestEffort(sourceSnapshot)) ??
      "0.0.0.0",
  });
  // PR-606 (delta review 1): the run's own marker, written before any mutant and never caught, so the resume refusal
  // and history's lending filter (hasPruneShadow) hold even when every per-mutant record fails (M2 makes those warnings).
  if (cfg.bcReachPrune !== undefined)
    cfg.store.recordPruneShadow({
      runId,
      mutantId: "",
      siteKey: PRUNE_RUN_MARKER,
      mode: "run",
      payload: { mode: cfg.bcReachPrune.mode, doubleReplay: cfg.bcReachPrune.doubleReplay },
    });
  // stream-started: the header event, carrying the run's own id. Emitted HERE, immediately after
  // `createRun()`, because this is the only point in the function with both `runId` and
  // `STREAM_SCHEMA_VERSION` in scope — `runId` does not exist before this line.
  //
  // NOT literally `events[0]` in every session: `run-configured` and `tests-discovered` (and,
  // when `--resume` is given, `resolveResume`'s own warning/`resume-resolved`) are ALL emitted
  // earlier, deliberately — they are facts this session already has (the config it was given, the
  // tests it found) that do not depend on `runId`, and the `tests.length === 0` / a bad `--resume`
  // throw BEFORE `createRun()` runs at all, i.e. before a run row — and so before a real `runId` —
  // exists. Making `stream-started` truly first would mean creating the run row before those
  // checks, which would leave an orphaned, resumable-but-empty run row in the store for a session
  // that never got past "no tests discovered" — a real, if narrow, behavioural change with
  // `--resume` consequences, not a pure event-ordering one. Deferred to the team rather than made
  // unilaterally; see the test below for exactly what precedes it in the minimal case.
  emit({ type: "stream-started", streamSchemaVersion: STREAM_SCHEMA_VERSION, runId });

  // `SessionReport.timings`' per-phase costs (`deploy`/`baseline`/`mutants` scale differently — see
  // that field's doc comment) are folded from the `phase-left` events emitted below, not tracked in
  // local accumulators any more (event-stream refactor, spec 2026-08-05 §A) — only the session
  // total needs a local clock, since `totalMs` never rides an event of its own.
  const sessionStartedMs = monoNow();
  // R912: the `--time-budget` clock starts with the session, and is shared by every batch.
  const clockMs = cfg.clockMs ?? monoNow;
  // R955: always one: with no `--time-budget` it is unlimited until a SIGTERM or SIGINT spends it,
  // and then the run stops through the same checks and writes its report (time-budget-reached).
  const timeBudget = new TimeBudget(
    cfg.timeBudgetSeconds ?? Number.POSITIVE_INFINITY,
    clockMs(),
    clockMs,
  );
  // PR-277 (R1158, amendment 1): the first signal spends the budget and stops a recheck in progress gracefully (its
  // nested budget); the second aborts it and closes the daemons, so nothing the report waits on can hang.
  const recheckStop = new AbortController();
  const recheckAbort = new AbortController();
  cleanups.push(
    (cfg.registerStopSignal ?? registerProcessStopSignal)(
      () => {
        timeBudget.stop();
        recheckStop.abort();
      },
      () => {
        recheckAbort.abort();
        cfg.backend.closeDaemons?.().catch(() => {});
      },
    ),
  );
  onChurn.stop = (s) => {
    emit({
      type: "warning",
      code: "al-runner-v3-daemon-churn",
      message: `[lethal] al-runner-v3-daemon-churn: lane ${s.lane}'s serve daemon closed ${s.closes} times in a row with no mutant finished anywhere in the session, so the budget is spent: no mutant or batch starts after the ones in flight. Read its serve-daemon-closed events for the refusal that keeps closing it (PR-250)`,
    });
    timeBudget.stopForChurn(s);
  };
  // PR-466 (R1228): the tier-slowdown monitor. bcdev sessions only (al-runner builds none); the probes of
  // `runNamedMutants` never receive it. It reads the reference from the store, so a --resume sees its prior run's.
  const slowdownMonitor: TierSlowdownMonitor | undefined = isBcdev(caps.kind)
    ? new TierSlowdownMonitor({
        reference: storeReference(cfg.store, runId, resolvedResume?.runId),
        scoredSeq: () => lastScoredSeq,
        snapshotId: () => cfg.store.windowMark(runId).snapshotId,
        now: monoNow,
        psi: cfg.tierSlowdownHost?.psi ?? (() => readPsiCpuAvg60()),
        load1: cfg.tierSlowdownHost?.load1 ?? (() => readLoad1()),
        stopMode: cfg.tierSlowdownStop === true,
        onTrigger: (stop) => {
          if (cfg.tierSlowdownStop === true) {
            onTierSlowdownStop(
              {
                store: cfg.store,
                runId,
                timeBudget,
                emit,
                renewWindow: () => leaseSession?.degradedWindow,
              },
              stop,
            );
          } else {
            onTierSlowdownShadow(emit, cfg.tierSlowdownLine ?? ((l) => console.warn(l)), stop);
          }
        },
        // r5 amendment 1: in BOTH modes, the first hot window the PSI guard suppressed; it changes nothing.
        onGuarded: (g) => emit({ type: "tier-slowdown-guarded", ...g }),
        // PR-589 (R1293): the server1 suspend log, read at most every 10 s; a test may inject its own.
        sleep: cfg.tierSlowdownHost?.sleep ?? cachedSleepJudge(),
        ...(cfg.tierSlowdownHost?.wallNow !== undefined
          ? { wallNow: cfg.tierSlowdownHost.wallNow }
          : {}),
      })
    : undefined;
  emit({ type: "phase-entered", phase: "generate" });
  const generateStartedMs = monoNow();
  const {
    files: generatedFiles,
    duplicateObjects,
    skipped: notInstrumentedFiles,
    totalFiles: totalAlFiles,
    excludedByOnly,
    excludedByExclude,
    excludedByOperator,
    excludedByLines,
    declarativeSites: declarativeSiteFiles,
    hangRefused,
    reservedIdentityEntries,
    refusedFiles,
    preprocExcluded,
    buildSymbols: generatedSymbols,
    carryHidden,
    dependencyReportSources,
    dependencySourceSha256,
  } = await generateMutationSet(cfg.projectDir, {
    ...(cfg.only !== undefined ? { only: cfg.only } : {}),
    ...(cfg.exclude !== undefined ? { exclude: cfg.exclude } : {}),
    ...(cfg.excludeOperators !== undefined && cfg.excludeOperators.length > 0
      ? { excludeOperators: cfg.excludeOperators }
      : resolvedOperators !== undefined
        ? { operators: resolvedOperators }
        : {}),
    ...(cfg.profile !== undefined ? { profile: cfg.profile } : {}),
    ...(cfg.lines !== undefined ? { lines: cfg.lines } : {}),
    ...(cfg.exactSites !== undefined ? { exactSites: cfg.exactSites } : {}),
    ...(sourceSnapshot !== undefined ? { source: sourceSnapshot } : {}),
    preprocessorSymbols: sourceSymbols,
    backend: buildBackend,
    emit,
    // R565: the backend's own package folders (al-runner-v3's `packagesDir`), then the config's
    // (bcdev and envtool: `packageCachePath`).
    dependencyPackageDirs: [
      ...(cfg.backend.dependencyPackageDirs?.() ?? []),
      ...(cfg.dependencyPackageDirs ?? []),
    ],
  });
  // R826: a warning only, once per session, and only for a BC tier: it changes no deploy decision.
  // R875: from the real emitted text; the list also names a batch's suspect in a quarantine.
  const largeMethods = isBcServer(caps.kind)
    ? largeMethodsOf(generatedFiles, (name) => operatorTiers.get(name))
    : [];
  const foldWarning = largeMethodWarning(largeMethods);
  if (foldWarning !== undefined) {
    emit({ type: "warning", code: "large-method", message: foldWarning });
  }
  // R442: before any mutant row, so a run that dies earlier holds no verdict and stays NULL.
  cfg.store.setCarryHidden(runId, carryHidden);
  // R565: likewise, so a run that dies before it carries nothing by rule 1.
  cfg.store.setDependencySourceSha256(runId, dependencySourceSha256);
  // R374: numbered once over the whole run, here and not inside `generateMutationSet`'s file loop,
  // which then held one entry per mutant until its end (R400). Still inside the generate phase.
  // `identityOrdinalsOf`'s numbering, from entries kept long enough to read the twins below.
  const identityEntries = runIdentityEntries(
    generatedFiles,
    operatorTiers,
    reservedIdentityEntries,
  );
  const identityOrdinals = numberIdentityOrdinals(identityEntries);
  // PR-171 (R1122): the confirm filter runs HERE, after the ordinals above were numbered over the
  // FULL generated set, so a twin keeps the ordinal the v3 report holds. Never before the numbering
  // (that is `exactSites`' place, and the two are refused together). Every refusal is made before
  // anything is deployed.
  let excludedByConfirm = 0;
  let allFiles = generatedFiles;
  // PR-556 (R1279): R1, R2, R4, R5, R6 against the v3 report, before anything is deployed. R3 needs BC's build and
  // runs before the first batch; R7 after each batch's baseline.
  const hybridFacts: HybridRunFacts | undefined =
    hybridPlan === undefined
      ? undefined
      : {
          v3: v3FactsOf(hybridPlan),
          bc: {
            backend: caps.kind,
            scope: scopeOfRun({
              only: cfg.only,
              exclude: cfg.exclude,
              operators: resolvedOperators,
              lines: cfg.lines,
              preprocessorSymbols: cfg.preprocessorSymbols,
              testsOnly: cfg.testsOnly,
              excludeTests: cfg.excludeTests,
              sourceSha256: sourceHashAtGeneration,
              dependencySourceSha256,
              identityScheme: IDENTITY_SCHEME,
            }),
            testSourceSha256: testSourceHash,
            coverageMode: caps.coverage,
            // bcdev's mutants run on the fenced web-service path (GuiAllowed=No), whatever the baseline's mode.
            guiAllowed: false,
            // The same digest the report records (below), over the same numbered entries.
            numberingDigest: numberingDigestOf(identityEntries, identityOrdinals),
            publishedTestAlSetSha256: publishedTestAlSetHash, // PR-558 (N9)
          },
        };
  if (hybridFacts !== undefined) checkHybridRun(hybridFacts);
  if (confirmPlan !== undefined) {
    assertSameScope(
      scopeOfReport(confirmPlan.report),
      scopeOfRun({
        only: cfg.only,
        exclude: cfg.exclude,
        operators: resolvedOperators,
        lines: cfg.lines,
        preprocessorSymbols: cfg.preprocessorSymbols,
        testsOnly: cfg.testsOnly,
        excludeTests: cfg.excludeTests,
        sourceSha256: sourceHashAtGeneration,
        dependencySourceSha256,
        identityScheme: IDENTITY_SCHEME,
      }),
    );
    const narrowed = narrowToConfirmed(
      generatedFiles,
      identityOrdinals,
      tierOf,
      confirmPlan.given.selected,
    );
    allFiles = narrowed.files;
    excludedByConfirm = narrowed.excluded;
  }
  // R391: which tuples have a twin in their FILE, from exactly the set the ordinals number. A fact
  // of the run, written before any mutant row (known-survivor and stranded rows included): an
  // interrupted run's rows undercount it. `carryCurrent` is this session's side of every carry.
  const twinTuples = twinSitesOf(identityEntries);
  cfg.store.setTwinTuples(runId, twinTuples);
  // R443: the numbering OUTPUT's digest. With `twinTuples` and `carryHidden` it is what an
  // equivalence mark's proof is checked against, and what `lethal explain` prints into one.
  const numberingDigest = numberingDigestOf(identityEntries, identityOrdinals);
  cfg.store.setNumberingDigest(runId, numberingDigest);
  const carryCurrent: CurrentCarrySide = {
    hash: sourceHashAtGeneration,
    twins: new Set(twinTuples),
    dependencyHash: dependencySourceSha256,
    refused: new Set(),
  };
  // R214: fail loudly if the set recorded on the run (above) and the set generation enumerated
  // under ever diverge; today both read the same snapshot.
  if (!sameBuildSymbols(generatedSymbols, buildSymbols)) {
    throw new BuildSymbolsDivergedError(buildSymbols, generatedSymbols);
  }
  const generateMutationSetMs = monoNow() - generateStartedMs;
  // R307 section 3 (fail closed, I3), R442: the coarse tuples of every site this run numbered no
  // ordinal for. A mutant matching one is not skipped by history, not carried by resume and takes
  // no equivalence mark this run (`isCarryDisabled`); its key is still written. Undefined when
  // nothing is disabled.
  const carryDisabled = carryHidden.tuples.length > 0 ? new Set(carryHidden.tuples) : undefined;
  // R442: a resume also distrusts what the RESUMED run hid: the union, never this run's alone
  // (which would let a repaired refusal's twins carry). Other hidden files refuse the resume.
  let resumeState = resolvedResume;
  if (resolvedResume !== undefined) {
    const prior = resolvedResume.carryHidden;
    if (!sameHiddenFiles(prior.files, carryHidden.files)) {
      throw new Error(
        `--resume: run ${resolvedResume.runId} hid ${describeHiddenFiles(prior.files)} whole from identity numbering, and this run hides ${describeHiddenFiles(carryHidden.files)}. A file hidden in one run and not the other moves its twins' ordinals, so a recorded key can name another mutant (R442). Drop the resume flag to run from scratch.`,
      );
    }
    const union = new Set([...prior.tuples, ...carryHidden.tuples]);
    // PR-505: when the resumed run numbered exactly as this session did (R443's digest, the hidden tuples and the
    // twin sites, all known and equal), every recorded key names the same site, so R307's refusal is not needed on
    // resume. A `--lines` resume hides every site outside its range, and without this its in-range twins never
    // carry. Any missing or different fact keeps the refusal (fail closed).
    const keepRefusal = !numberingUnchanged(
      {
        digest: resolvedResume.priorNumberingDigest,
        hidden: prior.tuples,
        twins: resolvedResume.recorded.twins,
      },
      { digest: numberingDigest, hidden: carryHidden.tuples, twins: carryCurrent.twins },
    );
    if (union.size > 0 && !keepRefusal) {
      emit({
        type: "warning",
        code: "resume-numbering-unchanged",
        message: `[lethal] --resume: run ${resolvedResume.runId} numbered this scope exactly as this session does (the same numbering digest, ${union.size} hidden tuple(s) and twin sites), so mutants sharing a tuple with a site neither run numbered may carry (PR-505; R307 still applies to history and equivalence marks).`,
      });
    }
    resumeState = {
      ...resolvedResume,
      index: {
        ...resolvedResume.index,
        ...(union.size > 0 && keepRefusal ? { carryDisabled: union } : {}),
        // R391: the resumed run's generation facts against this session's.
        carryRule: { recorded: resolvedResume.recorded, current: carryCurrent },
      },
    };
    // PR-595 (R1298): the link a later resume walks to compare baseline grades across every carried run.
    cfg.store.setResumedFrom(runId, resolvedResume.runId);
  }
  // R298: objects declared inside, or after, a #if object wrapper, by the line map's own rule.
  // Passed to BOTH `coverageFilter` calls so no coverage mode and no fallback scores their mutants.
  // R-300b: per coverage path. On al-runner an admitted wrapped file is scored, and a key two
  // files declare is refused by the sentence the index prints (C1).
  // R497: on bcdev the BC shape rule under this build's arms admits the measured wrapped shapes,
  // and a key two compiled files declare is refused there too.
  const bcArms = new Map(
    isBcServer(backendName)
      ? allFiles.map((f) => [f.root, evaluateArms(f.root, f.source, buildSymbols)] as const)
      : [],
  );
  // R654 S1 (plan r1 I1): the wrapped-file rule this session's backend gets, never its kind.
  const wrappedRule = wrappedRuleFor(backendName);
  const coverageRefused: ReadonlyMap<string, string> = new Map([
    ...coverageRefusedObjects(
      allFiles,
      wrappedRule,
      isBcServer(backendName)
        ? (f) => bcArms.get(f.root) ?? evaluateArms(f.root, f.source, buildSymbols)
        : undefined,
    ),
    ...duplicateObjects,
  ]);
  const barredFiles = carryBarredFiles(allFiles, wrappedRule, bcArms);
  const carryBarred = (m: MutantManifestEntry): boolean =>
    barredFiles.has(m.file.replaceAll("\\", "/"));
  // R92: raw site count (every spec that made it into an instrumentable file) vs the DEPLOYED
  // count once per-file dedup (`dedupeSpecs`) collapses same-site operator collisions into one
  // winner — the same collapse `writeInstrumentedProject` runs at compile time, per file (identity
  // is per-file, never project-wide — see `dedupeSpecs`'s doc comment). Computed once, up front,
  // rather than summed from each batch's manifest as batches compile: batches are file-disjoint
  // (`planArtifacts` splits at file granularity), so a project-wide per-file dedup here yields the
  // exact same total dedup would produce per batch, and it is available at the moment this phase
  // ends rather than only after every artifact has compiled.
  const siteCount = allFiles.reduce((n, f) => n + f.specs.length, 0);
  // Deduped ONCE per file, here, and both counts below derived from that same list: `dedupeSpecs`
  // is pure and cheap, but running it twice invited the two counts to drift apart if one call site
  // ever changed and the other did not.
  const dedupedSpecsByFile = allFiles.map((f) => dedupeSpecs(f.specs, tierOf));
  const deployedCount = dedupedSpecsByFile.reduce((n, specs) => n + specs.length, 0);
  // R196: counted over the SAME deduped specs as `deployedCount`, in the same place, so the two
  // can never disagree about what "deployed" means. Not counted from scored outcomes: a
  // quarantine truncates those and the number would silently shrink.
  const hangCapableCount = dedupedSpecsByFile.reduce(
    (n, specs) => n + specs.filter((s) => s.hangCapable !== undefined).length,
    0,
  );
  emit({
    type: "mutation-set-generated",
    siteCount,
    deployedCount,
    hangCapableCount,
    totalFiles: totalAlFiles,
    instrumentableFiles: allFiles.length,
    notInstrumentedFiles,
    declarativeSiteFiles,
    preprocExcludedFiles: preprocExcluded,
    excludedByOnly,
    excludedByExclude,
    excludedByOperator,
    ...(cfg.lines !== undefined ? { excludedByLines } : {}),
    ...(confirmPlan !== undefined ? { excludedByConfirm } : {}),
    // R307: no looseTuples in the stream: they are a carry detail, not report data.
    ...(refusedFiles.length > 0
      ? {
          refusedFiles: refusedFiles.map((r) => ({
            file: r.file,
            shape: r.shape,
            ...(r.objects !== undefined ? { objects: r.objects } : {}),
            ...(r.lines !== undefined ? { lines: r.lines } : {}),
            kinds: r.kinds,
            sites: r.sites,
            ...(r.carryDisabled !== undefined ? { carryDisabled: r.carryDisabled } : {}),
          })),
        }
      : {}),
    // R447: present only when non-empty, like `refusedFiles`.
    ...(hangRefused.length > 0 ? { hangRefusedFiles: hangRefused } : {}),
    // R274: the source the report's positions refer to, for `lethal explain --project`. The
    // GENERATION hash, not `runs.generation_source_sha256`, which is withheld when the source
    // changed mid-run: the positions still refer to the bytes generation parsed.
    sourceSha256: sourceHashAtGeneration,
    ...(testSourceHash !== undefined ? { testSourceSha256: testSourceHash } : {}), // PR-556
    ...(sessionBuild.bcBuild !== undefined ? { bcBuild: sessionBuild.bcBuild } : {}), // PR-559
    ...(sessionBuild.controlVersion !== undefined
      ? { controlVersion: sessionBuild.controlVersion }
      : {}), // PR-559
    ...(testAlSetHash !== undefined ? { testAlSetSha256: testAlSetHash } : {}), // PR-558
    ...(publishedTestAlSetHash !== undefined
      ? { publishedTestAlSetSha256: publishedTestAlSetHash }
      : {}), // PR-558
    ...(v3Settings !== undefined ? { v3Settings } : {}), // PR-556
    // R443: the run's numbering facts, for equivalence marks and `lethal explain`.
    numberingDigest,
    twinSites: twinTuples,
    carryHidden: { tuples: [...carryHidden.tuples], files: [...carryHidden.files] },
    // R565: what was read from the dependency packages, and the digest the carry rule compares.
    dependencyReportSources,
    dependencySourceSha256,
  });
  // R196: announced BEFORE deployment (spec §5.3), not after scoring. A warning at the end would
  // satisfy a presence check while being useless to the person it is for. Built-in operators now
  // REFUSE these sites, so only a plug-in operator's tag can raise this warning.
  //
  // The message states what is true in THIS build, not spec §5.3's own wording. §5.3's text
  // promises that an over-budget mutant ends the BC session regardless of `--stop-hung-sessions`,
  // and that is not yet the case: `RunOpts` carries no per-dispatch stop control (§5.1), and
  // `BcDevMcpBackend.runMany` (`bcdev-backend.ts`) still reads the construction-time
  // `stopHungSessions` global for every dispatch, unconditionally. With that flag off, a
  // hang-capable mutant strands its tier exactly as any other timeout does, same as before this
  // plan. §5.3's own wording lands together with §5.1's forced stop and §5.2's backend-capability
  // gate, in the plan that implements them (B2). See this plan's self-review.
  if (hangCapableCount > 0) {
    emit({
      type: "warning",
      code: "hang-capable-sites-deployed",
      message: `${hangCapableCount} hang-capable mutant(s) deployed: each sits where an enclosing loop's condition reads the variable it writes, so it may run past its budget. With --stop-hung-sessions off, such a mutant strands this tier exactly as any other timeout does.`,
    });
  }
  // PR-315 (GitHub #52): once per session, before any deployment, bcdev with the stop off.
  if (isBcdev(backendName) && cfg.stopHungSessions !== true) {
    emit({
      type: "warning",
      code: "stop-hung-sessions-off",
      message: `--stop-hung-sessions is off: ${STOP_HUNG_SESSIONS_OFF_TEXT}`,
    });
  }
  // PR-472: the warning code is the caveat `buildReport` raises from it.
  if (cfg.killLedger === false) {
    emit({
      type: "warning",
      code: "kill-ledger-off" satisfies Caveat,
      message:
        "--no-kill-ledger is on: covering tests run in the no-ledger order, so R1174's re-walk is not needed, but a kill can take more tests to reach. Verdicts may differ from the default in either direction: this run uses one fixed order (narrowest first, then name), the same for every mutant and free of earlier kills; the default reorders by earlier kills. killingTest and cost also move. History, --resume and snapshots are not shared with a default run (PR-472).",
    });
  }
  emit({ type: "phase-left", phase: "generate", elapsedMs: generateMutationSetMs });
  // PR-461 (R826): a BC call bears only so many guard checks; refused by name before any publish. On
  // the deployed set (after --confirm narrows it), and before R48's refusal: it is the more specific.
  if (isBcServer(caps.kind)) assertMethodGuards(allFiles, (name) => operatorTiers.get(name));
  // R48: refuse an unscoped run on a large project BEFORE anything is published. See
  // `LARGE_RUN_MUTANT_THRESHOLD` for why this refuses rather than warns.
  assertRunSizeAcceptable({
    mutantCount: siteCount,
    fileCount: allFiles.length,
    narrowed:
      cfg.only !== undefined ||
      resolvedOperators !== undefined ||
      cfg.lines !== undefined ||
      confirmPlan !== undefined,
    allowLargeRun: cfg.allowLargeRun ?? false,
  });
  const artifacts = planArtifacts(allFiles, {
    ...(cfg.maxGuardsPerBatch !== undefined ? { maxGuardsPerBatch: cfg.maxGuardsPerBatch } : {}),
    emit,
  });

  // R47: the configured floor for a mutant run's time budget — see `SessionConfig.mutantTimeoutMs`.
  const minMutantBudgetMs = cfg.mutantTimeoutMs ?? MIN_MUTANT_BUDGET_MS;
  const baselineTimeoutMs = cfg.baselineTimeoutMs ?? BASELINE_TIMEOUT_DEFAULT;
  // R821: a stop needs a request still open to send it on. A baseline test that runs past the ceiling
  // can be cut by the hosting gateway first: no stop is sent, and the run quarantines.
  const baselineCeilingMs = cfg.groupRuns?.requestCeilingMs ?? REQUEST_CEILING_MS;
  if (isBcdev(caps.kind) && baselineTimeoutMs + STOP_GRACE_MS > baselineCeilingMs) {
    emit({
      type: "warning",
      code: "baseline-timeout-over-ceiling",
      message: `[lethal] --baseline-timeout-ms ${baselineTimeoutMs} plus the ${STOP_GRACE_MS} ms stop grace is over the ${baselineCeilingMs} ms request ceiling. On a hosted server the gateway can cut a hung baseline test's call before LethAL can stop it: the run then quarantines, and the operation stays on the server until an NST restart.`,
    });
  }
  // R517: before the first run; every worker gets the same pair below. al-runner --server starts
  // its daemon with the larger of the two as its one in-run stop.
  cfg.backend.useMutantBudgetFloor?.(minMutantBudgetMs, baselineTimeoutMs);
  // R948: a backend that runs calls ahead of the loop below checks the same stop state, and its
  // memory guard stops the session through the budget (R955's path).
  cfg.backend.useStopHandle?.({
    spent: () => timeBudget.exhausted,
    // PR-250: the churn guard's stop is a spent budget, never `signalled` (it kills nothing); a real signal,
    // before or after it, still is one.
    signalled: () => timeBudget.signalled,
    stopForMemory: (info) => timeBudget.stopForMemory(info),
  });
  // R198: group runs, on a backend that has the call. `undefined` is the sequential loop.
  const groupRuns = resolveGroupRuns({
    groupRuns: cfg.groupRuns,
    backend: cfg.backend,
    minMutantBudgetMs,
    emit,
  });

  const outcomes: SessionOutcome[] = []; // store durability + Task 3 bookkeeping — see `record()`
  const testCosts: TestCostsAcc = new Map(); // PR-247: emitted as `test-costs` before `session-finished`
  // A scan-refused test does not pass, even when every batch carries and no baseline runs (R-236c
  // run 002, review r1 #3); the report fold reads the same fact from `tests-testpage-refused`.
  let baselineGreenOverall = testPageRefusedNames.length === 0;
  // R671: the worker fan-out is gone; `workers > 1` is refused by name below. The floor lets a
  // direct runSession caller pass 1.5 and run as 1; 2.5 is refused either way. The CLI only
  // accepts integers.
  const workers = Math.max(1, Math.floor(cfg.workers ?? 1));
  // Layer 5C-A Task 8, Task 10 (design §G, preconditions): bcdev (authoritative) is single-flight
  // in 5C-A — the single `LC Mutation Active` row is not lease-protected against concurrent
  // RunMutant calls, so two workers racing activate()/run() against the same container could
  // silently cross-attribute a verdict to the wrong mutant. Cross-process safety (a real lease)
  // is 5C-B; for now this must fail loudly rather than let it happen.
  if (isBcServer(caps.kind) && workers > 1) {
    throw new Error(
      `runSession: workers=${workers} > 1 is rejected for an authoritative (${caps.kind}) backend in Layer 5C-A — the single LC Mutation Active row is not lease-protected against parallel RunMutant calls (cross-process safety is 5C-B).`,
    );
  }
  // R766 (b): the v3 backend runs `--workers N` as N serve lanes of ONE backend: the compile proof, the
  // selector binding and `compilePlainCheck` (R461) stay the owner's, once. Asked here, after
  // `decideTransport` (above): the transport and the §6 Sleep rule decide whether it may run.
  let v3Lanes: readonly ExecutionBackend[] | undefined;
  if (caps.kind === "al-runner-v3" && workers > 1) {
    if (workers > MAX_V3_WORKERS) {
      throw new Error(
        `al-runner-v3-workers-cap: --workers ${workers} is above the cap of ${MAX_V3_WORKERS} (R766).`,
      );
    }
    const parallel = asParallelOwner(cfg.backend);
    if (parallel === undefined) {
      throw new Error(
        `al-runner-v3-workers-refused: --workers ${workers} > 1 needs a v3 backend that can run lanes (R766).`,
      );
    }
    const why = parallel.parallelRefusal();
    if (why !== undefined) throw new Error(why);
    v3Lanes = parallel.lanes(workers);
  }
  // Session-scoped: threads each reserved app version into the next reservation so versions
  // stay strictly increasing within one session even when the clock doesn't advance (or a
  // conflict retry re-stamped above something newer than the clock would produce).
  let lastIssuedVersion: string | undefined;
  // R461: the unmutated build is compiled at most once per session, at the first compile failure.
  const plainBuild = firstCallOnly(checkPlainBuild);
  // R325: the history filter runs per batch; its scheme warning is said once per session.
  let historySchemeWarned = false;
  let historyBackendWarned = false;
  let historySymbolsWarned = false;
  // R354: likewise for its coverage-mode warning.
  let historyCoverageModeWarned = false;
  // R247: likewise for its test-app warning.
  let historyTestAppWarned = false;
  // R486: the test app the history filter compares. On an env-tool session it becomes the one
  // read back after the hook published the test apps (below), never the pre-lease read.
  // R495: always the PROVEN identity, `undefined` (matches nothing) when unproven.
  // R496: the hash AND the dependency fingerprint, set only under the lease, after the step that
  // takes the fingerprint there (below), so history and the R192 snapshot compare that value.
  let historyTestApp: TestAppIdentity | undefined;
  // R442: likewise for its untrusted-run and hidden-files warnings.
  let historyCarryWarned = false;
  // R585: likewise for its test-scope warning.
  let historyTestScopeWarned = false;
  // R1281 (PR-561): likewise for its BC-build warning.
  let historyBcBuildWarned = false;

  // Layer 5C-B1 (design §6 step 1): acquire the machine-global lease BEFORE the first deploy —
  // outside the try/finally below, since a failed acquire has nothing to release. Everything from
  // here on (publish fence, heartbeat, fenced RunMutant, release) hangs off this one lease.
  let leaseSession: LeaseSession | undefined;
  /**
   * Layer 5C-B1 (design §5): re-seeds the backend's op-seq counter before the ONE retry a
   * `pre-dispatch-rejected` run earns — see `LeaseSession.resyncOpSeq`. Built here, once, so
   * BOTH `runOnce` call sites that dispatch against `cfg.backend` (the baseline loop and, via
   * `runMutantsOnBackend`, the per-mutant loop) carry it. A call site without it would send a
   * stale-high `opSeq` on that retry, be refused `reason:"lease-invalid"`, and be indistinguishable
   * at the client from genuine lease loss — falsely quarantining a healthy session.
   *
   * That used to be a hypothetical for the BASELINE site, guarded by "safe only while the backend
   * reports `coverage: "procedure"`, since the baseline then never takes the fenced RunMutant
   * path". **R58 spends that guard.** Under `coverage: "fenced"` the baseline goes through
   * `RunMutantWithCoverage` — the same fenced action, on the same lease, consuming the same
   * server-side op-seq sequence — so every baseline test now claims an op, can be refused
   * `lease-invalid`, and participates in the same reconciliation the mutant loop does
   * (`classifyLeaseVerdict` -> `handleBaselineLeaseOutcome` immediately below the call).
   * Nothing at the call site would record that dependency, so it is simply passed.
   */
  let resyncSessionOpSeq: (() => Promise<void>) | undefined;
  ({ leaseSession, resyncOpSeq: resyncSessionOpSeq } = await openLeaseScope({
    // R680: the lease is asked at the generation recorded on the run row, never at a second read: the
    // server grants only at the generation it holds, so a restart since is refused `generation-changed`.
    lease:
      cfg.lease !== undefined && sessionGeneration !== undefined
        ? { ...cfg.lease, serverGeneration: async () => sessionGeneration }
        : cfg.lease,
    backend: cfg.backend,
    safety,
    store: cfg.store,
    runId,
    quarantineStore,
    resourceKey,
    nowIso,
    emit,
    scoredSeq: () => lastScoredSeq,
    slowdownWindow: () => slowdownMonitor?.stop,
  }));
  if (leaseSession !== undefined) {
    const ending = leaseSession;
    cleanups.push(() => ending.end());
  }
  // R26: the permission canary's measured verdict for THIS session, or `undefined` when no canary
  // was configured (al-runner; every in-memory-backend unit test). Declared out here so it reaches
  // `buildReport` at the very end — the whole point is that it survives into `--out` JSON and gets
  // repeated after the score, not that it flashes past once in stderr.
  let permissionCanary: PermissionCanaryResult | undefined;
  let failing = false; // R-496: an error is already unwinding through the teardown
  let failure: { readonly error: unknown } | undefined; // R508: that error, warned if lost

  try {
    if (cfg.lease !== undefined) {
      // R19: the one publish that CAN happen under the lease, happening under it.
      //
      // Publishing the target's test apps before the lease leaves a window in which a concurrent
      // LethAL session republishes one mid-run. Nothing detects that: the attestation fence covers
      // the TARGET artifact, not the test app, so the swap is invisible to every verdict this run
      // then produces. Held under the lease, no other session is running at all.
      //
      // The CONTROL-APP publish is NOT here and cannot be — `AcquireLease` is an action on the
      // control app and the lease row lives in its own table, so there is no lease to hold until it
      // is published. R19's "move both under the lease" is impossible for that half by construction.
      //
      // Inside the same try/finally as everything else the lease guards (this IS that try, and
      // this is the first statement in it), and inside the publication fence (R232). A failure
      // the server answered and refused (`isConfirmedTerminalPublishFailure`) is tombstoned, so
      // the `finally` releases the lease. Any other failure (a timeout, a killed tool, a lost
      // connection) cannot prove the publish stopped: the fence leaves its marker set and
      // quarantines the tier, `finish()` then sees the marker and keeps the lease, and the
      // session latches so teardown makes no further call on the tier.
      const hook = cfg.afterLeaseAcquired;
      if (hook !== undefined && leaseSession !== undefined) {
        const session = leaseSession;
        await runLeaseHook({
          run: () => session.publish(hook),
          safety,
          emit,
          who: "afterLeaseAcquired",
          what: "afterLeaseAcquired (R19 test-app publish)",
        });
      }
    }
    // R373/R486: the hook above published the test app this session runs, so the pre-lease read
    // may describe the OUTGOING one. Read it back under the lease, with R139's own read; nothing
    // can republish before the tests run. `envPublishes` is defined only when the hook ran.
    let readBack: PublishedTestSources | undefined;
    let readBackProof: { readonly proven: true } | { readonly why: string } | undefined;
    // R496: the read-back's dependency fingerprint, taken after the hook it awaited.
    let readBackDeps: { readonly deps: string } | { readonly why: string } | undefined;
    if (envPublishes !== undefined) {
      const afterRead = await fetchPublishedTestApp(cfg);
      const after = await reportPublishedTestApp(
        cfg,
        afterRead,
        tests,
        emit,
        armPolicyApplied ? testBuildSymbols : undefined,
      );
      readBack = after.sources;
      // R492: the SERVED package is this run's test app only with proof it is the installed one
      // (`proveReadBack`); a served hash alone once recorded P2 for a run that measured P1.
      readBackProof = await proveReadBack(cfg, envPublishes, after.sources);
      if (after.sources.kind === "source-less" && "why" in readBackProof) {
        emit({
          type: "warning",
          code: "test-app-identity-unproven",
          message: SOURCE_LESS_UNPROVEN,
        });
      }
      // PR-476: the identity is the c2 form (`after.testAppHash`); `after.packageHash` is its
      // `hashPackage` twin, which the within-session drift check compares. Defined together.
      const proven =
        "proven" in readBackProof && after.packageHash !== undefined
          ? after.testAppHash
          : undefined;
      // R496: proof covers the whole closure: this fingerprint checks every extension in it
      // installed, including the ones the hook did not publish. From the served package's
      // manifest (F8), under the lease and after the hook (the race is impossible by order).
      if (proven !== undefined) {
        readBackDeps =
          afterRead.kind === "bytes"
            ? await takeTestAppDependencies(cfg, afterRead.bytes, sourceSnapshot)
            : { why: "the test app read back after the hook has no package bytes" };
      }
      const identity: TestAppIdentity | undefined =
        proven !== undefined &&
        after.packageHash !== undefined &&
        readBackDeps !== undefined &&
        "deps" in readBackDeps
          ? { hash: proven, bytesHash: after.packageHash, deps: readBackDeps.deps }
          : undefined;
      // R486/R492: the row records the test app that ran, or NULL ("unknown"), never the outgoing
      // one and never an unproven one. R496: with its dependency fingerprint, or nothing.
      cfg.store.setRunTestAppHash(
        runId,
        identity?.hash ?? null,
        identity !== undefined,
        identity?.deps ?? null,
      );
      // The history filter runs per batch, after this. `undefined` matches no finished run, so
      // nothing is skipped (fail closed).
      historyTestApp = identity;
      // R492, fail closed: the resume was resolved before the lease WITHOUT its test app
      // (`testAppAfterHook`). Its verdicts stand only if this read-back is proven and equals the
      // test app the resumed run PROVED it measured (R495: its recorded hash and its proven flag).
      // An older row without the flag is refused. First after the hook, before and independent of
      // every digest check.
      if (resolvedResume !== undefined) {
        const prior = cfg.store.getRun(resolvedResume.runId);
        const recorded = prior?.testAppHash ?? null;
        const reason =
          after.packageHash === undefined
            ? "the test app could not be read back after the env-tool hook published publishApps"
            : "why" in readBackProof
              ? `the test app read back now (${after.packageHash}) is not proven to be what runs: ${readBackProof.why}`
              : recorded === null || prior?.testAppProven !== true
                ? `that run's test app was ${TEST_APP_UNPROVEN} (no recorded identity, or no proof: its proof failed, or it could not read installed versions)`
                : recorded !== proven
                  ? `the test app proven to run now is a different one (${proven})`
                  : undefined;
        if (reason !== undefined) {
          throw new TestAppRepublishedError(
            cfg.resume === "last" ? "--resume" : `--resume-run ${String(cfg.resume)}`,
            recorded,
            withOldFormClause(reason, recorded, proven),
          );
        }
      }
    }
    // R403 phase B (plan §3(b)): on an env-tool session the test app that RUNS is the
    // `publishApps` file the hook above just published, not the pre-lease R139 download, which can
    // hold the outgoing package. Its compiled membership is checked here, under the lease and
    // before the first baseline, so a valid replacement passes whatever the server held before.
    if (deferredTestAppCheck !== undefined) {
      await checkPublishedTestAppFile(deferredTestAppCheck, discovery);
    }
    // R373: the env-tool run's digests, from the read-back, recorded only with proof it is what
    // runs; otherwise exactly one `test-digests-unavailable` warning, and the row stays NULL.
    if (envPublishes !== undefined && readBack !== undefined && readBackProof !== undefined) {
      // A proof implies a readable read-back, so `unavailable` only narrows the type. R498: a lost
      // dependency fingerprint is named BEFORE a proven source-less read-back's "no AL source".
      const got =
        "why" in readBackProof
          ? readBackProof
          : readBackDeps !== undefined && "why" in readBackDeps
            ? {
                why: `the test app's dependencies could not be fingerprinted, so an edit to one would not be seen: ${readBackDeps.why}`,
              }
            : readBack.kind === "unavailable" || readBack.kind === "source-less"
              ? { why: readBack.why }
              : await digestsOf(
                  cfg,
                  readBack,
                  tests,
                  testModel,
                  sourceSnapshot,
                  readBackDeps?.deps,
                );
      if ("why" in got) warnNoTestDigests(emit, got.why);
      else cfg.store.setRunTestDigests(runId, got.digests, got.parts);
    }

    // R496 (plan step 3): every session's test-app identity is its hash AND its dependency
    // fingerprint, and a session WITHOUT a hook takes that fingerprint HERE, under the lease, never
    // from the pre-lease walk: another lease holder may have published a dependency while this
    // session waited. Before the batch loop, so before any carry, history skip or snapshot reuse.
    if (envPublishes === undefined) {
      if (isLocalRunner(buildBackend.kind)) {
        // No lease and no server: taken before the run row and recorded with it.
        historyTestApp = alRunnerTestApp;
      } else if (provenTestAppHash !== undefined) {
        const got =
          publishedRead.kind === "bytes"
            ? await takeTestAppDependencies(cfg, publishedRead.bytes, sourceSnapshot)
            : { why: "the served test-app package was not read" };
        // F9: the pre-lease digests' `D` part must equal the value taken here. Compared, and the
        // run invalidated, BEFORE any usable identity is published or a resume authorised.
        // The FULL fingerprint, never the parts' 16-hex diagnostic prefix (R-496 review).
        const pre = testDigestDependencies;
        const why =
          "why" in got
            ? `its dependencies could not be fingerprinted under the lease: ${got.why}`
            : pre !== undefined && pre !== got.deps
              ? `a dependency changed while this session waited for the lease (its digests were taken over dependencies ${pre}, and under the lease they are ${got.deps})`
              : undefined;
        if (why === undefined && "deps" in got && provenTestAppBytes !== undefined) {
          cfg.store.setRunTestAppHash(
            runId,
            recordedTestAppHash(provenTestAppHash),
            true,
            got.deps,
          );
          historyTestApp = {
            hash: provenTestAppHash,
            bytesHash: provenTestAppBytes,
            deps: got.deps,
          };
        } else {
          // In one step: no identity, no digests, one warning; `historyTestApp` stays undefined.
          cfg.store.setRunTestAppHash(runId, null, false, null);
          if (testDigests !== undefined) {
            cfg.store.clearRunTestDigests(runId);
            warnNoTestDigests(
              emit,
              `${why}, so neither its digests nor its test-app identity describe what runs (R496)`,
            );
          } else {
            warnTestAppDependenciesUnproven(emit, String(why));
          }
        }
      }
    }
    // R496 (F1): a requested resume carries only from a run that proved the SAME identity: hash and
    // dependency fingerprint, for every session kind. An unproven session refuses (any kind, as
    // R495's post-hook rule does), and so does a run that recorded no fingerprint.
    if (resolvedResume !== undefined) {
      const prior = cfg.store.getRun(resolvedResume.runId);
      const reason =
        historyTestApp === undefined
          ? "this session's test app is not proven: a dependency changed while it waited for the lease, or could not be read"
          : prior?.testAppProven !== true ||
              !resumableTestApp(
                prior.testAppHash,
                historyTestApp.hash,
                prior.resourceKey,
                resourceKey,
              )
            ? `that run's test app was ${TEST_APP_UNPROVEN}, or another one`
            : prior.testAppDeps === null
              ? "it recorded no dependency fingerprint (it ran before R496, or its fingerprint could not be taken)"
              : prior.testAppDeps !== historyTestApp.deps
                ? `the test app's dependencies changed (${prior.testAppDeps}, now ${historyTestApp.deps}) (or LethAL changed how it fingerprints System, R1230: a run recorded before it cannot be resumed; start a fresh run)`
                : undefined;
      if (reason !== undefined) {
        throw new TestAppRepublishedError(
          cfg.resume === "last" ? "--resume" : `--resume-run ${String(cfg.resume)}`,
          prior?.testAppHash ?? null,
          withOldFormClause(reason, prior?.testAppHash, historyTestApp?.hash),
        );
      }
    }
    // R969: only now, with every resume check passed (the post-hook and R496 ones above included),
    // does the session say it carries verdicts across a lease reset.
    if (resolvedResume?.leaseResetWarning !== undefined) {
      emit({
        type: "warning",
        code: "resume-across-lease-reset",
        message: resolvedResume.leaseResetWarning,
      });
    }

    // R26: run it EXACTLY ONCE, here — after the lease is acquired above (the canary drives the
    // platform test runner through the same `Test Suite Mgt.RunAllTests` path `RunMutant` uses,
    // which is exactly what the lease serialises) and before the first deploy, let alone the first
    // mutant. Inside the `try` rather than before it, so its lease is still released by the
    // `finally` below whatever happens here.
    if (cfg.permissionCanary !== undefined) {
      permissionCanary = await runPermissionCanaryQuietly(cfg.permissionCanary);
      // permission-canary: the once-per-session measured verdict, as data — see events.ts's doc
      // comment. The prose lines below are ADDITIONALLY converted to `warning` events, unchanged,
      // because a reader following the stream should not lose them; the two are not redundant
      // representations of the same fact competing to win, they are structure and prose together.
      emit({ type: "permission-canary", result: permissionCanary });
      for (const line of permissionCanaryWarnings(permissionCanary)) {
        emit({ type: "warning", code: "permission-canary", message: line });
      }
    }
    // R197: one ledger for the whole session, so a kill in batch 0 orders batch 1's tests too.
    const killLedger = newKillLedger();
    // R206 §2.1: the session-reuse warning fires once per session, whichever batch or shard sees it.
    const sessionReuse = { warned: false };
    // C02-04: the session-level values every batch's `scoreBatch` call shares.
    const lane0 = v3Lanes?.[0];
    const scope: BatchScope = {
      stopHungSessions: cfg.stopHungSessions === true,
      // PR-479: the ledger (R197) and R1174's re-walk are off on bcdev-client: every mutant runs every codeunit.
      killLedgerOff: cfg.killLedger === false || isBcdevClient(caps.kind),
      ...(cfg.bcReachPrune !== undefined ? { bcReachPrune: cfg.bcReachPrune } : {}),
      // R766 (b): under lanes the baseline runs on lane 0 (its N = 1 baseline), the rest on the owner.
      backend: lane0 !== undefined ? splitBackend(cfg.backend, lane0) : cfg.backend,
      ...(v3Lanes !== undefined
        ? {
            parallel: {
              owner: cfg.backend,
              lanes: v3Lanes,
              onMutantFinished: (id) => churn.finished(id), // PR-281
            },
          }
        : {}),
      caps,
      safety,
      leaseSession,
      resyncOpSeq: resyncSessionOpSeq,
      quarantineStore,
      resourceKey,
      nowIso,
      store: cfg.store,
      runId,
      emit,
      outcomes,
      killLedger,
      testCosts,
      sessionReuse,
      groupRuns,
      minMutantBudgetMs,
      baselineTimeoutMs,
      testPageRefused,
      ...(warmUpRef !== undefined ? { warmUp: warmUpRef } : {}),
      ...(isBcdevClient(caps.kind) && !isClientFencedMode(caps.coverage)
        ? { clientUnscored: new Set(testPageScan.keys()) }
        : {}),
      ...(clientCoverage !== undefined ? { clientCoverage } : {}),
      ...(reachTrace !== undefined ? { reachTrace } : {}),
      ...(reachPrune ? { reachPrune: true as const } : {}),
      ...(carryWalk && carryApplies ? { carryWalk: true as const } : {}),
      ...(resolvedResume?.restart !== undefined
        ? { restart: { priorRunId: resolvedResume.runId } }
        : {}),
      ...(timeBudget !== undefined ? { timeBudget } : {}),
      ...(slowdownMonitor !== undefined ? { slowdown: slowdownMonitor } : {}),
      ...(cfg.backend.isolationAuto === true
        ? { isolationAuto: { decided: false, resumedRunId: resumeState?.runId } }
        : {}),
      // R954: v3's own mutant stop, unless the caller gave --mutant-timeout-ms.
      ...(isLocalRunner(caps.kind) && cfg.mutantTimeoutMs === undefined
        ? { v3MutantStop: { ms: undefined } }
        : {}),
    };
    // R-422: the backslash-path warning fires once per session; every batch re-reads the same
    // manifest snapshot, so every batch would report the same changes.
    let appJsonPathsWarned = false;
    // R727: once per run, before the FIRST target publish; warn only.
    let dependentsChecked = false;
    // R845: the dependents that read found ("name version", direct then transitive), for the U3
    // error; undefined until read, and when the read failed or the backend cannot list them.
    let dependentNames: string[] | undefined;
    // PR-556 (R1279): R3 before any batch, on the run's own lease: BC's build by app id (never a list, R433).
    // PR-558: recorded at once by `hybrid-configured` (with the test table), and before the loop (review N4), so a run
    // whose batches are all red, stranded or aborted still records the configuration it was checked under.
    if (hybridFacts !== undefined && hybridPlan !== undefined) {
      // PR-559: the session's one build read (`readSessionBuild`, exactly one version or unknown), never a second.
      const configuration = provenConfiguration(
        hybridFacts,
        sessionBuild.bcBuild !== undefined ? [sessionBuild.bcBuild] : undefined,
        cfg.hybrid?.proven ?? HYBRID_PROVEN_CONFIGS,
      );
      emit({ type: "hybrid-configured", configuration, tests: hybridPlan.tests });
    }
    for (const [batchIdx, batchFiles] of artifacts.entries()) {
      // R912: the budget ran out between batches: this batch and the rest never start.
      if (timeBudget?.exhausted === true) {
        reachBudget(timeBudget, 0, batchIdx);
        break;
      }
      // Layer 5C-B1 (design §6): a lease lost during THIS batch invalidates exactly THIS batch's
      // verdicts (at the loss and again at session end, R508) — earlier batches stand, every RunMutant in them having been
      // individually fence-validated. The heartbeat runs on a timer and can observe the loss at
      // any moment, so it needs the current batch index, not the one the mutant loop last saw.
      if (leaseSession !== undefined) leaseSession.currentBatchIndex = batchIdx;
      // R875: this batch's suspect, should its tier stop; none when it holds no very large method.
      safety.suspect = largeMethodSuspect(
        largeMethods,
        batchFiles.map((f) => f.path),
      );
      // R495: a proven session checks its test app FIRST, before anything this batch records: a
      // stranded skip, history's known survivors, a compile failure's error rows or a baseline.
      // (`scoreBatch` reads again before its baseline.)
      if (historyTestApp !== undefined) {
        const now = await (
          await batchTestAppReader(cfg.backend, cfg.testDir, sessionClosedWorld)
        )();
        assertNoTestAppDrift(cfg.store, runId, historyTestApp.bytesHash, now, batchIdx);
      }
      // 1. write the instrumented project for this artifact — currently
      // always every file `generateMutationSet` found (single artifact).
      // `batchIdx` MUST come from `.entries()`, not a hoisted constant:
      // `batchDir`'s naming, `app.json`'s version stamp, and every
      // `MutantOutcome.batchIndex` all key off it, and a hoisted `0` would
      // silently collide/mis-attribute the moment `artifacts` ever holds
      // more than one element (e.g. a future size-budget split).
      const batchDir = join(cfg.instrumentedDir, `run-${runId}-batch-${batchIdx}`);
      // 1a. reserve this artifact's app version. Major/minor come from the target project's
      // OWN app.json (never hardcoded — a 2.x project must not be forced under a 1.0
      // ceiling); build/revision are clock-derived (see app-version.ts). The reservation is
      // wrapped so an out-of-range or malformed app.json version aborts the session with an
      // error naming the actual input, before anything is written or compiled.
      const projectManifest = await readProjectManifest(cfg.projectDir, batchIdx, sourceSnapshot);
      const sourceVersion = projectManifest.version;
      if (typeof sourceVersion !== "string") {
        throw new Error(
          `cannot deploy batch ${batchIdx}: app.json version must be a string, got ` +
            `${JSON.stringify(sourceVersion)}`,
        );
      }
      let appVersion: string;
      try {
        appVersion = reserveAppVersion({
          sourceVersion,
          nowMs: Date.now(),
          ...(lastIssuedVersion !== undefined ? { lastIssued: lastIssuedVersion } : {}),
        });
      } catch (err) {
        throw new Error(
          `cannot deploy batch ${batchIdx}: app.json version "${sourceVersion}" cannot seed a ` +
            `valid BC app version — ${messageOf(err)}`,
        );
      }
      lastIssuedVersion = appVersion;
      // Per ARTIFACT, not per session: planArtifacts retains the ability to split, and two
      // artifacts must never share an identity (see newArtifactId).
      const artifactId = newArtifactId();
      // 1b (app.json + full source set) is folded into `prepareArtifactDir`:
      // even in-memory backends may need a project manifest, and
      // `writeInstrumentedProject` only writes files that have >=1 mutant
      // spec in THIS artifact (see packages/schemata/src/project.ts), so alc
      // would fail to compile the batch dir without the rest of the
      // project's `.al` files.
      const pathChanges = await prepareArtifactDir({
        targetDir: batchDir,
        files: batchFiles,
        identityOrdinals,
        selectorIds: cfg.selectorIds,
        projectDir: cfg.projectDir,
        projectManifest,
        appVersion,
        artifactId,
        source: sourceSnapshot,
        excludeOutputs: cfg.excludeOutputs ?? [],
        configPath: cfg.configPath,
        emit,
      });
      if (pathChanges.length > 0 && !appJsonPathsWarned) {
        appJsonPathsWarned = true;
        emit({
          type: "warning",
          code: "app-json-backslash-path",
          message: appJsonPathWarning(pathChanges),
        });
      }
      // R668: once per session, after the first batch built (so a link refusal comes from it).
      if (batchIdx === 0) {
        for (const rel of await configFilesInResourceFolders(
          cfg.projectDir,
          projectManifest,
          cfg.configPath,
        )) {
          emit({
            type: "warning",
            code: "lethal-config-resource",
            message: configResourceWarning(rel),
          });
        }
      }
      if (batchIdx === artifacts.length - 1) {
        const atLastBatch = await readTargetSourceHash(cfg.projectDir, sourceSymbols);
        if ("hash" in atLastBatch && atLastBatch.hash === sourceHashAtGeneration) {
          cfg.store.recordSourceHash(runId, atLastBatch.hash);
        } else {
          // R205: diagnostic only. The build is pinned to the snapshot, so an unreadable or edited
          // tree withholds the hash and warns; it never aborts the run.
          const why =
            "unreadable" in atLastBatch
              ? `could not be read after the last batch was prepared (${atLastBatch.unreadable})`
              : `changed between generation and the last batch's preparation (${sourceChanges(sourceSnapshot, atLastBatch.snapshot)}; this run measured the source as first read)`;
          emit({
            type: "warning",
            code: "source-changed-during-run",
            message: `[lethal] run ${runId}: the target's source ${why}, so no source hash is recorded and \`lethal verify\` will refuse this run. Re-run \`lethal run\` on a readable tree that nothing edits mid-run to verify against it.`,
          });
        }
      }
      let manifest = JSON.parse(
        await readFile(join(batchDir, "mutant-manifest.json"), "utf8"),
      ) as MutantManifest;

      // 1b'. R53: a mutant a prior run STRANDED the tier on is not retried by default. Measured on
      // Document Output: M0013 negates `until DOCustSetup.Next() = 0;` into `<> 0`, which never
      // terminates — so re-running it re-hangs, re-quarantines, and blocks the 125 mutants
      // queued behind it. No `--mutant-timeout-ms` value fixes that (180 s and 330 s both
      // aborted; 360 s is the hosting proxy's own ceiling), which makes retrying it not a
      // slow path but an unreachable one.
      //
      // Recorded `error` — score-excluded, never a verdict — and stated loudly, because the
      // honest answer is "this mutant was not measured", not "this mutant survived".
      //
      // R-646c: skipped HERE, before the deploy and coverage, never after them. A stranded mutant
      // this session's coverage leaves uncovered was recorded `no-coverage` at step 5 and lost its
      // skip note, so the resume after a later one that covers it again would re-run the hang. A
      // batch where every mutant is such a skip has nothing to run or measure: it is not deployed.
      //
      // R-646c: there is no whole-batch replay any more (R192's `replayCarriedBatch`). Every other
      // batch is deployed and baselined, or reuses a baseline snapshot, so a carried survivor is
      // always checked against the tests that cover it in this session (R646, step 5b).
      const strandedSkips =
        resumeState !== undefined && !(cfg.retryStranded ?? false)
          ? new Set(manifest.mutants.filter((m) => wasStranded(resumeState.index, m)))
          : new Set<MutantManifestEntry>();
      for (const m of strandedSkips) {
        record(
          cfg.store,
          runId,
          m,
          "error",
          outcomes,
          batchIdx,
          emit,
          undefined,
          STRANDED_SKIP_NOTE,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          undefined,
          true, // strandedSkip
        );
      }
      let runnable = manifest.mutants.filter((m) => !strandedSkips.has(m));
      if (strandedSkips.size > 0 && runnable.length === 0) continue;

      // 1c. R90 pre-flight: refuse a FILE this tier has already MEASURED to be unpublishable,
      // before the cost. This is the earliest point the DEPLOYED per-file guard counts exist
      // (post-§3.2 dedup — the raw spec count is 16% higher on real code, R92), and it is still
      // ahead of compile and publish, which is where the whole value is: a refusal that fires
      // after publishing has saved nothing.
      //
      // Per FILE, because `planArtifacts` splits at file granularity — see `assertUnderCeiling`.
      // `resourceKey === undefined` (a backend with no tier identity: al-runner, or an
      // authoritative backend that omitted the identity fields, which is warned about above) makes
      // the ceiling inert in BOTH directions: nothing is consulted and nothing is recorded, since
      // a ceiling keyed to no tier could only mix measurements from unrelated topologies.
      let perFileGuards = guardsPerFile(manifest.mutants);
      if (
        resourceKey !== undefined &&
        cfg.resourceServer !== undefined &&
        cfg.resourceServerInstance !== undefined
      ) {
        const ceiling = knownCeiling(cfg.store, resourceKey);
        for (const [file, guardCount] of perFileGuards) {
          // Fix round 1: the refusal carries the exact `clear-ceiling` invocation for THIS file.
          // The ceiling is a ratchet — any throw out of the publish call records a `failed` row,
          // and a refused file can never publish and so can never widen the bracket back — so a
          // refusal that did not say how to discard a bogus measurement would leave sqlite surgery
          // as the only way out. The two identity fields are re-checked (rather than reusing
          // `resourceKey` alone) because the command needs them SEPARATELY, and narrowing here is
          // what lets `clearCeilingCommand` take them as required strings.
          assertUnderCeiling({
            file,
            guardCount,
            ceiling,
            clearCommand: clearCeilingCommand({
              projectDir: cfg.projectDir,
              // Fix round 2: the database the measurement was actually recorded in, not the one
              // `--project` would default to. A run with `--db X` must not hand the operator a
              // command that clears something else and reports success.
              dbPath: cfg.store.dbPath,
              server: cfg.resourceServer,
              serverInstance: cfg.resourceServerInstance,
              file,
            }),
          });
        }
        // R108: no FILE crosses the bracket (or we would have thrown above), but the batch
        // publishes all of them at once and its TOTAL can. Warn, never refuse — see
        // `batchCeilingWarning`. Emitted after the per-file loop so a genuine refusal preempts it,
        // and still ahead of compile and publish, which is the whole point: R90's complaint was
        // that nobody can discover the ceiling before paying for it, and for the multi-file batch
        // shape that stayed true after R90.
        const batchWarning = batchCeilingWarning({
          batchIndex: batchIdx,
          guardCount: manifest.mutants.length,
          fileCount: perFileGuards.size,
          ceiling,
          ...(cfg.maxGuardsPerBatch !== undefined
            ? { maxGuardsPerBatch: cfg.maxGuardsPerBatch }
            : {}),
        });
        if (batchWarning !== undefined) {
          emit({ type: "warning", code: "batch-over-ceiling", message: batchWarning });
        }
      }
      // The ONE file this artifact's guards came from, when there is one — recorded alongside the
      // outcome so a `failed` row can say what was too big. `undefined` for a multi-file artifact,
      // never an empty string standing in for "unknown" (mirrors `soleFileOf`, bcdev-backend.ts).
      let soleBatchFile = perFileGuards.size === 1 ? [...perFileGuards.keys()][0] : undefined;

      // 2. history filter
      // R325: a latest finished run keyed under another identity scheme yields no keys, so nothing
      // is skipped on a verdict that may belong to another mutant. Said once per session.
      // R354: likewise for one measured under another coverage mode, or an unrecorded one.
      const prior = cfg.store.priorSurvivorKeys(
        cfg.projectDir,
        caps.coverage,
        historyTestApp,
        buildSymbols,
        carryHidden.files,
        sessionTestScope,
        {
          // R586: `runMayLend` step 1, first.
          session: lendingSession,
          // R1281 (PR-561): a BC session lends only from a run on its own BC build and control version.
          ...(isBcServer(caps.kind) ? { bcBuild: sessionBuild } : {}),
          bcBuildChanged: (old) => {
            if (historyBcBuildWarned || !(cfg.skipKnownSurvivors ?? false)) return;
            historyBcBuildWarned = true;
            emit({
              type: "warning",
              code: "history-bc-build-changed",
              message: `[lethal] --skip-known-survivors: the latest finished run, run ${old.runId}, was measured on BC build ${old.bcBuild ?? "not recorded"} with LethAL Control ${old.controlVersion ?? "not recorded"}, and this session runs on BC build ${sessionBuild.bcBuild ?? "unknown"} with LethAL Control ${sessionBuild.controlVersion ?? "unknown"}${sessionBuild.why !== undefined ? ` (${sessionBuild.why})` : ""}. A survivor on one build says nothing about another, and an unknown build is never the same one, so none of its ${old.survivors} survivor(s) is skipped: every mutant is executed (R1281).`,
            });
          },
          testScopeChanged: (old) => {
            if (historyTestScopeWarned || !(cfg.skipKnownSurvivors ?? false)) return;
            historyTestScopeWarned = true;
            const what =
              old.missing === null
                ? "recorded no test scope (it ran before R585)"
                : `did not run ${old.missing.length} of this session's test(s) (${namesSample(old.missing)})`;
            emit({
              type: "warning",
              code: "history-test-scope-changed",
              message: `[lethal] --skip-known-survivors: the latest finished run, run ${old.runId}, ${what}. A survivor there may be killed by a test it did not run (a --tests-only or --exclude-test run, say), so no survivor from it is skipped: every mutant is executed (R585).`,
            });
          },
          backendBuildRefused: (old) => {
            if (historyBackendWarned || !(cfg.skipKnownSurvivors ?? false)) return;
            historyBackendWarned = true;
            emit({
              type: "warning",
              code: "history-backend-build-changed",
              message: `[lethal] --skip-known-survivors: ${old.why}, so no survivor from it is skipped: every mutant is executed.`,
            });
          },
          schemeChanged: (old) => {
            if (historySchemeWarned || !(cfg.skipKnownSurvivors ?? false)) return;
            historySchemeWarned = true;
            emit({
              type: "warning",
              code: "history-identity-scheme-changed",
              message: `[lethal] --skip-known-survivors: the latest finished run, run ${old.runId}, was keyed under identity scheme ${old.identityScheme}, and this build keys under identity scheme ${IDENTITY_SCHEME}. An identity key can name a different mutant across schemes (an engine change can renumber ordinals), so no survivor from it is skipped: every mutant is executed (R325).`,
            });
          },
          symbolsChanged: (old) => {
            if (historySymbolsWarned || !(cfg.skipKnownSurvivors ?? false)) return;
            historySymbolsWarned = true;
            emit({
              type: "warning",
              code: "history-build-symbols-changed",
              message: `[lethal] --skip-known-survivors: the latest finished run, run ${old.runId}, was built with preprocessor symbols ${symbolList(old.buildSymbols)}, and this build uses ${symbolList(buildSymbols)}. ${SYMBOLS_WHY}, and no survivor from it is skipped: every mutant is executed (R214).`,
            });
          },
          coverageModeChanged: (old) => {
            if (historyCoverageModeWarned || !(cfg.skipKnownSurvivors ?? false)) return;
            historyCoverageModeWarned = true;
            emit({
              type: "warning",
              code: "history-coverage-mode-changed",
              message: `[lethal] --skip-known-survivors: the latest finished run, run ${old.runId}, was measured under ${describeCoverageMode(old.coverageMode)}, and this session measures under coverage mode ${caps.coverage}. A survivor under one mode is not a survivor under another (off to on it may be no-coverage; on to off it faces more tests), so no survivor from it is skipped: every mutant is executed (R354).`,
            });
          },
          testAppChanged: (old) => {
            if (historyTestAppWarned || !(cfg.skipKnownSurvivors ?? false)) return;
            historyTestAppWarned = true;
            emit({
              type: "warning",
              code: "history-test-app-changed",
              message: `[lethal] --skip-known-survivors: the latest finished run, run ${old.runId}, was measured against test app ${describeTestApp(old.testAppHash)}${recordedTestAppNote(
                old.testAppHash,
                old.proven,
              )}, with dependencies ${old.deps ?? "not recorded"}, and this session's test app is ${describeTestApp(historyTestApp?.hash)}${
                historyTestApp === undefined ? ` (${TEST_APP_UNPROVEN})` : ""
              }, with dependencies ${historyTestApp?.deps ?? "unknown"}. ${TEST_APP_WHY}; so does a changed dependency, or LethAL changing how it fingerprints System (R1230).${oldFormSentence(old.testAppHash, historyTestApp?.hash)} No survivor from it is skipped: every mutant is executed (R247, R495, R496).`,
            });
          },
          carryUntrusted: (old) => {
            if (historyCarryWarned || !(cfg.skipKnownSurvivors ?? false)) return;
            historyCarryWarned = true;
            emit({
              type: "warning",
              code: "history-carry-untrusted",
              message: `[lethal] --skip-known-survivors: the latest finished run, run ${old.runId}, ${CARRY_UNTRUSTED_WHY}. No survivor from it is skipped: every mutant is executed, and the next run can skip from this one (R442).`,
            });
          },
          hiddenFilesChanged: (old) => {
            if (historyCarryWarned || !(cfg.skipKnownSurvivors ?? false)) return;
            historyCarryWarned = true;
            emit({
              type: "warning",
              code: "history-hidden-files-changed",
              message: `[lethal] --skip-known-survivors: the latest finished run, run ${old.runId}, hid ${describeHiddenFiles(old.before)} whole from identity numbering, and this run hides ${describeHiddenFiles(old.now)} (--only/--exclude scope, a preprocessor directive that could not be evaluated, or a file no selector var fits). A file hidden in one run and not the other moves its twins' ordinals, so a recorded key can name another mutant: no survivor from it is skipped, every mutant is executed (R442).`,
            });
          },
        },
      );
      // Sol run 002: never a mutant whose refusal is known only after deploy (`carryBarred`).
      // R644: these are CANDIDATES, with the tests each one faced in that run. They stay inside
      // `execute` through the compile bisect, the no-green branch and coverage (review I1), and
      // only those whose covering tests NOW are all ones they faced are lent, just before 5b.
      const history = filterHistory([...runnable], prior, {
        skipKnownSurvivors: cfg.skipKnownSurvivors ?? false,
        ...(carryDisabled !== undefined ? { carryDisabled } : {}),
        current: carryCurrent,
      });
      const candidates = new Map<string, FacedTests>();
      for (const m of history.knownSurvivors) {
        if (carryBarred(m)) continue;
        const faced = history.faced.get(m.mutantId);
        if (faced === undefined) {
          throw new Error(
            `runSession: filterHistory named ${m.mutantId} a known survivor with no faced-tests entry (R644)`,
          );
        }
        candidates.set(m.mutantId, faced);
      }
      let execute = [...runnable];

      // 3. deploy — always, even for in-memory backends: they need the
      // per-batch instrumented dir just as much as a publishing backend
      // needs the compiled app. `capabilities().deploy` still describes
      // publish cost for callers, it just no longer gates this call.
      emit({ type: "phase-entered", phase: "deploy" });
      if (!dependentsChecked) {
        dependentsChecked = true;
        const name = typeof projectManifest.name === "string" ? projectManifest.name : "(unnamed)";
        const dependentsTarget = { name, id: targetAppIdOf(projectManifest) };
        const dependents = await readDependents(
          cfg.backend,
          cfg.testDir,
          dependentsTarget,
          monoNow,
        );
        if (dependents !== null && Array.isArray(dependents.read)) {
          dependentNames = [...dependents.read, ...dependents.transitive].map(
            (d) => `${d.name} ${d.version}`,
          );
        }
        const dependentsMessage =
          dependents === null
            ? null
            : dependentsWarning(
                dependents.read,
                dependents.testsAppId,
                dependentsTarget,
                dependents.transitive,
              );
        if (dependentsMessage !== null) {
          emit({ type: "warning", code: "installed-dependents", message: dependentsMessage });
        }
        for (const message of dependents?.walkWarnings ?? []) {
          emit({ type: "warning", code: "object-clash-unchecked", message });
        }
        // R843: before anything is published, refuse a target that declares an object an installed
        // dependent declares (BC refuses the upgrade and, unable to restore, removes the dependent).
        // bcdev only; this block precedes `deployStep`, the only route to `.deploy(`, so every path
        // that publishes a target passes it. Reads only. Sharing the dependents read above.
        if (dependents !== null && isBcServer(caps.kind)) {
          const clashWarnings = await checkObjectClashes({
            dependents: dependents.read,
            testsAppId: dependents.testsAppId,
            targetFiles: [...sourceSnapshot]
              .filter(([p]) => p.toLowerCase().endsWith(".al"))
              .map(([path, b]) => ({ path, text: b.toString("utf8") })),
            targetSymbols: buildSymbols,
            injected: cfg.selectorIds,
            fetchPackage: cfg.backend.fetchPublishedAppPackage?.bind(cfg.backend),
            readTestSources: () => readTestAppSources(cfg.testDir),
            testSymbols: testBuildSymbols,
            targetAppId: dependentsTarget.id,
            targetDependencies: dependenciesOf(projectManifest),
            transitive: dependents.transitive,
            startedMs: dependents.startedMs,
            now: monoNow,
            // R847: the keyed read of what is new, for an installed app that is not a dependent.
            ...(cfg.backend.installedVersions !== undefined &&
            cfg.backend.objectOwners !== undefined &&
            cfg.backend.fieldOwners !== undefined
              ? {
                  nonDependent: {
                    targetPublisher:
                      typeof projectManifest.publisher === "string"
                        ? projectManifest.publisher
                        : "",
                    targetName: name,
                    installedVersions: cfg.backend.installedVersions.bind(cfg.backend),
                    objectOwners: cfg.backend.objectOwners.bind(cfg.backend),
                    fieldOwners: cfg.backend.fieldOwners.bind(cfg.backend),
                    readDependencyApp: (() => {
                      const read = packageFolderReader([
                        ...(cfg.backend.dependencyPackageDirs?.() ?? []),
                        ...(cfg.dependencyPackageDirs ?? []),
                      ]);
                      return (id: string) => read({ id, name: "", publisher: "", version: "" });
                    })(),
                  },
                }
              : {}),
          });
          for (const message of clashWarnings) {
            emit({ type: "warning", code: "object-clash-unchecked", message });
          }
        }
      }
      let compiled: CompiledArtifact | null = null;
      const deployStartedMs = monoNow();
      /**
       * Deploys `batchDir` once, with every guard the first deploy had (R709, the version-conflict
       * retry, R90's outcome record). Returns alc's rejection, or the compiled artifact; any other
       * failure throws. R734 (A2): the redeploy of a clean set runs through here too, so it is
       * never a second, weaker deploy path.
       */
      const deployStep = async (): Promise<
        { readonly alc: AlcCompileError } | { readonly done: CompiledArtifact | null }
      > => {
        let got: CompiledArtifact | null = null;
        let deployed = false;
        let deployErr: unknown;
        try {
          got = await deployOnce(
            cfg.backend,
            safety,
            leaseSession,
            batchDir,
            targetIdentity(projectManifest, appVersion),
          );
          deployed = true;
        } catch (err) {
          deployErr = err;
        }
        if (!deployed) {
          // R709: BC could not restore after a refused upgrade; never re-stamp past it.
          const notRestored = upgradeNotRestored(deployErr, dependentNames);
          if (notRestored !== undefined) throw notRestored;
          // 3a. version conflict: BC's downgrade rejection is machine-parseable and names the
          // installed version verbatim. Re-stamp strictly above it, recompile, and retry
          // EXACTLY once — a second conflict means the server's installed version is moving
          // underneath us, and that must fail the session loudly, not loop.
          // R461: an AlcCompileError is never read as a conflict, here or in the retry below: its text is
          // alc's output, which now carries stdout too. A conflict is a publish answer.
          const installed =
            deployErr instanceof AlcCompileError
              ? null
              : parseVersionConflict(messageOf(deployErr));
          if (installed !== null) {
            const bumped = nextAbove(installed);
            lastIssuedVersion = bumped;
            appVersion = bumped;
            await writeStampedAppJson(batchDir, projectManifest, bumped, cfg.projectDir);
            try {
              // A fresh publish op (design §4/§6): the first attempt's marker was already
              // tombstoned by its `EndPublish("failed")` — a version conflict is BC naming the
              // installed version verbatim, i.e. a confirmed deterministic rejection.
              got = await deployOnce(
                cfg.backend,
                safety,
                leaseSession,
                batchDir,
                targetIdentity(projectManifest, appVersion),
              );
              deployed = true;
            } catch (retryErr) {
              const retryNotRestored = upgradeNotRestored(retryErr, dependentNames);
              if (retryNotRestored !== undefined) throw retryNotRestored;
              const stillInstalled =
                retryErr instanceof AlcCompileError
                  ? null
                  : parseVersionConflict(messageOf(retryErr));
              if (stillInstalled !== null) {
                throw new Error(
                  `version conflict persisted after retry: re-stamped to ${bumped} above BC's ` +
                    `reported ${installed}, but publish was rejected again naming ` +
                    `${stillInstalled} — ${messageOf(retryErr)}`,
                );
              }
              deployErr = retryErr;
            }
          }
        }
        if (!deployed) {
          // 3a'. R90: learn the ceiling from what just happened, BEFORE the throw below carries the
          // error out of the session — this is the only place the outcome and the guard count that
          // produced it are both in hand. The stored value is the outcome CATEGORY, not a boolean:
          // R90's own measured reproduction (an external publish tool exiting 0 while its JSON body
          // reports `{"success": false, "message": "The operation timed out."}`) arrives here as
          // `indeterminate`, not `failed` (env-tool.ts has no `success` handling — R107). Recording
          // the category means that failure still lands a row, tagged for what it was, instead of
          // being silently indistinguishable from "this tier has never failed"; `knownCeiling`
          // counts only `failed` rows, so it cannot become a refusal. See `classifyDeployFailure`
          // for what is deliberately NOT recorded.
          if (resourceKey !== undefined) {
            const failureOutcome = classifyDeployFailure(deployErr);
            if (failureOutcome !== undefined) {
              recordPublishOutcome(
                cfg.store,
                resourceKey,
                manifest.mutants.length,
                failureOutcome,
                soleBatchFile,
              );
            }
          }
          // 3b. A publish/verification failure is environmental: catalog conflict, schema sync,
          // dependency mismatch, license, transport, NST limits. Attributing it to a mutant would
          // be unsound, and republishing subset artifacts to diagnose it can leave a narrowed
          // candidate installed. Only a deterministic alc rejection (AlcCompileError) is
          // bisectable — everything else (DeploymentError, ArtifactPrepareError, a bare
          // string/Error from some other failure) aborts the session instead of being fed into
          // bisection (design §5; §6 restricts bisection to compile verdicts specifically).
          // `DeploymentError` and `ArtifactPrepareError` both extend `Error` directly, not
          // `AlcCompileError` — `instanceof` cannot cross-match them, so this guard alone is
          // sufficient to exclude both.
          if (!(deployErr instanceof AlcCompileError)) throw deployErr;
          return { alc: deployErr };
        }
        return { done: got };
      };
      let attempt = await deployStep();
      if ("alc" in attempt) {
        const deployErr = attempt.alc;
        // 3b'. R461: before blaming a mutant, does the UNMUTATED target compile? Sequential path
        // only (the one session backend).
        const compilePlainCheck = cfg.backend.compilePlainCheck?.bind(cfg.backend);
        if (compilePlainCheck !== undefined) {
          await plainBuild({
            scratchDir: join(cfg.instrumentedDir, `run-${runId}-plain`),
            projectDir: cfg.projectDir,
            projectManifest,
            appVersion,
            source: sourceSnapshot,
            excludeOutputs: cfg.excludeOutputs ?? [],
            configPath: cfg.configPath,
            compilePlainCheck,
            emit,
          });
        }
        // 3c. Layer 4.3 put every mutant in one artifact (design spec §6): one
        // malformed spec now fails this ONE compile and would otherwise turn
        // every mutant `execute` holds into an equally uninformative "error"
        // with nothing pointing at the actual cause. Bisect before giving
        // up, via the same `prepareArtifactDir`/`bisectAndNote` helpers the
        // per-worker shard catch below reuses: `bisectFailingMutant` halves
        // `manifest.mutants` — the FULL set this batch's artifact was
        // compiled from, not `execute` — against re-instrumented,
        // re-deployed scratch subsets until a single offending mutant is
        // isolated, or the narrowing stops reproducing the failure, in
        // which case there's nothing more specific to report than the
        // original error. Searching anything narrower would be wrong: every
        // mutant is compiled into the artifact, so a mutant left out of the
        // search could break this compile while being provably unfindable.
        // History filtering is an execution decision, not a compilation
        // decision. (Since R644, `execute` holds the history candidates
        // too, so each of them gets an error row below, review I1.)
        emit({
          type: "warning",
          code: "compile-isolation",
          message: `[lethal] batch ${batchIdx} failed to compile: isolating the breaking mutants (alc's own diagnostics name the suspects first, about 2 compile-only runs per breaking mutant when they point right; otherwise halving costs about log2(n)+2 each; at most ${MAX_ISOLATION_COMPILES} in all, R734, R735).`,
        });
        const plan = await isolateAndNote({
          subsetMutants: manifest.mutants,
          scratchDir: join(cfg.instrumentedDir, `run-${runId}-batch-${batchIdx}-bisect`),
          batchFiles,
          identityOrdinals,
          selectorIds: cfg.selectorIds,
          projectDir: cfg.projectDir,
          projectManifest,
          appVersion,
          artifactId: newArtifactId(),
          compileCheck: (dir) => cfg.backend.compileCheck(dir),
          originalErr: deployErr,
          source: sourceSnapshot,
          excludeOutputs: cfg.excludeOutputs ?? [],
          configPath: cfg.configPath,
          emit,
          timeBudget,
        });
        emit({
          type: "warning",
          code: "compile-isolation-result",
          message: `[lethal] batch ${batchIdx}: isolation used ${plan.compiles} of ${MAX_ISOLATION_COMPILES} compile-only runs: ${plan.kind === "isolated" ? plan.culprits : 0} culprit(s), ${plan.kind === "isolated" ? plan.grouped : 0} in pairs, ${plan.kind === "isolated" ? plan.unresolved.length : 0} unresolved`,
        });
        // R734 A3: rows are written only once the redeploy's outcome is known, one per `execute`
        // mutant (a stranded skip was recorded already and gets no second row). Every edge below
        // fails closed: those mutants stay `error` with a named note, never scored.
        const failedExecute = execute;
        const removed =
          plan.kind === "isolated" ? plan.removed : new Map<MutantManifestEntry, string>();
        let restNote = plan.kind === "none" ? plan.note : plan.unresolvedNote;
        const cleanIds = new Set(
          plan.kind === "isolated" && plan.unresolved.length === 0
            ? plan.clean.map((m) => m.mutantId)
            : [],
        );
        // Nothing to run (empty clean set, or only stranded skips) means no redeploy.
        if (plan.kind === "isolated" && failedExecute.some((m) => cleanIds.has(m.mutantId))) {
          const next = await redeployClean({
            clean: plan.clean,
            removed: plan.removed,
            prepare: (subset, fixedIds, isolatedOut) =>
              prepareArtifactDir({
                targetDir: batchDir,
                files: batchFiles,
                subset,
                fixedIds,
                isolatedOut,
                identityOrdinals,
                selectorIds: cfg.selectorIds,
                projectDir: cfg.projectDir,
                projectManifest,
                appVersion,
                artifactId: newArtifactId(),
                source: sourceSnapshot,
                excludeOutputs: cfg.excludeOutputs ?? [],
                configPath: cfg.configPath,
                emit,
              }),
            original: manifest.mutants,
            readManifest: async () =>
              JSON.parse(
                await readFile(join(batchDir, "mutant-manifest.json"), "utf8"),
              ) as MutantManifest,
            deploy: deployStep,
            // A1: from here on the batch is the redeployed one. `manifest`, `runnable`, `execute`
            // and the history `candidates` all drop the removed mutants, so none of them can be
            // activated, scored or lent a verdict; A8: the R90 record sees the redeployed count.
            adopt: (m) => {
              const executeIds = new Set(failedExecute.map((r) => r.mutantId));
              const runnableIds = new Set(runnable.map((r) => r.mutantId));
              manifest = m;
              execute = m.mutants.filter((x) => executeIds.has(x.mutantId));
              runnable = m.mutants.filter((x) => runnableIds.has(x.mutantId));
              for (const id of [...candidates.keys()]) if (!cleanIds.has(id)) candidates.delete(id);
              perFileGuards = guardsPerFile(m.mutants);
              soleBatchFile = perFileGuards.size === 1 ? [...perFileGuards.keys()][0] : undefined;
            },
          });
          if ("note" in next) restNote = next.note;
          else attempt = next.attempt;
        }
        if (!("done" in attempt)) {
          for (const m of failedExecute)
            record(
              cfg.store,
              runId,
              m,
              "error",
              outcomes,
              batchIdx,
              emit,
              undefined,
              removed.get(m) ?? restNote,
            );
          emit({ type: "phase-left", phase: "deploy", elapsedMs: monoNow() - deployStartedMs });
          continue; // batch aborted, next batch still attempted
        }
        for (const m of failedExecute) {
          const own = removed.get(m);
          if (own !== undefined)
            record(cfg.store, runId, m, "error", outcomes, batchIdx, emit, undefined, own);
        }
      }
      if (!("done" in attempt))
        throw new Error("runSession: the deploy attempt ended with no outcome");
      compiled = attempt.done;
      // 3d. provenance: correct the run row with what was ACTUALLY compiled and deployed —
      // createRun could only write a placeholder. Backends with no compiled artifact
      // (deploy: "none") have no artifact provenance to record; their run row keeps the
      // caller-supplied appVersion.
      if (compiled !== null) {
        // R360 C1/I4: the batch's installed files, read ONCE, with their payload digest, written
        // in the same transaction as the row. A read error or a size limit throws
        // `InstalledBundleError` and the run fails before it reports success; its scratch folder
        // is kept (`runFromCli`).
        // ASSUMPTION (review r1 #1): the batch folder is LethAL's private scratch, written by
        // `prepareArtifactDir` above and read by nothing but the backend's compile, so its `.al`
        // text here is the text `deploy` compiled. The digest therefore reads it after deploy
        // rather than holding a second in-memory copy through the publish. Anything that edits a
        // batch folder between compile and this line breaks that, and the digest would then
        // certify text that was not compiled.
        const bundle = await readBatchBundle(batchDir, compiled.appPath, compiled.sha256);
        cfg.store.recordArtifact(runId, {
          bundle,
          batchIndex: batchIdx,
          appVersion: compiled.appVersion,
          appId: compiled.appId,
          artifactId: compiled.artifactId,
          sha256: compiled.sha256,
          // C02-04b: the manifest the compiler was GIVEN, in the same insert as the .app hash.
          // This is the only moment both are in hand; loadInstalledArtifact trusts nothing else.
          manifestSha256: Bun.SHA256.hash(JSON.stringify(compiled.mutantManifest), "hex"),
          // C02-06: where step 3d found the build. Provenance only since R360: verify reads the
          // stored bundle above, checked against its payload digest.
          appPath: compiled.appPath,
          instrumentedDir: batchDir,
        });
      }
      // 3e. R90: the OTHER half of the measurement. A ceiling recorded only from failures is a
      // ceiling that can never quote what DOES publish, and the refusal's whole job is to state a
      // bracket ("331 timed out; 229 published") rather than a limit. Recorded only for a backend
      // that actually publishes: `deploy: "none"` backends prove nothing about any tier's publish
      // cost, and `compiled === null` is exactly that case.
      if (resourceKey !== undefined && compiled !== null) {
        recordPublishOutcome(
          cfg.store,
          resourceKey,
          manifest.mutants.length,
          "accepted",
          soleBatchFile,
        );
      }
      // Layer 5C-B1 (design §5): this batch's publish consumed an op seq from the SAME
      // server-side sequence every RunMutant claims against, so the backend's counter must
      // continue after it — not from the acquire grant's now-stale `lastCompletedOpSeq`.
      if (leaseSession !== undefined) leaseSession.rebindBackend(cfg.backend);
      {
        const deployElapsedMs = monoNow() - deployStartedMs;
        emit({
          type: "batch-published",
          batchIndex: batchIdx,
          guardCount: manifest.mutants.length,
          elapsedMs: deployElapsedMs,
          appVersion,
          // C02-02: this batch's own identity, mirroring the 3d recordArtifact guard above.
          // All three fields together, only when this backend actually compiled an artifact.
          // appVersion here OVERRIDES the plain key above with the version actually compiled
          // (matching what recordArtifact just wrote to the store), since the orchestrator's own
          // reserved `appVersion` can differ from what the backend reports back as compiled.
          ...(compiled !== null
            ? {
                artifactId: compiled.artifactId,
                sha256: compiled.sha256,
                appVersion: compiled.appVersion,
              }
            : {}),
        });
        emit({ type: "phase-left", phase: "deploy", elapsedMs: deployElapsedMs });
      }

      // 4 to 6: baseline, selection and the covering loop run through `scoreBatch` (C02-04).
      // `select` below is steps 5 and 5b. It assigns the three batch-local values the R69 block
      // reads after `scoreBatch` returns, which is why they are declared out here.
      let unsupportedOnlyCandidates: Array<{
        mutant: MutantManifestEntry;
        covering: readonly TestMethodRef[];
      }> = [];
      let refusedThisBatch = new Map<string, string>();
      let testPageThisBatch = new Map<string, string>();
      let httpTextThisBatch = new Map<string, string>(); // R713
      let v3RefusedThisBatch = new Set<string>(); // R609
      // Sol run 001 (I): plus what THIS batch's deployed index refused by name, read after deploy
      // and before any mutant is scored. Selection read the original source, which can decide
      // where the instrumented text does not.
      const batchRefused = await withBackendRefusals(cfg.backend, coverageRefused);
      // R909: BC counts lines in the INSTRUMENTED target (wrap and lift add lines), so a Linux
      // page-open frame is resolved in this batch's deployed source plus the test app's.
      const frameSource = frameSourceLookup([
        ...testFiles.map((f) => f.text),
        ...[...(await readTargetSource(batchDir))]
          .filter(([p]) => p.toLowerCase().endsWith(".al"))
          .map(([, b]) => b.toString("utf8")),
      ]);
      const select = (
        baseline: readonly BaselineRow[],
        lineEvidence: ReadonlySet<TestMethodRef>,
        restartDecision?: RestartBatchDecision,
        priors?: ResumePriors,
      ): CoveringPlan | undefined => {
        const greenTests = baseline.filter((b) => b.verdict.outcome === "pass");
        if (greenTests.length < baseline.length) baselineGreenOverall = false;
        // PR-595 (R1298): a resumed batch names any test whose baseline grade differs from an earlier carried run's,
        // and the mutants whose verdict may rest on the other grade. `covering`: this batch's covering sets.
        const reportDrift = (covering: ReadonlyMap<string, readonly TestMethodRef[]>): void => {
          if (priors === undefined) return;
          const { flips, unknownRuns } = baselineGradeFlips(baseline, priors.priors);
          if (flips.length === 0 && unknownRuns.length === 0 && !priors.chainCut) return;
          const { mutants, coverageUnknown } = driftAffected({
            flips,
            priors: priors.priors,
            coverageNone: caps.coverage === "none",
            execute: execute.map((m) => m.mutantId),
            covering,
            // Review 3: the earlier run's own split over its WHOLE baseline (its green tests as covering, its red
            // ones as the non-green index), so the fallbacks and the line rule decide as they did when it scored.
            splitOf: (earlier) => {
              const green = earlier.filter((b) => b.verdict.outcome === "pass");
              const rowsOf = (rows: typeof earlier) =>
                rows.map((b) => ({
                  ref: b.ref,
                  ...(b.verdict.coverage !== undefined ? { coverage: b.verdict.coverage } : {}),
                }));
              return coverageFilter(
                execute,
                buildCoverageIndex(rowsOf(green), { lines: true, lineTrusted: () => true }),
                green.map((b) => b.ref),
                buildCoverageIndex(
                  rowsOf(
                    earlier.filter(
                      (b) =>
                        didNotPassAtBaseline(b.verdict.outcome) &&
                        b.verdict.runnerRow !== "runner-refused",
                    ),
                  ),
                ),
                isHubCoverageMode(caps.coverage),
                batchRefused,
                () => {},
              ).covered;
            },
            nameOf: qualifiedTestName,
          });
          const tests = flips.map((f) => ({
            test: qualifiedTestName(f.ref),
            now: f.now,
            earlier: f.earlier,
          }));
          emit({
            type: "resume-baseline-drift",
            batchIndex: batchIdx,
            tests,
            mutants: [...mutants],
            coverageUnknown: [...coverageUnknown],
            unknownRuns: [...unknownRuns],
            chainCut: priors.chainCut,
          });
          // Review 1/2: only a flip is a warning. An unknown or cut comparison is said in the event, the report
          // field and the console line, once, not as a warning per batch.
          if (tests.length === 0) return;
          const shown = tests
            .slice(0, 5)
            .map(
              (t) =>
                `${t.test} now ${t.now}, ${t.earlier.map((e) => `run ${e.runId} ${e.grade}`).join(", ")}`,
            )
            .join("; ");
          emit({
            type: "warning",
            // PR-599: the owner's name for the warning (q-20261202T095044-19884db2); the caveat keeps its own code.
            code: "resume-baseline-grade-changed",
            message: `[lethal] resume-baseline-grade-changed: batch ${batchIdx}: ${tests.length} baseline test(s) graded differently from an earlier run whose verdicts this report carries (${shown}${tests.length > 5 ? "; ..." : ""}): ${mutants.length} mutant(s) may rest on the other grade${coverageUnknown.length > 0 ? `, and ${coverageUnknown.length} red test(s) have no stored green coverage, so their mutants are not listed` : ""}. See resumeBaselineDrift (R1298).`,
          });
        };
        if (greenTests.length === 0) {
          // Review 5: an all-red batch still names its flips (no test covers anything now).
          reportDrift(new Map());
          const note = noGreenBaselineNote(baseline, cfg.backend.baselineNote?.());
          for (const m of execute) {
            record(cfg.store, runId, m, "error", outcomes, batchIdx, emit, undefined, note);
          }
          return undefined;
        }
        // R904: test data off and a partly red baseline. The red tests may only need the rows the
        // missing demo data creates, and they fail with ordinary text, so scoring the green rest
        // would report the missing setup as survivors. Stopped by name before any mutant. Red is
        // a test that ran and failed or was refused by v3 (`error`); a `skip` (refused before
        // sending, or stopped by us) and a timeout are not data-caused.
        const dataOff = cfg.backend.baselineNote?.();
        const red = baseline.filter((b) => didNotPassAtBaseline(b.verdict.outcome));
        if (dataOff !== undefined && red.length > 0) {
          // `scoreBatch` saved this baseline before `select`. A `--resume` would reuse it with no
          // v3 call, so no note, and score against the green tests after all (review).
          cfg.store.dropBaselineSnapshot(runId, batchIdx);
          const names = red.slice(0, 5).map((b) => `${b.ref.codeunitName}.${b.ref.method}`);
          throw new Error(
            `${red.length} of ${baseline.length} baseline test(s) did not pass (${names.join(", ")}${red.length > names.length ? ", ..." : ""}) while ${dataOff} Stopped before any mutant: the red tests may only need that data, and scoring against the green ones alone would count the missing setup as survivors (R904).`,
          );
        }
        // R58, recorded rather than discovered later: under `coverage: "fenced"` these durations
        // INCLUDE coverage-collection overhead (Start/StopApplicationCoverage plus serializing the
        // whole `Code Coverage` table) that no mutant run pays. Every mutant's budget is
        // `2 * baseline` (`MIN_MUTANT_BUDGET_MS`, below), so budgets inflate slightly — the SAFE
        // direction, since a too-small budget produces a client-side `deadline-exceeded` that strands
        // a run server-side and quarantines the tier. R47 and R53 were fought over exactly these
        // numbers, so the shift is stated here rather than left to be re-derived from a timing report.
        const baselineDuration = new Map(
          greenTests.map((b) => [testKeyOf(b.ref), b.verdict.durationMs]),
        );

        // Task 6 (spec §9): baseline tests that did not pass (fail/error — NOT
        // deadline-exceeded/timeout, which are infra/timing) can't run in the
        // web-service session; a TestPage/unsupported test type surfaces exactly
        // this way. They still return coverage at baseline (the bc-dev hub
        // collects it regardless of outcome), so a mutant may be covered ONLY by
        // one of them. Name every such test in the report; below, distinguish a
        // mutant covered only by one from a genuinely uncovered mutant.
        const unsupportedBaseline = baseline.filter((b) => didNotPassAtBaseline(b.verdict.outcome));
        // R35, blind spot 1. The evidence is already here, per-test, in BC's own words — the same
        // text R27 reads on the `unstable` path. Nothing looked at it HERE, so a suite whose test
        // codeunits omit `TestPermissions = Disabled` had its writing tests refused, dropped from
        // the green set, and reported as "did not pass at baseline" — which sends the reader to
        // debug their tests rather than declare one property.
        //
        // Keyed BATCH-LOCAL, and holding the diagnosis STRING rather than a bare flag:
        //   - batch-local, because the note below describes THIS batch's baseline. The session-level
        //     set is cumulative, so consulting it would let a refusal measured in a later batch
        //     describe an earlier batch's note (impossible — earlier notes are already written) and,
        //     worse, let a test refused in one batch be labelled "refused" in another where it
        //     failed for an ordinary reason.
        //   - the string, because `describeTestPermissionsRefusal` QUOTES BC verbatim, and that
        //     quote is what lets a reader overrule a hedged English-regex diagnosis. Discarding it
        //     and keeping only the truthiness would leave the reader with an assertion and no
        //     evidence — see the unstable path, which appends the same string.
        refusedThisBatch = new Map<string, string>();
        // R69: batch-local for exactly the reasons the R35 map above documents — this batch's note
        // must describe THIS batch's baseline, not one a later batch's classification would overwrite.
        testPageThisBatch = new Map<string, string>();
        httpTextThisBatch = new Map<string, string>();
        for (const b of unsupportedBaseline) {
          const name = qualifiedTestName(b.ref);
          // R139: same guard as the classification emit above, and needed in BOTH places because
          // these two maps feed the per-mutant note while the emit feeds the report's own lists. A
          // line-count answer proves the test body never ran, so BC wording inside it is about suite
          // management and neither diagnosis may claim it.
          if (isRunMutantLineCountMessage(b.verdict.failureMessage)) continue;
          const refusal = describeTestPermissionsRefusal(b.verdict.failureMessage);
          if (refusal !== undefined) {
            refusedThisBatch.set(name, refusal);
          }
          const testPage = describeTestPageRefusal(b.verdict.failureMessage, frameSource);
          if (testPage !== undefined) {
            testPageThisBatch.set(name, testPage);
          }
          // R713: a note and one warning only. The test is already out of the green set by outcome.
          const httpText = describeWebServiceHttpText(b.verdict.failureMessage);
          if (httpText !== undefined) {
            httpTextThisBatch.set(name, httpText);
          }
        }
        if (httpTextThisBatch.size > 0) {
          emit({
            type: "warning",
            code: "bcdev-http-text-differs",
            message: [
              `[lethal] bcdev-http-text-differs: ${httpTextThisBatch.size} baseline test(s) failed with`,
              `BC's web-service HTTP text (${[...httpTextThisBatch.keys()].join(", ")}). VS Code, the hub`,
              "and your CI report another text for the same call (R706, R712); a test that asserts the",
              "other text is dropped here, so mutants only it would kill may read survived or unscored.",
              "No verdict was changed (R713).",
            ].join(" "),
          });
        }
        // R31 (a test the SOURCE declares but the server returned no result for) no longer needs a
        // session-level accumulator here: `unsupportedTests`/`staleTestApp`/`testPageUnsupported` are
        // now folded from `baseline-batch-finished`'s per-test `classification` (report-fold.ts),
        // which the emit above already computes independently via `describeStaleTestApp` — see that
        // emit's doc comment for why it is kept independent of this loop. Since R139 that fold is
        // unreachable on both producers anyway, because the session refuses before it can be built;
        // it stays in place for any future producer that classifies without warranting a refusal.

        // R140: built BEFORE the split, not after, because fallback 2 now consults it. It answers
        // one question for the split — "did a test that could not pass at baseline nevertheless
        // execute something in this object?" — and the same index then serves its original purpose
        // below (`unsupportedCoverage`), so the two consumers cannot drift onto different evidence.
        const unsupportedIndex = buildCoverageIndex(
          unsupportedBaseline.map((b) => ({
            ref: b.ref,
            ...(b.verdict.coverage !== undefined ? { coverage: b.verdict.coverage } : {}),
          })),
        );
        // R609: a test al-runner-v3 refused mid-run carries the coverage it reached, for the NOTE
        // only. Fallback 2 must not see it (its byObject would make a trigger mutant decline, which
        // moves selection), so the split gets this index and only `unsupportedCoverage` the full one.
        const isV3Refused = (b: { verdict: TestVerdict }) =>
          b.verdict.runnerRow === "runner-refused";
        const unsupportedIndexForSplit = buildCoverageIndex(
          unsupportedBaseline
            .filter((b) => !isV3Refused(b))
            .map((b) => ({
              ref: b.ref,
              ...(b.verdict.coverage !== undefined ? { coverage: b.verdict.coverage } : {}),
            })),
        );
        v3RefusedThisBatch = new Set(
          unsupportedBaseline.filter(isV3Refused).map((b) => qualifiedTestName(b.ref)),
        );

        // 5. coverage filter (capability-gated)
        let perMutantTests: ReadonlyMap<string, readonly TestMethodRef[]>;
        // R-agent-output: which attribution path placed each mutant's covering tests. Empty on the
        // `coverage: "none"` branch below, where every mutant runs every green test by construction
        // and no attribution happened at all — distinct from "attributed, then fell back".
        let coverageAttribution: ReadonlyMap<string, CoverageAttribution> = new Map();
        let uncovered: readonly MutantManifestEntry[] = [];
        // R192: which of `uncovered` R175 flagged unplaceable, persisted with each `no-coverage` row.
        let unplaceableIds: ReadonlySet<string> = new Set();
        // R298: which of `uncovered` are refused (wrapped objects), with the sentence naming why.
        let refusedIds: ReadonlyMap<string, string> = new Map();
        // R975: which of `uncovered` the LINE rule decided (no test hit the statement).
        let lineUncoveredIds: ReadonlySet<string> = new Set();
        // R197: how narrow each test is, for the covering-test order. Empty under "none", where
        // there is no attribution to be narrow about and the order falls through to duration.
        let memberCounts: ReadonlyMap<string, number> = new Map();
        if (caps.coverage === "none") {
          perMutantTests = new Map(execute.map((m) => [m.mutantId, greenTests.map((b) => b.ref)]));
        } else {
          const index = buildCoverageIndex(
            greenTests.map((b) => ({
              ref: b.ref,
              ...(b.verdict.coverage !== undefined ? { coverage: b.verdict.coverage } : {}),
            })),
            // R975: trigger mutants are placed by line where every test has line coverage. R926's
            // condition: only rows in `lineEvidence` count (rows that ran this session, and a reused
            // snapshot's, PR-25). The isolation mode is the one `baseline` ended under: `select` runs
            // right after any `isolation: "auto"` choice, and the per-mutant reach check still compares modes.
            { lines: true, lineTrusted: (ref) => lineEvidence.has(ref) },
          );
          const split = coverageFilter(
            execute.filter((m) => !candidates.has(m.mutantId)),
            index,
            greenTests.map((b) => b.ref),
            unsupportedIndexForSplit,
            // R175: only the HUB resolver is blind to locals. `fenced` names them by parsing the
            // source, measured, so there the widening would fire only on a naming FAILURE and would
            // hide it as object-level coverage.
            //
            // R220: asked as "is this a HUB mode" rather than "is this not `fenced`", because
            // `al-runner` resolves members through `line-map.ts` exactly as `fenced` does and must
            // get the same answer. Spelling it as a comparison against one mode's NAME meant every
            // new source-parsing mode silently opted into the widening it must not have.
            isHubCoverageMode(caps.coverage),
            batchRefused,
            (code, message) => emit({ type: "warning", code, message }),
          );
          perMutantTests = split.covered;
          refusedIds = split.refused;
          coverageAttribution = split.attribution;
          uncovered = split.uncovered;
          unplaceableIds = split.unplaceable;
          lineUncoveredIds = split.lineUncovered;
          memberCounts = memberCountsByTest(index.byMember);
          // R644 (minor 3): the history candidates' covering tests, in a SECOND call that emits
          // nothing, so `coverage-split` (and `untargetedTriggerCount`) count only what the first
          // call decided, as before R644. Merged so a candidate that is not lent takes every
          // ordinary path below, `no-coverage` included.
          if (candidates.size > 0) {
            const forCandidates = coverageFilter(
              execute.filter((m) => candidates.has(m.mutantId)),
              index,
              greenTests.map((b) => b.ref),
              unsupportedIndexForSplit,
              isHubCoverageMode(caps.coverage),
              batchRefused,
              () => {}, // emits nothing: the console lines count the first call's mutants only
            );
            perMutantTests = new Map([...perMutantTests, ...forCandidates.covered]);
            refusedIds = new Map([...refusedIds, ...forCandidates.refused]);
            coverageAttribution = new Map([...coverageAttribution, ...forCandidates.attribution]);
            uncovered = [...uncovered, ...forCandidates.uncovered];
            unplaceableIds = new Set([...unplaceableIds, ...forCandidates.unplaceable]);
            lineUncoveredIds = new Set([...lineUncoveredIds, ...forCandidates.lineUncovered]);
          }
          // coverage-split: accumulated per batch AT SPLIT TIME, and folded into
          // `SessionReport.untargetedTriggerCount` by report-fold.ts rather than a session-level
          // accumulator here — see events.ts's doc comment on why this is the strongest single
          // argument for events over the old end-of-run bag.
          emit({
            type: "coverage-split",
            batchIndex: batchIdx,
            untargetedTriggerCount: split.untargetedTriggerCount,
            coveredCount: split.covered.size,
            noCoverageCount: split.uncovered.length,
            unplaceableCount: split.unplaceable.size,
            unplaceableMutants: [...split.unplaceable].sort(),
          });
        }
        reportDrift(perMutantTests);
        // A mutant uncovered by any GREEN test but covered by a non-passing
        // baseline test is `error` (score-excluded) with a named note — never a
        // silent `no-coverage` false-negative (a real test DOES cover it; it just
        // couldn't run). `unsupportedCoverage` reuses coverageFilter against the
        // second index; empty for coverage:"none" (uncovered is empty there too).
        //
        // Its `untargetedTriggerCount` is deliberately NOT folded into the session tally, and stays
        // structurally 0 after R140. A table trigger reaches `uncovered` by two routes: (a) fallback 2
        // DECLINED because `unsupportedIndex.byObject` holds its object key — the same key FALLBACK 1
        // looks up in this call, on this same index, so it resolves here at object level and can never
        // reach this call's own fallback 2; (b) R975's LINE rule found no test that hit its statement
        // (`lineUncoveredIds`). Route (b) did not consult this index, so it is passed here ONLY when
        // `unsupportedIndex.byObject` holds its object (R140's naming of the failing test); otherwise
        // it would take fallback 2 and be handed every failing test. Were that ever to change, counting
        // it would double-count mutants the SESSION already ran against every green test. The
        // number on the report means "took the all-green-tests fallback in the run that decided the
        // verdict", and this call decides no verdict.
        const unsupportedCoverage =
          uncovered.length === 0
            ? new Map<string, readonly TestMethodRef[]>()
            : coverageFilter(
                // R298: a refused mutant was decided by the green split; it is left out here so
                // its refusal is not warned a second time. `batchRefused` stays as the guard.
                uncovered.filter(
                  (m) =>
                    !refusedIds.has(m.mutantId) &&
                    (!lineUncoveredIds.has(m.mutantId) ||
                      unsupportedIndex.byObject.has(
                        objectKeyOf(m.objectType, m.codeunitId, `mutant ${m.mutantId}`),
                      )),
                ),
                unsupportedIndex,
                unsupportedBaseline.map((b) => b.ref),
                undefined,
                true,
                batchRefused,
                (code, message) => emit({ type: "warning", code, message }),
              ).covered;
        // R69 (closed): a mutant covered ONLY by a test this session cannot run is NAMED rather
        // than silently scored `no-coverage`. Recording is deferred until after the fenced mutant
        // loop below so the note can quote what THIS batch observed; everything with no such
        // covering test is recorded `no-coverage` right here. There is no second execution path to
        // resolve these on — the client-services router that would have run them was measured
        // unprofitable and DELETED (`c1da575`, ROADMAP R69/R74/R75/R78). Do not reintroduce one
        // without re-reading those four rows.
        unsupportedOnlyCandidates = [];
        for (const m of uncovered) {
          const covering = unsupportedCoverage.get(m.mutantId);
          const coveringNames = (covering ?? []).map(qualifiedTestName);
          if (coveringNames.length > 0 && coveringNames.every((n) => v3RefusedThisBatch.has(n))) {
            // R609: every test that reaches it is one al-runner v3 refused. The verdict stays
            // `no-coverage` (counts and frozen tables do not move); only the note is added, in the
            // slot R298's refusal sentence uses.
            record(
              cfg.store,
              runId,
              m,
              "no-coverage",
              outcomes,
              batchIdx,
              emit,
              undefined,
              unsupportedCoverageNote(
                [...new Set(coveringNames)].sort(),
                refusedThisBatch,
                testPageThisBatch,
                v3RefusedThisBatch,
                httpTextThisBatch,
              ),
              undefined,
              0,
              [],
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              unplaceableIds.has(m.mutantId),
            );
          } else if (covering !== undefined && covering.length > 0) {
            unsupportedOnlyCandidates.push({ mutant: m, covering });
          } else {
            record(
              cfg.store,
              runId,
              m,
              "no-coverage",
              outcomes,
              batchIdx,
              emit,
              undefined,
              // R298: a refused object's mutant says WHY it reads no-coverage, per row.
              refusedIds.get(m.mutantId),
              undefined,
              0,
              [],
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              unplaceableIds.has(m.mutantId),
            );
          }
        }

        // R644: lend a history candidate only when every test covering it NOW is one it faced in
        // the run that scored it. A test red at that run's baseline never ran against it, so a
        // candidate it covers now is executed. No record (NULL, `[]`, ambiguous) is never lent.
        // A candidate step 5 recorded `no-coverage` has no entry and is skipped here, as in 5b.
        const lent = new Set<string>();
        const notFaced: MutantManifestEntry[] = [];
        const noRecord: MutantManifestEntry[] = [];
        for (const m of execute) {
          const faced = candidates.get(m.mutantId);
          const covering = perMutantTests.get(m.mutantId);
          if (faced === undefined || covering === undefined) continue;
          if (faced === null) {
            noRecord.push(m);
            continue;
          }
          if (!facedEveryCoveringTest(faced, covering)) {
            notFaced.push(m);
            continue;
          }
          lent.add(m.mutantId);
          // The report row is unchanged (`coveringTests` [], this run ran it against nothing); the
          // STORE row keeps the source's list, so the run after this one can lend it again.
          const rowId = record(cfg.store, runId, m, "known-survivor", outcomes, batchIdx, emit);
          cfg.store.keepFacedTests(rowId, faced);
        }
        if (noRecord.length > 0) {
          emit({
            type: "warning",
            code: "history-survivor-no-record",
            message: `[lethal] --skip-known-survivors: batch ${batchIdx}: ${noRecord.length} survivor(s) of the latest finished run have no record of the tests they were run against (a row lent before R644, or written before R192), so they are executed, not skipped: ${namesSample(noRecord.map((m) => m.mutantId))} (R644).`,
          });
        }
        if (notFaced.length > 0) {
          emit({
            type: "warning",
            code: "history-tests-not-faced",
            message: `[lethal] --skip-known-survivors: batch ${batchIdx}: ${notFaced.length} survivor(s) of the latest finished run are covered now by a test they were not run against there (a test red at that run's baseline, or coverage that changed), so they are executed, not skipped: ${namesSample(notFaced.map((m) => m.mutantId))} (R644).`,
          });
        }
        const remaining = lent.size === 0 ? execute : execute.filter((m) => !lent.has(m.mutantId));

        // 5b. R47 resume: record the mutants a prior run already scored, WITHOUT executing them, and
        // hand only the remainder to the per-mutant loop.
        //
        // Deliberately placed here rather than beside the history filter at step 2, because the
        // covering-test list and its attribution are computed at step 5 and a carried verdict
        // deserves this run's fresh ones — a resumed survivor must still be actionable (which tests
        // ran it, by which attribution path), and those were never in the database.
        //
        // The `perMutantTests.get(...) === undefined` skip is the same guard the worker shards use:
        // step 5 has ALREADY recorded those mutants as `no-coverage`, and `mutants` has no unique
        // constraint on (run_id, mutant_code), so a second record() would silently duplicate rather
        // than fail.
        let toExecute: MutantManifestEntry[] = remaining;
        if (resumeState !== undefined) {
          toExecute = [];
          const carryNotFaced: MutantManifestEntry[] = [];
          const carryNoRecord: MutantManifestEntry[] = [];
          // PR-505: every mutant with a RECORDED verdict that this resume re-runs, by reason, so a re-run is never
          // silent (R1229's first live proof re-ran 54 survivors with no word). `not-faced` and `no-record` keep
          // their own warnings above; these are the rest.
          const recordedRerun = new Map<string, string[]>();
          const rerunBecause = (why: string, m: MutantManifestEntry) => {
            const list = recordedRerun.get(why) ?? [];
            list.push(m.mutantId);
            recordedRerun.set(why, list);
          };
          // PR-456: a resume across a restart that lost the database carries SURVIVORS only, and only
          // of a batch whose fresh baseline equalled the prior run's (`restartDecision.carry`).
          const restartMode = resumeState.restart !== undefined;
          const rowBatchHashes = new Map<number, string | null>();
          let restartCarried = 0;
          let restartKillsRerun = 0;
          let restartSeeded = 0;
          for (const m of remaining) {
            const covering = perMutantTests.get(m.mutantId);
            if (covering === undefined) continue; // step 5 already recorded no-coverage
            // R53's stranded skips were recorded at step 1b', before coverage (R-646c).
            const carried = carriedVerdictFor(resumeState.index, m);
            if (carried === undefined) {
              // PR-505: a recorded verdict exists for this mutant, by key or by rule 2's member site, yet it is not
              // carried: say why. (A recorded `no-coverage` is never carried by design, R621, and is not counted.)
              const rec = recordedVerdictOf(resumeState.index, m);
              if (rec !== undefined && rec !== "no-coverage")
                rerunBecause(
                  isCarryDisabled(m, resumeState.index.carryDisabled)
                    ? "carry-disabled (R307: shares a tuple with a site a run numbered no ordinal for)"
                    : "carry-refused (R391: the recorded key may name another mutant)",
                  m,
                );
              toExecute.push(m);
              continue;
            }
            if (restartMode) {
              // PR-456: the row's whole decision (`restartRowAction`, exported so the offline harness
              // runs the same code): a kill is re-run with its killer seeded; a survivor carries only
              // for an equal batch, through the batch gate and R646.
              const act = restartRowAction({
                carried,
                covering,
                decision: restartDecision,
                tests,
                priorRunId: resumeState.runId,
                rowBatchHash: (b) => {
                  if (!rowBatchHashes.has(b)) {
                    rowBatchHashes.set(
                      b,
                      cfg.store.snapshotBatchHash(resumeState.runId, b)?.batchHash ?? null,
                    );
                  }
                  return rowBatchHashes.get(b) ?? null;
                },
              });
              if (act.kind === "kill") {
                // Its prior killer goes into R197's ledger FIRST, as an ordering hint only (D6). A
                // seeded killer moves no verdict (R577 reproduces the kill live).
                restartKillsRerun += 1;
                if (act.seed !== undefined) {
                  seedKill(killLedger, m, act.seed);
                  restartSeeded += 1;
                }
                toExecute.push(m);
                continue;
              }
              if (act.kind === "rerun") {
                if (act.why === "no-record") carryNoRecord.push(m);
                else if (act.why === "not-faced") carryNotFaced.push(m);
                else
                  rerunBecause(
                    act.why === "batch"
                      ? "restart-batch (PR-456: this batch's fresh baseline did not equal the prior run's)"
                      : `restart-${act.why} (PR-456)`,
                    m,
                  );
                toExecute.push(m);
                continue;
              }
            }
            // R646: R644's rule for a carried survivor. A test green in this session's baseline but
            // red where it was scored covers it now and never ran against it, so it is re-run. A
            // kill carries as is: a test failed under it, whatever else covers it now.
            const survivor = carried.verdict === "survived" || carried.verdict === "known-survivor";
            if (survivor && !restartMode) {
              const faced = carried.coveringTests;
              if (faced === undefined || faced.length === 0) {
                carryNoRecord.push(m);
                toExecute.push(m);
                continue;
              }
              if (!facedEveryCoveringTest(faced, covering)) {
                carryNotFaced.push(m);
                toExecute.push(m);
                continue;
              }
            }
            const carriedRowId = record(
              cfg.store,
              runId,
              m,
              carried.verdict,
              outcomes,
              batchIdx,
              emit,
              carried.killingTest,
              carried.failureNote,
              undefined,
              carried.durationMs,
              covering.map((ref) => qualifiedTestName(ref)),
              coverageAttribution.get(m.mutantId),
              undefined,
              true, // carried
              undefined,
              carried.runner,
              undefined,
              undefined,
              // R47/R54: NOT `runId` (this session's own id) — see record()'s `fromRunId` doc
              // comment. `resumeState` is defined in this branch (`if (resumeState !== undefined)`
              // above), so its `runId` — the PRIOR run this verdict was carried from — is in scope.
              resumeState.runId,
              undefined, // permissionRefusedTest — a carried verdict re-runs nothing
              // R86: the prior run's own account of why this kill died, carried through unchanged.
              // Dropping it here would make a resumed report quietly less informative than the run it
              // resumed, which is the drift `carried.runner` was added to close for the runner tag.
              carried.killingTestFailure,
              undefined, // unplaceable
              carried.killPosition,
              undefined, // reach
              undefined, // killingTestRef
              carriedReproduction(carried),
              carried.stopEvidence,
              // PR-456: a row carried across a restart (or from a run that did) keeps the caveat.
              restartMode || resumeState.priorAcrossRestart,
            );
            if (restartMode || resumeState.priorAcrossRestart) {
              cfg.store.markResumedAcrossRestart(runId);
              if (restartMode) restartCarried += 1;
            }
            // R644 (build review I2): a carried survivor was not run here, so its STORE row keeps
            // the tests it faced where it was scored, never the tests covering it now; a later
            // history session reads that list as "faced". The report row above is unchanged.
            if (survivor) {
              cfg.store.keepCarriedFacedTests(carriedRowId, carried.coveringTests ?? []);
            }
            // R1179: a carried kill feeds the session's one ledger (R197) before any remaining
            // mutant is walked, so the walk orders tests as a fresh run would. No single killer: no
            // seed (counted in the resume-reusing-run line).
            if (isSeedableCarriedKill(carried)) {
              const killer = carriedKillerRef(carried, tests);
              if (killer !== undefined) recordKill(killLedger, m, killer);
            }
          }
          // PR-456 (D4, NIT9): said once per batch, at its decision and AFTER the carries happened (R969's
          // rule: never claim a carry that did not). It names both generations and both database ids.
          if (resumeState.restart !== undefined) {
            const r = resumeState.restart;
            const where = `run ${resumeState.runId}, server generation ${r.priorGeneration} -> ${r.generation}, database ${r.priorDatabaseId} -> ${r.databaseId}`;
            const kills = `${restartKillsRerun} prior kill(s) are re-run${restartSeeded > 0 ? `, ${restartSeeded} with the prior killer tried first` : ""}`;
            emit({
              type: "warning",
              code: "resume-across-restart",
              message:
                restartDecision?.carry === true
                  ? `[lethal] --resume across a restart (${where}): batch ${batchIdx}: carried ${restartCarried} survivor(s). The fresh baseline equals the one run ${resumeState.runId} measured for this instrumented source, but equality was checked on the unmutated baseline only: those survivors were measured on the earlier database. ${kills}.`
                  : `[lethal] --resume across a restart (${where}): batch ${batchIdx}: re-run, nothing carried (${restartDecision?.reason ?? "no decision was made for this batch"}). ${kills}.`,
            });
          }
          if (carryNoRecord.length > 0) {
            emit({
              type: "warning",
              code: "resume-survivor-no-record",
              message: `[lethal] --resume: batch ${batchIdx}: ${carryNoRecord.length} survivor(s) of run ${resumeState.runId} have no record of the tests they were run against (a row written before R192, or lent before R644), so they are executed, not carried: ${namesSample(carryNoRecord.map((m) => m.mutantId))} (R646).`,
            });
          }
          if (carryNotFaced.length > 0) {
            emit({
              type: "warning",
              code: "resume-tests-not-faced",
              message: `[lethal] --resume: batch ${batchIdx}: ${carryNotFaced.length} survivor(s) of run ${resumeState.runId} are covered now by a test they were not run against there (a test red at that run's baseline, or coverage that changed), so they are executed, not carried: ${namesSample(carryNotFaced.map((m) => m.mutantId))} (R646).`,
            });
          }
          if (recordedRerun.size > 0) {
            emit({
              type: "warning",
              code: "resume-recorded-not-carried",
              message: resumeRecordedNotCarriedMessage(batchIdx, resumeState.runId, recordedRerun),
            });
          }
        }
        // PR-556 (R1279): the hybrid gate, after resume (a carried row is BC's own) and before the loop. R7 first.
        if (hybridPlan !== undefined) {
          checkBatchTests(
            hybridPlan.tests,
            baseline.map((b) => qualifiedTestName(b.ref)),
          );
          const gated = gateBatch(hybridPlan, remaining, toExecute, (id) =>
            perMutantTests.get(id)?.map((ref) => qualifiedTestName(ref)),
          );
          toExecute = gated.toExecute;
          emit({
            type: "hybrid-batch-gated",
            batchIndex: batchIdx,
            tests: hybridPlan.tests,
            decisions: gated.decisions,
          });
        }
        return {
          mutants: toExecute,
          perMutantTests,
          coverageAttribution,
          baselineDuration,
          measuredDuration: measuredDurationOf(greenTests),
          memberCountsByTest: memberCounts,
        };
      };
      const scored = await scoreBatch(scope, {
        batchIndex: batchIdx,
        artifactId: compiled?.artifactId,
        tests,
        // R955: the runnable mutants: a stranded one is already recorded as skipped.
        mutantCount: runnable.length,
        // R686 (build review B1): a hook session's proven app is the read AFTER its hook, which the
        // pre-lease membership check never saw; only a hook-free session's proof covers the check.
        testsCompiledInPublishedPackage:
          envPublishes === undefined &&
          testArmEvidence.kind === "compiled" &&
          testArmEvidence.from === "published-package",
        targetObjectIds: sessionTargetIds,
        frameSource,
        snapshot: {
          batchDir,
          testDir: cfg.testDir,
          // R318: a snapshot stores the baseline's coverage as the line map of ITS day named it,
          // and before R318 a renamed split member's lines had no name. Its key (instrumented
          // bytes, test app) cannot tell, so a batch holding such a member never reuses one: the
          // baseline runs again. 0 known sites; the cost is that one baseline.
          // R857: under --isolate-tests a resume runs its baseline again: the warm-up needs its rows.
          // PR-456: and in restart mode every batch measures a FRESH baseline: it is the one the prior
          // run's is compared with (a reuse would compare the prior run's baseline with itself).
          allowReuse:
            resumeState !== undefined &&
            resumeState.restart === undefined &&
            cfg.backend.isolatesTests !== true &&
            cfg.backend.baselineBatchingKnobOff !== true && // PR-235: a stored baseline may be batched
            cfg.backend.isolationAuto !== true && // R896 (review 1)
            // R1008: serve-entries' warm-up needs its baseline rows, as R857; PR-21 (L5): unless the
            // backend takes them back from the snapshot after a re-check (`recheckReusedBaseline`)
            (cfg.backend.resumeRunsBaseline !== true ||
              cfg.backend.recheckReusedBaseline !== undefined) &&
            !manifest.mutants.some((m) => m.coverageArmNames !== undefined),
          closedWorld: sessionClosedWorld,
          ...(resumeState !== undefined ? { resumedRunId: resumeState.runId } : {}),
          ...(historyTestApp !== undefined ? { provenTestApp: historyTestApp } : {}),
          ...(sessionGeneration !== undefined
            ? { serverGeneration: sessionGeneration, sessionBuild } // PR-559 (review S1)
            : {}),
          lendingSession,
        },
        select,
      });
      if (scored === "budget-in-baseline") break; // R955: reported once, after the loop
      if (scored === "unsafe") break; // stop the whole session: no mutant scheduling, no next batch
      if (scored === "nothing-to-run") continue;
      // R69 (closed): record this batch's unsupported-only candidates — deliberately AFTER both
      // fenced-mutant-loop branches above (sequential and worker fan-out) and after the
      // attestation gate right above, never interleaved with either, because the note quotes
      // what those loops observed. Skipped entirely once `safety.isUnsafe`:
      // the fenced loop or the attestation gate just latched for a reason of their own, and a
      // batch already abandoned records nothing further (matches every other post-latch branch
      // in this function).
      // R69 CLOSED (measured 2026-08-02): a mutant covered ONLY by a test the fenced session
      // cannot run is NAMED and left unscored. It is not recovered, and nothing here tries — the
      // client-services routed path that would have recovered it was measured to be worth 2.30%
      // of a real app's mutants and deleted (see ROADMAP R69, docs/measurements §"R69's go/no-go").
      // Naming it is the shipped value: `unsupportedCoverageNote` quotes BC's own refusal, so a
      // reader sees "your TestPage test cannot run on this path", not a silent `no-coverage`.
      if (unsupportedOnlyCandidates.length > 0 && !safety.isUnsafe) {
        for (const c of unsupportedOnlyCandidates) {
          const qualified = [...new Set(c.covering.map(qualifiedTestName))].sort();
          record(
            cfg.store,
            runId,
            c.mutant,
            "error",
            outcomes,
            batchIdx,
            emit,
            undefined,
            unsupportedCoverageNote(
              qualified,
              refusedThisBatch,
              testPageThisBatch,
              v3RefusedThisBatch,
              httpTextThisBatch,
            ),
          );
        }
      }
      // Task 12 (spec §8/§12): an in-flight-unknown deadline anywhere in this batch's mutant
      // loop latches `safety` and records a durable quarantine — no further batch may schedule
      // any work-plane call (deploy/activate/run) against a tier that may still be stranded.
      if (safety.isUnsafe) break;
    }
  } catch (caught) {
    // PR-99 (build review #1): at N > 1 lane 0's session-first warm-up runs inside a queue unit, so its
    // R960/R786 fallback arrives wrapped in the queue's stop. Nothing is scored before that warm-up (no lane
    // >= 1 starts before it), so unwrap it to the raw error it was before the split.
    const err =
      caught instanceof ParallelStopError &&
      caught.cause instanceof AlRunnerV3ServeFallbackWarmupError
        ? caught.cause
        : caught;
    // Layer 5C-B1 (design §6): every work-plane dispatch — deploy, activate AND run — is guarded
    // by the latch, and the latch can now be set ASYNCHRONOUSLY (the renew heartbeat fires on a
    // timer, mid-mutant). A guard that refuses a dispatch is the system working as designed, not
    // a session failure: the latch already recorded WHY, this batch's verdicts are invalidated
    // below, and the report carries `quarantined`. Rejecting here instead would throw all of that
    // away. Every other error still propagates untouched.
    if (!(err instanceof SessionUnsafeError)) {
      failing = true;
      failure = { error: err };
      // R786: the serve attempt falls back to one-shot in a NEW run; this one is marked so a later
      // `--resume` never picks it up, and the error names it.
      if (err instanceof AlRunnerV3ServeFallbackWarmupError) {
        cfg.store.abandonRun(runId);
        err.abandonedRunId = runId;
      }
      throw err;
    }
  } finally {
    // PR-511 amendment 4 item 2: once per run, on every way out, and BEFORE the lease is released (no server call
    // without a lease). It never throws over the run's own outcome.
    await restoreClientSuite(cfg.backend, emit, safety.isUnsafe);
    let late: Error | undefined;
    try {
      late = await closeLeaseScope({
        backend: cfg.backend,
        safety,
        leaseSession,
        emit,
      });
    } finally {
      // Layer 5C-B1 (design §6, verbatim): "at session end — after the batch loop breaks, before
      // buildReport — invalidate the CURRENT batch's verdicts". The artifact those verdicts came
      // from was deployed under a lease this session can no longer prove it held, so nothing
      // measured against it is trustworthy. EARLIER batches stand: every RunMutant in them was
      // individually phase-1/phase-3 fence-validated, so invalidating them would be
      // over-invalidation.
      //
      // Deliberately NOT delegated to design §G's attestation gate — that gate skips a batch that
      // already earned a clean attestation, which a batch can do moments before the lease is lost.
      //
      // R508: in the store too, and in a `finally` so it runs even when the session is failing or
      // the teardown throws. After `closeLeaseScope` so the teardown and the lease release always
      // run, even if this write throws.
      // PR-466: the slowdown stop's window is written again too, for a row an in-flight worker recorded after it.
      try {
        correctStoreAtEnd(
          cfg.store,
          runId,
          leaseSession,
          safety,
          emit,
          late,
          failure,
          slowdownMonitor,
        );
      } finally {
        // PR-466 (S5): one console line, never an event: no warning set moves.
        if (slowdownMonitor !== undefined) {
          (cfg.tierSlowdownLine ?? ((l: string) => console.warn(l)))(slowdownMonitor.armingLine());
          // PR-589 review S4: a monitor the suspend log silenced (most readings dropped) is said in the report, so it
          // cannot be read as a quiet one. A host-following warning (LOGGED_ONLY in the gates).
          const silenced = slowdownMonitor.sleepDropWarning();
          if (silenced !== undefined)
            emit({ type: "warning", code: TIER_SLOWDOWN_SLEEP_DROPPED_CODE, message: silenced });
        }
      }
    }
    surfaceLateRefusal(late, failing, safety, emit);
  }

  // R912: the budget stop is reported once, with the batches that never started.
  if (timeBudget?.reached !== undefined) {
    emit({
      type: "time-budget-reached",
      budgetSeconds: Number.isFinite(timeBudget.seconds) ? timeBudget.seconds : 0,
      ...(timeBudget.signalled && timeBudget.memory === undefined
        ? { stoppedBySignal: true as const }
        : {}),
      ...(timeBudget.memory !== undefined ? { stoppedByMemory: timeBudget.memory } : {}),
      ...(timeBudget.churn !== undefined ? { stoppedByDaemonChurn: timeBudget.churn } : {}),
      ...slowdownFields(timeBudget),
      unscheduledCount: timeBudget.reached.unscheduledCount,
      batchesNotStarted: Math.max(0, artifacts.length - timeBudget.reached.firstUnstartedBatch),
      ...(timeBudget.reached.baselineStopped !== undefined
        ? { baselineStopped: timeBudget.reached.baselineStopped }
        : {}),
    });
  }

  // R391: one warning for every recorded verdict a key matched but `carryRecord` refused.
  if (carryCurrent.refused.size > 0) {
    emit({
      type: "warning",
      code: "carry-refused-renumbered",
      message: `[lethal] ${carryCurrent.refused.size} mutant(s) matched a recorded verdict by identity key, but that verdict was not carried and the mutant is scored in this run: the source changed since the recorded run (or that run predates the record of it), and the mutant is a twin in its file in either run, or no record of it in its own file was found. A key holds no file, so after an edit it can name another twin (R391).`,
    });
  }

  // R389 (sol's review): zero dependents is a point-in-time answer. Asked again now, after
  // execution: only the same closed answer upgrades the recorded open-world digests. Any other
  // answer keeps them open and revokes the run's test-app identity, so nothing carries from it.
  if (pendingClosedWorld !== undefined) {
    const again = await pendingClosedWorld.recheck();
    if (sameClosedWorld(pendingClosedWorld.guard, again)) {
      // One transaction: the closed-world digests, and reuse enabled for the run and its snapshots.
      // R495/R496: the row holds the pending identity only when it was recorded proven
      // (`historyTestApp`); a run whose digests were withdrawn under the lease (F9) gets none back.
      if (historyTestApp !== undefined) {
        cfg.store.confirmClosedWorld(
          runId,
          PENDING_SUFFIX,
          pendingClosedWorld.digests,
          pendingClosedWorld.parts,
        );
      } else if (cfg.store.testDigests(runId) !== null) {
        cfg.store.setTestDigests(runId, pendingClosedWorld.digests, pendingClosedWorld.parts);
      }
    } else {
      // R601 (review I-A, orchestrator ruling): every flip, fresh or resumed, revokes with itself
      // the project's runs still pending under this package (either closed tag) on this server.
      const chained =
        historyTestApp === undefined
          ? []
          : cfg.store.revokeTestAppHash(runId, REVOKED_SUFFIX, {
              projectPath: cfg.projectDir,
              pendingHashes: pendingIdentitiesOf(historyTestApp.hash),
            });
      // R601 (delta review I-1): say which other runs this flip revoked.
      const alsoRevoked =
        chained.length === 0
          ? ""
          : `; it also revoked ${chained.length} run(s) of this project still pending on this server (${chained.join(", ")}), so they cannot be resumed (R601)`;
      emit({
        type: "warning",
        code: "closed-world-changed",
        message: `[lethal] the closed-world guard answered differently after execution (${again.why}), so this run records open-world test digests and no later run carries or reuses its verdicts${alsoRevoked}`,
      });
    }
  }

  // Layer 5C-A Task 8, Task 10 (design §G): a quarantined run must NEVER be marked finished.
  // `priorSurvivorKeys` (store.ts) selects the most recent run with `finished_at IS NOT NULL` and
  // treats its "survived"/"known-survivor" mutant rows as a future session's skip-list
  // (skipKnownSurvivors). The fold's own in-memory `batch-invalidated` handling (report-fold.ts)
  // corrects only the folded report, not the store — the `mutants` rows this session already wrote
  // to `store` keep whatever verdict they had at `record()` time. `store.invalidateBatch` is the
  // SEPARATE durable correction for that: the attestation gate calls it in `scoreBatch`, and a
  // lease loss calls it in `onLost` and again in `invalidateLostBatch` (R508).
  // Leaving `finished_at` NULL for a quarantined
  // run excludes it from `priorSurvivorKeys` entirely, so those uncorrected on-disk rows (which
  // may include a false "survived" from an unproven binary) can never seed a future skip-list.
  // Verified no other consumer reads `finished_at`/`batch_count`/`baseline_green` (grepped
  // `finishRun`/`finished_at` across src/cli/itest): the only reader is `priorSurvivorKeys`'s
  // `WHERE finished_at IS NOT NULL` filter. `runs.app_version`/`app_id`/`artifact_id` provenance
  // is written by `createRun`/`recordArtifact`, never by `finishRun` — so app-version reservation
  // (clock-derived via `reserveAppVersion`, Layer 5A) has no dependency on this run ever finishing.
  if (!safety.isUnsafe) {
    // R360 I4: before this run can report success, and before `runFromCli` removes its scratch
    // folder, the highest published batch, the one still installed, must have its bundle in the
    // store. Exact lookup, never "the latest bundle", and existence only (review M-1). Checked
    // only here: a quarantined run returns its quarantined report (review M-3), finishes nothing,
    // and keeps its folder.
    const highest = cfg.store.artifactsForRun(runId).at(-1);
    if (highest !== undefined && !cfg.store.hasInstalledBundle(runId, highest.batchIndex)) {
      const prunedBy = cfg.store.trustedArtifactRecord(runId, highest.batchIndex)?.bundlePrunedBy;
      throw new InstalledBundleError(
        "bundle-missing",
        prunedBy !== undefined && prunedBy !== null
          ? `run ${runId}'s highest batch ${highest.batchIndex} (artifact ${highest.artifactId}) was pruned by run ${prunedBy} before this run finished, so the server may hold another build; run lethal run again`
          : `run ${runId} published batch ${highest.batchIndex} (artifact ${highest.artifactId}) but the store holds no installed bundle for it, so lethal verify could not read it once the scratch folder is removed`,
      );
    }
    // R912: a run stopped by its time budget is NOT finished, so `--resume` continues it.
    // PR-466 (r2a-1): nor one a tier-slowdown stop ended, even on the last row of the last batch.
    if (timeBudget?.reached === undefined && timeBudget.slowdown === undefined) {
      cfg.store.finishRun(runId, {
        batchCount: artifacts.length,
        baselineGreen: baselineGreenOverall,
      });
    }
  } else {
    emit({ type: "quarantined", reason: safety.reason ?? "unknown" });
  }
  // NOTE: `outcomes` itself is no longer sorted here — nothing reads this array any more (see the
  // comment on the `buildReport` call below), and `foldEvents` (report-fold.ts) now owns the
  // equivalent sort, applied to what IT accumulates from `collectedEvents`, so the folded report's
  // ordering still never depends on which worker finished first regardless of arrival order.
  // R654 removed three .NET al-runner readers here (R129's BC build, R148's missing
  // implementation, R583's dependency drops): no remaining backend reports any of them.
  // PR-144: the withheld-kill recheck (on by default), its own step after the main pass and its own budget. Never on a
  // quarantined session (its verdicts are not trusted), and never changes a row except through its events.
  if (
    cfg.recheck !== undefined &&
    shouldRunRecheck({ recheck: cfg.recheck, unsafe: safety.isUnsafe })
  ) {
    // PR-277: a stopped session (signal, budget, memory or churn guard) skips it; `stopped` read here, at the start.
    const stopped = stopNameOf(timeBudget);
    await runWithheldRecheck({
      ...(stopped !== undefined ? { stopped } : {}),
      abort: recheckAbort.signal,
      stopSignal: recheckStop.signal,
      events: [...collectedEvents],
      // PR-225: each target's candidate killers, from this run's own stored test results.
      notPassOf: (t) => cfg.store.notPassTestsOf(runId, t.mutant.mutantId, t.batchIndex),
      emit: (e) => emit(e),
      main: {
        ...(v3Build !== undefined
          ? { version: v3Build.version, binarySha256: v3Build.binarySha256 }
          : {}),
        sourceSha256: sourceHashAtGeneration,
        dependencySourceSha256,
      },
      budgetSeconds: cfg.recheck.budgetSeconds,
      runner: cfg.recheck.runner,
      backend: cfg.backend,
    });
  }
  // PR-537 (R1269 (b)): the shaped-survivor recheck, after PR-144's and under the same guards: never on a quarantined
  // session, and a stopped one reports it as skipped. Only ever turns a `survived` row into `killed`, by its events.
  if (cfg.shapedRecheck !== undefined && !safety.isUnsafe) {
    const stopped = stopNameOf(timeBudget);
    const skipped =
      cfg.shapedRecheck.skipped ??
      (stopped !== undefined ? `the session was stopped by ${stopped}` : undefined);
    await runShapedRecheck({
      ...(skipped !== undefined ? { skipped } : {}),
      abort: recheckAbort.signal,
      stopSignal: recheckStop.signal,
      events: [...collectedEvents],
      shaped: cfg.shapedRecheck.shaped,
      unparsed: cfg.shapedRecheck.unparsed,
      emit: (e) => emit(e),
      main: {
        ...(v3Build !== undefined
          ? { version: v3Build.version, binarySha256: v3Build.binarySha256 }
          : {}),
        sourceSha256: sourceHashAtGeneration,
        dependencySourceSha256,
      },
      budgetSeconds: cfg.shapedRecheck.budgetSeconds,
      runner: cfg.shapedRecheck.runner,
      backend: cfg.backend,
    });
  }
  // PR-277: a signal that came after the main pass's last check (during the recheck, or just before it) still makes
  // the report a signal stop, so the CLI exits with the stop's code. Nothing was left unscheduled.
  // The churn guard too, when it tripped on the last mutant (no check came after it).
  // PR-466 (r2a-1): a slowdown stop that came with nothing left to schedule NEVER finishes the run (its window's
  // rows are `error`, so `--resume` has work): the same event, with no `afterMainPass`.
  if (timeBudget.slowdown !== undefined && timeBudget.reached === undefined) {
    emit({
      type: "time-budget-reached",
      budgetSeconds: Number.isFinite(timeBudget.seconds) ? timeBudget.seconds : 0,
      ...(timeBudget.signalled && timeBudget.memory === undefined
        ? { stoppedBySignal: true as const }
        : {}),
      ...(timeBudget.memory !== undefined ? { stoppedByMemory: timeBudget.memory } : {}),
      ...(timeBudget.churn !== undefined ? { stoppedByDaemonChurn: timeBudget.churn } : {}),
      ...slowdownFields(timeBudget),
      unscheduledCount: 0,
      batchesNotStarted: 0,
    });
  } else if (
    (timeBudget.signalled || timeBudget.churn !== undefined) &&
    timeBudget.reached === undefined
  ) {
    emit({
      type: "time-budget-reached",
      budgetSeconds: Number.isFinite(timeBudget.seconds) ? timeBudget.seconds : 0,
      // The same stop fields as the main path above.
      ...(timeBudget.signalled && timeBudget.memory === undefined
        ? { stoppedBySignal: true as const }
        : {}),
      ...(timeBudget.memory !== undefined ? { stoppedByMemory: timeBudget.memory } : {}),
      ...(timeBudget.churn !== undefined ? { stoppedByDaemonChurn: timeBudget.churn } : {}),
      unscheduledCount: 0,
      batchesNotStarted: 0,
      // The run is stored finished (above): the banner and caveat say there is nothing to resume.
      afterMainPass: true,
    });
  }
  // PR-247: the mutant phase's test costs, once, sorted by test (code units); nothing when no mutant test ran.
  if (testCosts.size > 0) {
    emit({
      type: "test-costs",
      tests: [...testCosts.values()]
        .sort((a, b) => a.batchIndex - b.batchIndex || compareCodeUnits(a.test, b.test))
        .map((c) => ({
          test: c.test,
          batchIndex: c.batchIndex,
          runs: c.runs,
          ownMs: c.ownMs,
          msUnderSurvivors: c.msUnderSurvivors,
        })),
    });
  }
  // PR-584 (owner rule 2026-12-01): the server1 suspend log's verdict for this run, cross-checked with LethAL's own
  // clock (PR-252). Nothing on a host with no log (CI, the test preload). A log showing a suspend raises the
  // `run-timings-void` caveat, as does a log that cannot vouch or a suspend LethAL's own clock saw: the run's timings
  // are VOID, its verdicts are not (deadlines are monotonic, PR-264).
  emitSuspendLog(emit, runStartWallMs, clockSuspends);
  const totalMs = monoNow() - sessionStartedMs;
  emit({ type: "session-finished", elapsedMs: totalMs });
  // buildReport(statics, events) (spec 2026-08-05 §A): the closed statics set this run was GIVEN —
  // the SAME `cfg` fields the `run-configured` event above (~line 1933) was built from, one source,
  // two carriages, plus the FULL collected event stream. The two are NOT gated identically:
  // `run-configured` includes `only`/`testsOnly` whenever `cfg.only`/`cfg.testsOnly` is merely
  // `!== undefined` (an empty array still gets an entry there), while `statics` below additionally
  // requires `.length > 0` (an empty array is treated as "not narrowed", matching `buildReport`'s
  // OLD pre-refactor condition, kept unchanged on purpose — this is a pre-existing report-facing
  // rule, not something this task introduced). Everything beyond the four statics
  // (`baselineGreen`, `batches`, `outcomes`, `unsupportedTests`, ...) is now folded from
  // `collectedEvents` by `foldEvents` (report-fold.ts), never assembled here by hand. `outcomes`
  // above remains the store-durability and in-memory bookkeeping Task 3's contract (`record()`,
  // `events-orchestrator.test.ts`) still exercises directly, but it does not feed this call any
  // more — the events do.
  const statics: FoldStatics = {
    caps,
    ...(cfg.only !== undefined && cfg.only.length > 0 ? { only: { patterns: cfg.only } } : {}),
    ...(cfg.exclude !== undefined && cfg.exclude.length > 0
      ? { exclude: { patterns: cfg.exclude } }
      : {}),
    ...(resolvedOperators !== undefined && resolvedOperators.length > 0
      ? { operators: { names: resolvedOperators } }
      : {}),
    ...(cfg.lines !== undefined
      ? {
          lines: {
            ranges: cfg.lines,
            ...(cfg.changedSince !== undefined ? { changedSince: cfg.changedSince } : {}),
          },
        }
      : {}),
    ...(confirmPlan !== undefined ? { confirm: confirmPlan.given } : {}),
    ...(hybridPlan !== undefined ? { hybrid: hybridPlan.given } : {}), // PR-556
    ...(cfg.testsOnly !== undefined && cfg.testsOnly.length > 0
      ? { testsOnly: cfg.testsOnly }
      : {}),
    ...(cfg.stopHungSessions === true ? { stopHungSessions: true } : {}),
    // R172 proposal 3. Carried on BOTH the `run-configured` event (~line 4307) and these statics:
    // one `cfg` source, two carriages. This is the only statics assembly and `buildReport`'s only
    // call; a run that ends early takes its own return path and builds no report here, so there
    // is no second assembly to keep in step.
    ...(cfg.equivalenceMarks !== undefined && cfg.equivalenceMarks.length > 0
      ? { equivalenceMarks: cfg.equivalenceMarks }
      : {}),
    ...(carryDisabled !== undefined ? { carryDisabled } : {}),
    // R101(c): ALWAYS carried, including as `[]`. "No symbol was defined" is the statement a reader
    // needs when a project has an `#if` — it is the difference between measuring the branch the
    // customer ships and measuring the other one, and the report was silent about it.
    preprocessorSymbols: cfg.preprocessorSymbols ?? [],
    // R214: the effective set, which equivalence marks are matched against.
    buildSymbols,
    // R586: the v3 build, onto the measured execution contexts.
    // R807: plus the run seed the build reported back (read now, after the runs), when it reported one.
    ...(v3Build !== undefined
      ? {
          runnerBuild: {
            ...withRunSeed(v3Build, cfg.backend),
            // R857: the report says so too, as a report is read without the store.
            ...(cfg.backend.isolatesTests === true ? { isolateTests: true as const } : {}),
            ...(cfg.backend.noClient === true ? { noClient: true as const } : {}), // R907
            // R938: the environment al-runner ran under (a v3 backend always has one).
            ...(cfg.backend.environmentChoice !== undefined
              ? {
                  environment: {
                    value: cfg.backend.environmentChoice.value,
                    source: cfg.backend.environmentChoice.source,
                  },
                }
              : {}),
            // R956: the license file by path and sha256, never its contents.
            ...(cfg.backend.license !== undefined ? { license: cfg.backend.license } : {}),
            // PR-282: the company list passed as --companies.
            ...(cfg.backend.companies !== undefined ? { companies: cfg.backend.companies } : {}),
            // PR-297: the refused-cut tail was ON.
            ...(cfg.backend.refusedCutTail === true ? { refusedCutTail: true } : {}),
            // PR-256: per-entry stop groups were ON.
            ...(cfg.backend.stopGroups === true ? { stopGroups: true } : {}),
          },
        }
      : {}),
  };
  if (reachTrace !== undefined) {
    const scored = new Map<string, number>();
    for (const e of collectedEvents) {
      if (e.type !== "mutant-scored") continue;
      const key = reachSiteKey(e.mutant);
      scored.set(key, (scored.get(key) ?? 0) + 1);
    }
    reachTrace.verify(scored);
  }
  const report = buildReport(statics, collectedEvents);
  // R89: a run ASKED to resume must SAY it resumed. This is the invariant the code already claims —
  // `resolveResume` throws when it finds no target, and `resumedFrom` is keyed on the request
  // (`resume-resolved`) rather than on whether anything was carried, so `cfg.resume !== undefined`
  // entails `report.resumedFrom !== undefined` on every path there is.
  //
  // It is asserted rather than assumed because the one field report R89 exists for is precisely a
  // violation of it: a `--resume last` on a hosted DO run printed no `RESUMED:` banner and
  // re-measured 86 mutants from scratch, with a valid unfinished target sitting in the store
  // holding 113 verdicts. Three explanations were ruled out against the code (the CLI does not drop
  // the flag; `resolveResume` cannot return quietly; `resumedFrom` was never derived from carried
  // mutants), the argv was never recovered, and the row's own conclusion is that reproduction needs
  // the invocation rather than more code reading.
  //
  // So this does not explain it. It makes the next occurrence LOUD instead of silent, and prints
  // the four facts a diagnosis needs — which is the difference between another unreproducible field
  // report and a bug someone can fix. Twelve hours of re-measurement is what the silent version
  // costs.
  if (cfg.resume !== undefined && report.resumedFrom === undefined) {
    const resolved = resumeState === undefined ? "undefined" : `runId ${resumeState.runId}`;
    const resolvedEvents = collectedEvents.filter((e) => e.type === "resume-resolved").length;
    throw new Error(
      `${resumeGuardMessage(cfg.resume, process.argv.slice(2))} runId=${runId} backend=${backendName} configFingerprint=${configFingerprint} projectDir=${cfg.projectDir} resumeState=${resolved} events=${collectedEvents.length} resumeResolvedEvents=${resolvedEvents}`,
    );
  }
  return report;
}

/** R89: the guard's message names the argv, the one fact the field report never recovered. */
export function resumeGuardMessage(resume: unknown, argv: readonly string[]): string {
  return `runSession: --resume was requested (${JSON.stringify(resume)}) but the report records no resume. Every path that reaches here should have emitted \`resume-resolved\` or thrown in \`resolveResume\`. This is R89's unexplained field report reproducing. Do not re-run: capture this message. argv=${JSON.stringify(argv)}`;
}

/** C02-04b: handed to `inLease`. `publish` runs `run` inside the lease's publication fence. */
export interface LeaseFence {
  publish<T>(run: () => Promise<T>): Promise<T>;
}

/** C02-04b: what `runNamedMutants` runs, against which installed artifact, under which lease. */
export interface NamedMutantsConfig {
  readonly backend: ExecutionBackend;
  readonly store: ResultsStore;
  /** A run row the caller created for THIS call. Verdict and test rows are written under it.
   *  Refused unless it exists, is unfinished, and is not `installed.fromRunId`. */
  readonly runId: number;
  readonly installed: InstalledArtifactRef;
  readonly requests: readonly NamedMutantRequest[];
  /**
   * C02-05's slot: runs under the lease, after acquire and the preflight `attach`, BEFORE the
   * mandatory `attach` and the baseline. Requires `lease`: its publish must hold the lease's
   * operation marker, so there is no unfenced fallback.
   *
   * The hook runs through the same shared R232 handling as runSession's `afterLeaseAcquired`
   * (`runLeaseHook`), but only the work passed to `fence.publish` is fenced. An error thrown
   * before the fence is entered, that is not a confirmed terminal failure (`AlcCompileError`
   * and `ArtifactPrepareError` are terminal), still latches the session and emits
   * `after-lease-acquired-uncertain` ("no proof that the server stopped"). Even so, the lease
   * is then released, because no marker was ever set. C02-05 should keep any pre-fence work
   * typed, or move it inside the fence.
   */
  readonly inLease?: (fence: LeaseFence) => Promise<void>;
  readonly lease?: LeaseSessionConfig;
  readonly resourceServer?: string;
  readonly resourceServerInstance?: string;
  readonly quarantineDir?: string;
  readonly mutantTimeoutMs?: number;
  readonly baselineTimeoutMs?: number;
  readonly groupRuns?: SessionConfig["groupRuns"];
  readonly nowIso?: () => string;
  readonly emit?: SessionConfig["emit"];
  /**
   * C02-06 decision 11: each of these methods runs once more with no mutant active, after the
   * covering loop, through the baseline's own dispatch. Answered in `NamedMutantsResult.rerun`.
   */
  readonly rerunOnUnmutated?: readonly TestMethodRef[];
  /**
   * C02-06 decision 13: a mutant is recorded `error`, never activated, unless EVERY one of its
   * methods had a valid green baseline run (a `pass` in a fresh session). Off: C02-04b's rule,
   * which drops a red method and scores the mutant on the rest.
   */
  readonly requireEveryMethodGreen?: boolean;
  /**
   * R-236c: tests with a reachable call that may open a TestPage, by `testKeyOf`, each with its
   * reason. Never sent: their baseline and rerun are the synthetic refused `skip`, so they are
   * never green and never run against a mutant. `lethal verify` never plans one; this is the guard.
   * REQUIRED, empty when nothing is refused (run 002, review r1 #2): an optional map let a direct
   * caller send a TestPage test. A call without it is refused before anything is read or sent.
   */
  readonly testPageRefused: ReadonlyMap<string, string>;
  /**
   * R-384: verify's reach filter. Called once, inside `select`, after the last baseline run and
   * before the first mutant run, with the baseline rows (each carrying the coverage its run
   * returned), the session's coverage mode and the INSTALLED artifact's AL sources (the files the
   * backend's line map was built from). Returns each mutant's narrowed method list and the
   * mutants left with none. A narrowed list may only REMOVE methods: one the baseline did not
   * run is refused. An unreached mutant is never sent and is answered in
   * `NamedMutantsResult.unreached`, not in `outcomes`. A throw ends the call; the lease is
   * released as for any other error.
   *
   * R-427: `notRerun` names, by `testKeyOf`, `rerunOnUnmutated` methods that are NOT rerun: tests
   * sent to no kept mutant. Refused when a key is not in `rerunOnUnmutated`, is in any kept
   * mutant's narrowed list, or had an invalid baseline (`invalidBaselineReason`). Answered in
   * `NamedMutantsResult.notRerun`.
   *
   * R536: `buildSymbols` is the source run's recorded set (the one the installed artifact and its
   * line map were built under), and `backendRefused` is the backend's own refused set after the
   * attach (`coverageRefusals()`, empty for a backend without one), so the filter refuses what the
   * run's selection refused.
   */
  readonly narrow?: (
    baseline: ReadonlyArray<{ readonly ref: TestMethodRef; readonly verdict: TestVerdict }>,
    ctx: {
      readonly coverage: CoverageMode;
      readonly alSources: readonly AlSource[];
      readonly buildSymbols: readonly string[];
      readonly backendRefused: ReadonlyMap<string, string>;
    },
  ) => {
    readonly methods: ReadonlyMap<string, readonly TestMethodRef[]>;
    readonly unreached: ReadonlySet<string>;
    readonly notRerun?: ReadonlySet<string>;
  };
  /**
   * R259: called once, after the covering loop and before the decision-11 reruns, unless the
   * session latched, with the target outcomes. Each returned request names exactly ONE method,
   * which must be in the baseline. Requests are grouped by that method; each group is its own
   * covering pass over this call's baseline (no second baseline) with a fresh kill ledger, so every
   * probe runs its method alone, first in its own call. Answered in `NamedMutantsResult.probes`,
   * never in `outcomes`.
   */
  readonly probe?: (outcomes: readonly SessionOutcome[]) => readonly NamedMutantRequest[];
}

/** R259: one `probe` request and its outcome. */
export interface NamedProbe {
  readonly request: NamedMutantRequest;
  readonly outcome: SessionOutcome;
}

/** C02-06 decision 11: one unmutated run of one method, and whether its session was fresh. */
export interface UnmutatedRun {
  readonly ref: TestMethodRef;
  /**
   * `not-run`: no result for this method. For a rerun: the session latched, or the dispatch
   * stopped, before it ran. For a baseline method: it never reached `select`. A baseline that
   * stops AND latches the session never reaches `select` at all, so the methods that DID run
   * before that stop are reported `not-run` too.
   */
  readonly outcome: TestVerdict["outcome"] | "not-run";
  readonly failureMessage?: string;
  readonly testRunsBefore?: number;
  readonly sessionId?: number;
  /** `testRunsBefore` 0 with a session id; for a rerun also a session no earlier call used. */
  readonly fresh: boolean;
}

export interface NamedMutantsResult {
  /** Exactly one per request, in request order, except the mutants in `unreached`. */
  readonly outcomes: readonly SessionOutcome[];
  /** R-384: mutant ids `narrow` left with no method, in request order. Never sent, no outcome.
   *  Absent when `narrow` was not given or not called. */
  readonly unreached?: readonly string[];
  /** Set when the session latched unsafe: the text `SessionReport.quarantined.reason` would get. */
  readonly quarantined?: string;
  /** One per baseline method, in baseline order. */
  readonly baseline: readonly UnmutatedRun[];
  /** One per `rerunOnUnmutated` method NOT in `notRerun`, in its order; empty without it. */
  readonly rerun: readonly UnmutatedRun[];
  /** R-427: test keys of the `rerunOnUnmutated` methods `narrow` said not to rerun, in
   *  `rerunOnUnmutated` order. Each ran its baseline only. Absent when `narrow` was not given or
   *  not called. */
  readonly notRerun?: readonly string[];
  /** R259: one per `probe` request, in request order; `error` when the session stopped before it
   *  ran, and invalidated with the batch like `outcomes`. Absent when `probe` was not called. */
  readonly probes?: readonly NamedProbe[];
}

/** R206 section 2.1: the server reported that tests had already run in this call's session. */
function sessionWasReused(v: { readonly testRunsBefore?: number }): boolean {
  return v.testRunsBefore !== undefined && v.testRunsBefore > 0;
}

/** C02-06 decision 11: a `ran` answer from a session nothing had run in. No keys is not fresh. */
function ranInFreshSession(v: {
  readonly testRunsBefore?: number;
  readonly sessionId?: number;
}): boolean {
  return v.testRunsBefore !== undefined && !sessionWasReused(v) && v.sessionId !== undefined;
}

function unmutatedRun(
  ref: TestMethodRef,
  v: TestVerdict | undefined,
  fresh: boolean,
): UnmutatedRun {
  if (v === undefined) return { ref, outcome: "not-run", fresh: false };
  return {
    ref,
    outcome: v.outcome,
    ...(v.failureMessage !== undefined ? { failureMessage: v.failureMessage } : {}),
    ...(v.testRunsBefore !== undefined ? { testRunsBefore: v.testRunsBefore } : {}),
    ...(v.sessionId !== undefined ? { sessionId: v.sessionId } : {}),
    fresh,
  };
}

/**
 * C02-04b: run named mutants against named test methods on an artifact that is ALREADY
 * installed, under the same lease, quarantine latch, R194 lost-ack reconciliation and R206 warm
 * confirmation as `runSession`, through the same functions. Never compiles or publishes the
 * target (decision 3). The order is decision 4 with ruling 6's preflight: every refusal that
 * needs no server first, then status, lease, preflight `attach`, `inLease`, rebind, `attach`,
 * baseline, covering, release.
 *
 * Does NOT finish `cfg.runId`: `priorSurvivorKeys` reads finished runs (see C02-06's notes).
 */
export async function runNamedMutants(cfg: NamedMutantsConfig): Promise<NamedMutantsResult> {
  const cleanups: Array<() => void> = [];
  try {
    return await runNamedMutantsBody(cfg, cleanups);
  } finally {
    for (const c of cleanups) c();
  }
}

async function runNamedMutantsBody(
  cfg: NamedMutantsConfig,
  cleanups: Array<() => void>,
): Promise<NamedMutantsResult> {
  const who = "runNamedMutants";
  // PR-479: named mutants have no client preflight, refusals or session handling; refused before anything else.
  if (isBcdevClient(cfg.backend.capabilities().kind)) {
    throw new ClientModeRefusedError(
      "named-mutants",
      "named mutants run on headless bcdev only: they have no /cs probe, no control-version check and no client refusals",
    );
  }
  // The type requires it; this catches an untyped caller (run 002, review r1 #2).
  if (!(cfg.testPageRefused instanceof Map)) {
    throw new NamedMutantError(
      `${who}: testPageRefused is required (the R-236c TestPage scan of the test app, empty when nothing is refused); without it a test that opens a TestPage could be sent`,
    );
  }
  const { backend, store, runId, installed } = cfg;
  // R1296: before any call. The baseline timeout counts: unmutated reruns and R516's confirms are sent with it.
  assertBcCallLimits(
    backend.capabilities().kind,
    cfg,
    cfg.mutantTimeoutMs ?? MIN_MUTANT_BUDGET_MS,
    cfg.baselineTimeoutMs ?? BASELINE_TIMEOUT_DEFAULT,
  );
  // Everything up to `status()` reads only the store, local files and the request.
  // Review r1 fix 1: rows written under a finished run, or under the source run, would be read
  // back by `priorSurvivorKeys` as history, and those survivors would be skipped next session.
  const run = store.getRun(runId);
  if (run === null) {
    throw new NamedMutantError(
      `${who}: run ${runId} does not exist; create a run row for this call`,
    );
  }
  if (runId === installed.fromRunId) {
    throw new NamedMutantError(
      `${who}: run ${runId} is the run that published the installed artifact; create a new run row for this call`,
    );
  }
  if (run.finished) {
    throw new NamedMutantError(
      `${who}: run ${runId} is finished; its rows are history that priorSurvivorKeys reads, so create a new run row for this call`,
    );
  }
  // R536: the installed artifact was built under the SOURCE run's symbols, so its line map must read
  // the #if arms under the same set. A run that recorded none is refused, never read as [] (R214).
  const buildSymbols = store.getRun(installed.fromRunId)?.buildSymbols ?? null;
  if (buildSymbols === null) {
    throw new NamedMutantError(
      `${who}: source run ${installed.fromRunId} recorded no build symbols (before R214), so the installed artifact's #if arms cannot be read as it was built; run lethal run again`,
    );
  }
  const { artifact, manifest } = await loadInstalledArtifact(store, installed);
  // R-384: `narrow` may replace this, inside `select`, before any mutant runs.
  let named = resolveNamedMutants(manifest, cfg.requests);
  let unreached: readonly string[] | undefined;
  // R-427: set by `narrow`; these rerun methods are skipped.
  let notRerun: readonly string[] | undefined;
  // `rerun` is answered by `testKeyOf`, so a repeated ref would report its second run twice.
  const rerunKeys = (cfg.rerunOnUnmutated ?? []).map(testKeyOf);
  const repeatedRerun = [...new Set(rerunKeys.filter((k, i) => rerunKeys.indexOf(k) !== i))];
  if (repeatedRerun.length > 0) {
    throw new NamedMutantError(
      `${who}: rerunOnUnmutated names a test method more than once: ${repeatedRerun.join(", ")}`,
    );
  }
  if (cfg.inLease !== undefined && cfg.lease === undefined) {
    throw new NamedMutantError(
      "inLease requires a lease: a publish outside the fence would not hold the lease's operation marker, and the backend's op sequence would be stale for the first RunMutant after it",
    );
  }
  const attach = backend.attach?.bind(backend);
  if (attach === undefined) {
    throw new InstalledArtifactError(
      "unsupported",
      `${who}: this backend cannot attach to an installed artifact`,
    );
  }
  handBuildSymbols(backend, buildSymbols);
  const safety = new SessionSafety();
  const caps = backend.capabilities();
  const nowIso = cfg.nowIso ?? (() => new Date().toISOString());
  // The section G gate and a lost lease only EMIT `batch-invalidated`; runSession applies them in
  // the fold. Here they are collected and applied to the returned outcomes before returning.
  const invalidations: Array<{ batchIndex: number; reason: string }> = [];
  // PR-252: suspend detection is deliberately not wired on this attach path (a few named mutants;
  // durations are monotonic anyway).
  let lastScoredSeq = 0; // R1227: the same subscriber as `runSession`'s
  const emit: RunEmitter = createEmitter([
    (e) => {
      if (e.type === "mutant-scored") lastScoredSeq = e.seq;
      if (e.type === "batch-invalidated") {
        invalidations.push({ batchIndex: e.batchIndex, reason: e.reason });
      }
    },
    ...(cfg.emit ?? []),
  ]);
  assertLeaseConfigured(caps, cfg.lease, backend, who);
  const { resourceKey, quarantineStore } = await consultQuarantine({
    who,
    caps,
    ...(cfg.resourceServer !== undefined ? { resourceServer: cfg.resourceServer } : {}),
    ...(cfg.resourceServerInstance !== undefined
      ? { resourceServerInstance: cfg.resourceServerInstance }
      : {}),
    ...(cfg.quarantineDir !== undefined ? { quarantineDir: cfg.quarantineDir } : {}),
    emit,
  });
  cleanups.push(handNotify(backend, emit));
  const status = await backend.status();
  if (!status.ok) {
    throw new Error(
      `backend not ready: ${status.details}. Run \`lethal doctor --config <path>\` for a full read-only diagnosis before retrying.`,
    );
  }
  const minMutantBudgetMs = cfg.mutantTimeoutMs ?? MIN_MUTANT_BUDGET_MS;
  const groupRuns = resolveGroupRuns({
    groupRuns: cfg.groupRuns,
    backend,
    minMutantBudgetMs,
    emit,
  });
  const { leaseSession, resyncOpSeq } = await openLeaseScope({
    lease: cfg.lease,
    backend,
    safety,
    store,
    runId,
    quarantineStore,
    resourceKey,
    nowIso,
    emit,
    scoredSeq: () => lastScoredSeq,
  });
  if (leaseSession !== undefined) {
    const ending = leaseSession;
    cleanups.push(() => ending.end());
  }
  // PR-315 (GitHub #52): once per call (`lethal verify` reaches here once), before the first mutant.
  // No stop setting here: the backend knows what it was built with.
  if (isBcdev(caps.kind) && backend.stopsHungSessions?.() !== true) {
    emit({
      type: "warning",
      code: "stop-hung-sessions-off",
      message: `--stop-hung-sessions is off: ${STOP_HUNG_SESSIONS_OFF_TEXT}`,
    });
  }
  const outcomes: SessionOutcome[] = [];
  const strict = cfg.requireEveryMethodGreen === true;
  const baselineTests = baselineTestsOf(named);
  let failing = false; // R-496: an error is already unwinding through the teardown
  let failure: { readonly error: unknown } | undefined; // R508: that error, warned if lost
  const rerunRefs = cfg.rerunOnUnmutated ?? [];
  const baselineRan = new Map<string, TestVerdict>();
  const rerunRan = new Map<string, UnmutatedRun>();
  // R259: the rows `select` was handed, reused by the probes; and the probes, once `probe` ran.
  let baselineRows: readonly BaselineRow[] | undefined;
  let probeRuns: ProbeRun[] | undefined;
  try {
    // Before the first op: a lease lost from here on invalidates THIS batch's verdicts.
    if (leaseSession !== undefined) leaseSession.currentBatchIndex = installed.batchIndex;
    // Ruling 6: a server reporting another target is refused before `inLease` changes anything.
    await attach(artifact);
    const inLease = cfg.inLease;
    if (inLease !== undefined && leaseSession !== undefined) {
      const session = leaseSession;
      await runLeaseHook({
        run: () => inLease({ publish: (run) => session.publish(run) }),
        safety,
        emit,
        who: "inLease",
        what: "inLease (test-app publish)",
      });
      // The hook's publish consumed an op seq; the first RunMutant must follow it.
      session.rebindBackend(backend);
    }
    // Mandatory: binds the transport to this artifact after anything `inLease` published.
    await attach(artifact);
    // R536: what the attached line map refuses, as the run's selection read it.
    const backendRefused = await withBackendRefusals(backend, new Map());
    const scope: BatchScope = {
      backend,
      caps,
      safety,
      leaseSession,
      resyncOpSeq,
      quarantineStore,
      resourceKey,
      nowIso,
      store,
      runId,
      emit,
      outcomes,
      killLedger: newKillLedger(),
      testCosts: new Map(),
      sessionReuse: { warned: false },
      groupRuns,
      minMutantBudgetMs,
      baselineTimeoutMs: cfg.baselineTimeoutMs ?? BASELINE_TIMEOUT_DEFAULT,
      testPageRefused: cfg.testPageRefused,
    };
    // Scored or not, `safety.isUnsafe` is read below: "scored" is returned even when the covering
    // loop latched, and every request the latch stopped is answered there.
    await scoreBatch(scope, {
      batchIndex: installed.batchIndex,
      artifactId: artifact.artifactId,
      tests: baselineTests,
      targetObjectIds: targetObjectIdsOf(artifact.alSources.map((s) => [s.path, s.text] as const)),
      select: (baseline) => {
        baselineRows = baseline;
        for (const b of baseline) baselineRan.set(testKeyOf(b.ref), b.verdict);
        const narrow = cfg.narrow;
        if (narrow !== undefined) {
          const n = narrow(baseline, {
            coverage: caps.coverage,
            alSources: artifact.alSources,
            buildSymbols,
            backendRefused,
          });
          const applied = applyNarrow(named, n, who, { rerunRefs, baselineRan });
          named = applied.named;
          unreached = applied.unreached;
          notRerun = applied.notRerun;
        }
        return selectNamed(baseline, named, scope, installed.batchIndex, strict);
      },
    });
    // R259: before the reruns, so decision 11 still reruns each new test after every mutant run.
    const probe = cfg.probe;
    if (probe !== undefined && baselineRows !== undefined && !safety.isUnsafe) {
      probeRuns = [];
      const requests = probe(outcomes);
      await runProbes(
        scope,
        manifest,
        requests,
        baselineRows,
        installed.batchIndex,
        strict,
        probeRuns,
      );
    }
    // Decision 11: after the covering loop on purpose, so a test that passes clean but fails
    // once mutant runs have touched the server is caught. Freshness for a rerun also needs a
    // session no earlier call of this run used: the ids recorded so far, grown as the loop goes.
    const skipRerun = new Set(notRerun ?? []);
    const toRerun = rerunRefs.filter((ref) => !skipRerun.has(testKeyOf(ref)));
    if (toRerun.length > 0 && !safety.isUnsafe) {
      const seen = store.sessionIdsOf(runId);
      await activateOnce(backend, safety, null);
      for (const ref of toRerun) {
        const { verdict, stop } = await dispatchUnmutated(scope, ref);
        // A verdict the dispatch stopped on (a lease loss, a strand) is not a result, so it is
        // never fresh: its method can only be `flaky-unknown`, never `flaky`.
        const fresh =
          !stop &&
          ranInFreshSession(verdict) &&
          verdict.sessionId !== undefined &&
          !seen.has(verdict.sessionId);
        if (verdict.sessionId !== undefined) seen.add(verdict.sessionId);
        rerunRan.set(testKeyOf(ref), unmutatedRun(ref, verdict, fresh));
        if (stop) break;
      }
    }
  } catch (err) {
    if (!(err instanceof SessionUnsafeError)) {
      failing = true;
      failure = { error: err };
      throw err;
    }
  } finally {
    let late: Error | undefined;
    try {
      late = await closeLeaseScope({ backend, safety, leaseSession, emit });
    } finally {
      // R508: the lost batch's event and store correction, as in `runSession`'s `finally`.
      correctStoreAtEnd(store, runId, leaseSession, safety, emit, late, failure);
    }
    surfaceLateRefusal(late, failing, safety, emit);
  }
  applyBatchInvalidations(outcomes, invalidations);

  const notRunOf = (mutant: MutantManifestEntry): SessionOutcome => {
    if (!safety.isUnsafe) {
      throw new Error(
        `${who}: ${mutant.mutantId} got no outcome although the session did not latch (a bug, not a verdict)`,
      );
    }
    return {
      mutant,
      verdict: "error",
      batchIndex: installed.batchIndex,
      failureNote: `not run: the session latched unsafe before this mutant (${safety.reason ?? "unknown"})`,
    };
  };
  const byId = new Map(outcomes.map((o) => [o.mutant.mutantId, o]));
  const answered = named.map(({ mutant }) => byId.get(mutant.mutantId) ?? notRunOf(mutant));
  // R259: a lost lease or an unattested batch discards the probes' verdicts too.
  const probeOutcomes = probeRuns?.map((p) => p.outcome ?? notRunOf(p.mutant));
  if (probeOutcomes !== undefined) applyBatchInvalidations(probeOutcomes, invalidations);
  return {
    outcomes: answered,
    ...(probeRuns !== undefined && probeOutcomes !== undefined
      ? {
          probes: probeRuns.map((p, i) => {
            const outcome = probeOutcomes[i];
            if (outcome === undefined) throw new Error(`${who}: probe ${i} lost its outcome`);
            return { request: p.request, outcome };
          }),
        }
      : {}),
    ...(safety.isUnsafe ? { quarantined: safety.reason ?? "unknown" } : {}),
    ...(unreached !== undefined ? { unreached } : {}),
    baseline: baselineTests.map((ref) => {
      const v = baselineRan.get(testKeyOf(ref));
      return unmutatedRun(ref, v, v !== undefined && ranInFreshSession(v));
    }),
    rerun: rerunRefs
      .filter((ref) => !(notRerun ?? []).includes(testKeyOf(ref)))
      .map((ref) => rerunRan.get(testKeyOf(ref)) ?? unmutatedRun(ref, undefined, false)),
    ...(notRerun !== undefined ? { notRerun } : {}),
  };
}

/**
 * R-384: apply `narrow`'s answer to the resolved requests. Fails loudly on any answer that is not
 * a narrowing: a mutant it does not decide, a method its request did not name (the baseline never
 * ran it), an unreached mutant with methods left, or a reached one with none.
 *
 * R-427: and on any `notRerun` key that is not a `rerunOnUnmutated` method, that is in a kept
 * mutant's narrowed list (a test sent to a mutant can never skip its rerun), or whose baseline
 * was not a valid green run, so that case fails here, before any mutant run.
 */
function applyNarrow(
  named: readonly ResolvedNamedMutant[],
  n: {
    readonly methods: ReadonlyMap<string, readonly TestMethodRef[]>;
    readonly unreached: ReadonlySet<string>;
    readonly notRerun?: ReadonlySet<string>;
  },
  who: string,
  rerun: {
    readonly rerunRefs: readonly TestMethodRef[];
    readonly baselineRan: ReadonlyMap<string, TestVerdict>;
  },
): {
  named: readonly ResolvedNamedMutant[];
  unreached: readonly string[];
  notRerun: readonly string[];
} {
  const ids = new Set(named.map(({ mutant }) => mutant.mutantId));
  const strangers = [...n.unreached, ...n.methods.keys()].filter((id) => !ids.has(id));
  if (strangers.length > 0) {
    throw new NamedMutantError(
      `${who}: narrow answered mutant(s) not in the request: ${[...new Set(strangers)].join(", ")}`,
    );
  }
  const kept: ResolvedNamedMutant[] = [];
  const unreached: string[] = [];
  for (const r of named) {
    const id = r.mutant.mutantId;
    const methods = n.methods.get(id);
    if (methods === undefined) {
      throw new NamedMutantError(`${who}: narrow gave no method list for ${id}`);
    }
    const requested = new Set(r.methods.map(testKeyOf));
    const added = methods.filter((m) => !requested.has(testKeyOf(m)));
    if (added.length > 0) {
      throw new NamedMutantError(
        `${who}: narrow may only remove methods, but added to ${id}: ${added.map(qualifiedTestName).join(", ")} (the baseline did not run them)`,
      );
    }
    if (n.unreached.has(id) !== (methods.length === 0)) {
      throw new NamedMutantError(
        `${who}: narrow ${n.unreached.has(id) ? "marked" : "did not mark"} ${id} unreached, with ${methods.length} method(s) left`,
      );
    }
    if (methods.length === 0) unreached.push(id);
    else kept.push({ mutant: r.mutant, methods });
  }
  const skip = n.notRerun ?? new Set<string>();
  const rerunKeys = new Set(rerun.rerunRefs.map(testKeyOf));
  const notRerunnable = [...skip].filter((k) => !rerunKeys.has(k));
  if (notRerunnable.length > 0) {
    throw new NamedMutantError(
      `${who}: narrow named test(s) not to rerun that are not in rerunOnUnmutated: ${notRerunnable.join(", ")}`,
    );
  }
  for (const { mutant, methods } of kept) {
    const sent = methods.map(testKeyOf).filter((k) => skip.has(k));
    if (sent.length > 0) {
      throw new NamedMutantError(
        `${who}: narrow named test(s) not to rerun that are sent to ${mutant.mutantId}: ${sent.join(", ")} (a test sent to a mutant is always rerun)`,
      );
    }
  }
  for (const k of skip) {
    const invalid = invalidBaselineReason(rerun.baselineRan.get(k));
    if (invalid !== undefined) {
      throw new NamedMutantError(
        `${who}: narrow named ${k} not to rerun, but its baseline was not a valid green run (${invalid}); only a filterable test can skip its rerun`,
      );
    }
  }
  return {
    named: kept,
    unreached,
    notRerun: rerun.rerunRefs.map(testKeyOf).filter((k) => skip.has(k)),
  };
}

/** R259: one probe request, its manifest entry, and its outcome once scored. */
interface ProbeRun {
  readonly request: NamedMutantRequest;
  readonly mutant: MutantManifestEntry;
  outcome?: SessionOutcome;
}

/**
 * R259: `NamedMutantsConfig.probe`'s requests. Every request is checked and pushed to `into` in
 * request order before anything runs; then each one-method group is a covering pass of its own
 * through `selectNamed` (the same green-baseline rule) and `runMutantsOnBackend` (the same
 * kill confirmation and session checks), with section G's attestation gate as in `scoreBatch`.
 *
 * A sibling that is also a requested target, and was not answered for the new test, is probed, so
 * the run holds TWO `mutants` rows for it (no unique index). Safe today: a verify run records no
 * artifact, so verify.ts's `installedOf` refuses its id as `unknown-artifact` and it is never a
 * source; `resolveVerifySource`'s "a mutant twice" guard would fire if one ever were.
 */
async function runProbes(
  scope: BatchScope,
  manifest: MutantManifest,
  requests: readonly NamedMutantRequest[],
  baseline: readonly BaselineRow[],
  batchIndex: number,
  strict: boolean,
  into: ProbeRun[],
): Promise<void> {
  const groups = new Map<string, NamedMutantRequest[]>();
  for (const r of requests) {
    const [method, ...more] = r.methods;
    if (method === undefined || more.length > 0) {
      throw new NamedMutantError(
        `runNamedMutants: probe ${r.mutantId} names ${r.methods.length} methods; a probe names exactly one`,
      );
    }
    groups.set(testKeyOf(method), [...(groups.get(testKeyOf(method)) ?? []), r]);
  }
  const resolved = [...groups].map(([key, g]) => ({
    key,
    named: resolveNamedMutants(manifest, g),
  }));
  for (const r of requests) {
    const mutant = manifest.mutants.find((m) => m.mutantId === r.mutantId);
    if (mutant === undefined) throw new Error(`runNamedMutants: probe ${r.mutantId} was resolved`);
    into.push({ request: r, mutant });
  }
  // A probe is not a requested mutant: its `mutant-scored` would be counted as one by a progress
  // reader. Its rows stay in the store, under this never-finished run, where `sessionIdsOf` must
  // see its sessions so a rerun in one is not fresh. Every other event (warnings) goes through, except PR-538's mark,
  // which names the probe's dropped row (the fold would refuse it as naming no row).
  const probeEmit: RunEmitter = (e) => {
    if (e.type !== "mutant-scored" && e.type !== "mutant-alone-rechecked") scope.emit(e);
  };
  for (const { key, named } of resolved) {
    if (scope.safety.isUnsafe) return;
    // A throw from here (a latch) loses this group's outcomes: they are answered "not run".
    const outcomes: SessionOutcome[] = [];
    const probeScope: BatchScope = {
      ...scope,
      outcomes,
      killLedger: newKillLedger(),
      testCosts: new Map(),
      emit: probeEmit,
    };
    const plan = selectNamed(baseline, named, probeScope, batchIndex, strict);
    if (plan !== undefined) {
      const attestation = unmarkedLedger(); // R512: a probe records no snapshot to mark
      await runMutantsOnBackend({
        backend: scope.backend,
        safety: scope.safety,
        ...(scope.leaseSession !== undefined ? { leaseSession: scope.leaseSession } : {}),
        mutants: plan.mutants,
        perMutantTests: plan.perMutantTests,
        coverageAttribution: plan.coverageAttribution,
        baselineDuration: plan.baselineDuration,
        measuredDuration: plan.measuredDuration,
        fallbackTimeoutMs: scope.baselineTimeoutMs,
        minMutantBudgetMs: scope.minMutantBudgetMs,
        store: scope.store,
        runId: scope.runId,
        batchIndex,
        outcomes,
        quarantineStore: scope.quarantineStore,
        resourceKey: scope.resourceKey,
        nowIso: scope.nowIso,
        attestation,
        emit: probeEmit,
        killLedger: probeScope.killLedger,
        testCosts: probeScope.testCosts,
        memberCountsByTest: plan.memberCountsByTest,
        groupRuns: scope.groupRuns,
        sessionReuse: scope.sessionReuse,
        // R514: a probe's baseline is this run's own (`runNamedMutants` never reuses a snapshot).
        baselineReused: undefined,
      });
      if (isBcServer(scope.caps.kind) && !attestation.clean) {
        for (const [i, o] of outcomes.entries()) {
          outcomes[i] = {
            mutant: o.mutant,
            verdict: "error",
            batchIndex,
            failureNote: "unattested probe: no run observed the deployed binary's selector",
          };
        }
      }
    }
    for (const o of outcomes) {
      const run = into.find(
        (p) =>
          p.mutant.mutantId === o.mutant.mutantId &&
          p.request.methods.some((m) => testKeyOf(m) === key),
      );
      if (run === undefined) throw new Error(`runNamedMutants: no probe for ${o.mutant.mutantId}`);
      run.outcome = o;
    }
  }
}

/**
 * C02-04b: `select` for named mutants. Only methods green at THIS baseline run against a mutant;
 * a mutant with none is recorded `error` with its own methods' baseline failures. Nothing is
 * attributed, so the attribution and member-count maps are empty.
 */
function selectNamed(
  baseline: readonly BaselineRow[],
  named: readonly ResolvedNamedMutant[],
  scope: BatchScope,
  batchIndex: number,
  /** C02-06 decision 13: `requireEveryMethodGreen`. */
  strict: boolean,
): CoveringPlan | undefined {
  const rowByKey = new Map(baseline.map((b) => [testKeyOf(b.ref), b]));
  const green = new Set(
    baseline.filter((b) => b.verdict.outcome === "pass").map((b) => testKeyOf(b.ref)),
  );
  const mutants: MutantManifestEntry[] = [];
  const perMutantTests = new Map<string, readonly TestMethodRef[]>();
  for (const { mutant, methods } of named) {
    if (strict) {
      const invalid = methods.flatMap((m) => {
        const why = invalidBaselineReason(rowByKey.get(testKeyOf(m))?.verdict);
        return why === undefined ? [] : [{ ref: m, text: `${qualifiedTestName(m)} (${why})` }];
      });
      if (invalid.length > 0) {
        record(
          scope.store,
          scope.runId,
          mutant,
          "error",
          scope.outcomes,
          batchIndex,
          scope.emit,
          undefined,
          `invalid baseline: every requested test method needs a green unmutated run in a fresh session, and ${invalid.length} did not have one: ${invalid.map((i) => i.text).join("; ")}`,
        );
        // The same methods as structured data, on the outcome `record` just pushed.
        const at = scope.outcomes.length - 1;
        const pushed = scope.outcomes[at];
        if (pushed?.mutant !== mutant) {
          throw new Error(`selectNamed: record() did not push ${mutant.mutantId}'s outcome last`);
        }
        scope.outcomes[at] = { ...pushed, invalidBaseline: invalid.map((i) => i.ref) };
        continue;
      }
    }
    const greenMethods = methods.filter((m) => green.has(testKeyOf(m)));
    if (greenMethods.length === 0) {
      const own = methods.flatMap((m) => {
        const row = rowByKey.get(testKeyOf(m));
        return row === undefined ? [] : [row];
      });
      record(
        scope.store,
        scope.runId,
        mutant,
        "error",
        scope.outcomes,
        batchIndex,
        scope.emit,
        undefined,
        noGreenBaselineNote(own),
      );
      continue;
    }
    mutants.push(mutant);
    perMutantTests.set(mutant.mutantId, greenMethods);
  }
  if (mutants.length === 0) return undefined;
  return {
    mutants,
    perMutantTests,
    coverageAttribution: new Map(),
    baselineDuration: new Map(
      baseline
        .filter((b) => b.verdict.outcome === "pass")
        .map((b) => [testKeyOf(b.ref), b.verdict.durationMs]),
    ),
    measuredDuration: measuredDurationOf(baseline.filter((b) => b.verdict.outcome === "pass")),
    memberCountsByTest: new Map(),
  };
}

/**
 * R926. What this session's baseline can say about a statement-grain mutant's reach on a backend
 * that attests none (al-runner v3: no `reachedActive`).
 *
 * The argument: until a mutant's own statement runs, a mutant run is the baseline run (one mutant
 * active, v3's seed pinned, R807). So a test whose baseline run never hit the mutant's statement
 * cannot reach it under the mutant, and a test that did hit it reaches it. The question is only
 * "did the baseline hit the line the `Reached` marker precedes", answered per covering test.
 *
 * Only a COMPLETE answer counts. A test is in `hits` only if its baseline row is line evidence
 * (`lineEvidence`: it ran in this session, or it is a reused snapshot's row, PR-25), passed (a flagged pass counts: it ran to its end), and carries line
 * coverage with no naming gap. `modes` is each test codeunit's isolation mode when that baseline ended; a mutant
 * is decided only if its backend still runs the codeunit under that mode, because a `method`
 * baseline and a `test` baseline cover different lines.
 */
export interface BaselineReach {
  /** Test key -> `<type>:<id>:<line>` of every line its baseline hit. */
  readonly hits: ReadonlyMap<string, ReadonlySet<string>>;
  /** Test codeunit id -> the mode its baseline ran under. */
  readonly modes: ReadonlyMap<number, "test" | "method">;
}

/**
 * PR-21 addendum 2: the baseline rows whose line coverage counts as this session's evidence for
 * R926's reach and R975's trigger placement: the rows that ran here, plus, when the baseline is a
 * reused snapshot (`reused`: R192 on any transport, L5's re-checked one on serve), every row of it.
 * PR-25 (R1034): R192 already builds the covering sets from those rows; leaving their lines out
 * made a resumed one-shot session decide trigger mutants differently from an uninterrupted one.
 */
export function lineEvidenceOf(
  ranHere: ReadonlySet<TestMethodRef>,
  baseline: readonly { readonly ref: TestMethodRef }[],
  reused: boolean,
): ReadonlySet<TestMethodRef> {
  return reused ? new Set([...ranHere, ...baseline.map((b) => b.ref)]) : ranHere;
}

/**
 * PR-327: a backend's survivor note is kept together with any note already on the mutant, never
 * replacing it. It goes FIRST so `[v3-refused-test-nearby]` stays at the start, where `confirm.ts`
 * (`isNotedSurvivor`) and the itests' `tagged()` read it.
 */
export function appendNote(existing: string | undefined, note: string): string {
  return existing !== undefined ? `${note} ${existing}` : note;
}

export function baselineReachOf(
  baseline: readonly BaselineRow[],
  lineEvidence: ReadonlySet<TestMethodRef>,
  backend: Pick<ExecutionBackend, "isolationOf">,
): BaselineReach {
  const hits = new Map<string, Set<string>>();
  const modes = new Map<number, "test" | "method">();
  for (const b of baseline) {
    modes.set(b.ref.codeunitId, backend.isolationOf?.(b.ref.codeunitId) ?? "test");
    const cov = b.verdict.coverage;
    // R-917: a flagged pass (al-runner rests it on an unprobed assumption, R907) still ran to its end, so its
    // coverage is complete; excluding it left every reach undecided on Microsoft's apps, where nearly
    // every pass is flagged (measured: Data Search 11 of 11).
    if (!lineEvidence.has(b.ref) || b.verdict.outcome !== "pass") continue;
    if (cov === undefined || cov.granularity !== "line" || (cov.namingGaps?.length ?? 0) > 0) {
      continue;
    }
    const lines = new Set<string>();
    for (const e of cov.entries) {
      if (e.line === undefined) continue;
      lines.add(`${objectKeyOf(e.objectType, e.objectId, "baseline reach")}:${e.line}`);
    }
    hits.set(testKeyOf(b.ref), lines);
  }
  return { hits, modes };
}

/**
 * R926. The reach of a statement-grain mutant from baseline line coverage, or `undefined` when it
 * cannot be decided. `ran` is the covering tests that ran against the mutant. Never "unreached"
 * on missing data: one run with no complete baseline coverage, or a codeunit whose mode moved
 * since its baseline, leaves the whole mutant undecided.
 */
export function reachFromBaseline(
  m: Pick<MutantManifestEntry, "reachGrain" | "reachLine" | "objectType" | "codeunitId">,
  ran: readonly TestMethodRef[],
  evidence: BaselineReach | undefined,
  modeNow: (codeunitId: number) => "test" | "method",
): { guardReached: boolean; reachedBy: string[] } | undefined {
  return reachWhy(m, ran, evidence, modeNow).reach;
}

/** PR-298: `reachFromBaseline`, and when it cannot decide, why. Used by `reachFromBaseline` itself. */
export function reachWhy(
  m: Pick<MutantManifestEntry, "reachGrain" | "reachLine" | "objectType" | "codeunitId">,
  ran: readonly TestMethodRef[],
  evidence: BaselineReach | undefined,
  modeNow: (codeunitId: number) => "test" | "method",
):
  | { reach: { guardReached: boolean; reachedBy: string[] }; cause?: undefined }
  | { reach: undefined; cause: ReachNullCause } {
  if (m.reachGrain !== "statement" || m.reachLine === undefined) {
    return { reach: undefined, cause: "non-statement-grain" };
  }
  if (evidence === undefined) return { reach: undefined, cause: "no-line-evidence" };
  if (ran.length === 0) return { reach: undefined, cause: "empty-set" };
  const site = `${objectKeyOf(m.objectType, m.codeunitId, "reach site")}:${m.reachLine}`;
  const reachedBy: string[] = [];
  for (const ref of ran) {
    const lines = evidence.hits.get(testKeyOf(ref));
    if (lines === undefined) return { reach: undefined, cause: "no-line-evidence" };
    if (evidence.modes.get(ref.codeunitId) !== modeNow(ref.codeunitId)) {
      return { reach: undefined, cause: "mode-moved" };
    }
    if (lines.has(site)) reachedBy.push(qualifiedTestName(ref));
  }
  return { reach: { guardReached: reachedBy.length > 0, reachedBy } };
}

/**
 * PR-303 (R1148): the covering tests to RUN for a mutant, in their order. A test is explicit false
 * when `reachWhy` decides its baseline did not hit the site (statement grain, a complete passing row
 * with line evidence, the mode unchanged). Amendment 2: a test codeunit is dropped only when EVERY test of
 * it in `finalTests` (the run's whole list, not only the covering ones) is explicit false; one test that may
 * reach, or any test not measured green with lines (refused, cut, failed, missing row...), keeps the whole codeunit.
 * Limit: the backend's `refusedCut` reads the daemon's raw `baselineRows`, while this reads the orchestrator's final
 * test list, so a refusal of a method the discovery does not list would be unseen here; no route to that exists today.
 */
export function pruneCodeunitsForReach(
  m: Pick<MutantManifestEntry, "reachGrain" | "reachLine" | "objectType" | "codeunitId">,
  covering: readonly TestMethodRef[],
  baselineReach: BaselineReach | undefined,
  isolationOf: (codeunitId: number) => "test" | "method",
  finalTests: readonly TestMethodRef[],
): readonly TestMethodRef[] {
  // Amendment 2: a codeunit is droppable only when EVERY test of it in the run's final list is explicit false.
  // `reachWhy` decides only a passing row with line evidence, so a refused, cut, failed, errored, skipped,
  // timed-out or unstable test, a missing row and a green test without lines all read undecided and keep it.
  const inCovering = new Set(covering.map((r) => r.codeunitId));
  const keep = new Set<number>();
  for (const ref of finalTests) {
    if (!inCovering.has(ref.codeunitId) || keep.has(ref.codeunitId)) continue;
    if (reachWhy(m, [ref], baselineReach, isolationOf).reach?.guardReached !== false) {
      keep.add(ref.codeunitId);
    }
  }
  return covering.filter((ref) => keep.has(ref.codeunitId));
}

/** PR-303: a refused `LETHAL_V3_REACH_PRUNE`: a bad value, a backend it does not apply to, or a baseline it does not hold under. */
export class ReachPruneError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ReachPruneError";
  }
}

/**
 * PR-303: `LETHAL_V3_REACH_PRUNE` (unset or empty: off; `on`: on; else refused), with the backend check. Amendment 1's
 * M1 (`/coord/handoff/PR-303/m1/`) measured the batched baseline's kill side: 0 of PR-235's 342 undecided DO kills read
 * unreached, so rule 5 allows either baseline mode (batched, the default, or unbatched).
 */
export function readReachPrune(
  env: Record<string, string | undefined>,
  backend: { capabilities(): { kind: string } },
): boolean {
  const v = env[REACH_PRUNE_ENV];
  if (v === undefined || v === "") return false;
  if (v !== "on") {
    throw new ReachPruneError(
      `reach-prune-value-refused: ${REACH_PRUNE_ENV} is "${v}"; use on to prune, or leave it unset (PR-303)`,
    );
  }
  if (backend.capabilities().kind !== "al-runner-v3") {
    throw new ReachPruneError(
      `reach-prune-backend-refused: ${REACH_PRUNE_ENV}=on applies to the al-runner-v3 backend only, not ${backend.capabilities().kind} (PR-303)`,
    );
  }
  return true;
}

/** PR-340: a refused `LETHAL_V3_CARRY_WALK` value, or a resume across a change of it. */
export class CarryWalkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CarryWalkError";
  }
}

/** PR-340: `LETHAL_V3_CARRY_WALK` (unset, empty or `on`: on; `off`: off; else refused). Returns whether the walk is on. */
export function readCarryWalk(env: Record<string, string | undefined>): boolean {
  const v = env[CARRY_WALK_ENV];
  if (v === undefined || v === "" || v === "on") return true;
  if (v === "off") return false;
  throw new CarryWalkError(
    `carry-walk-value-refused: ${CARRY_WALK_ENV} is "${v}"; use on or off, or leave it unset (PR-340)`,
  );
}

/** PR-340: why a resume across a change of `LETHAL_V3_CARRY_WALK` is refused (same shape as PR-303's). */
function carryWalkResumeMessage(subject: string, nowOn: boolean): string {
  return `carry-walk-resume-refused: ${subject} was recorded with ${CARRY_WALK_ENV} ${nowOn ? "off" : "on, or before the knob existed"}, and this session has it ${nowOn ? "on" : "off"}. A survivor scored with the carry walk must never be carried into a run without it as an ordinary one (PR-340). Set the knob as that run had it, or drop the resume flag to run from scratch.`;
}

/** PR-472: a resume or lend across a change of `--no-kill-ledger`. Extends `Error` directly. */
export class KillLedgerResumeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KillLedgerResumeError";
  }
}

function killLedgerResumeMessage(subject: string, nowOff: boolean): string {
  return `kill-ledger-resume-refused: ${subject} was recorded with --no-kill-ledger ${nowOff ? "off" : "on"}, and this session has it ${nowOff ? "on" : "off"}. A kill or survivor scored in one order must never be carried into a run with the other (PR-472). Pass the flag as that run had it, or drop the resume flag to run from scratch.`;
}

/** PR-466: a resume across a change of `--tier-slowdown-stop`. Extends `Error` directly. */
export class TierSlowdownResumeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TierSlowdownResumeError";
  }
}

function tierSlowdownResumeMessage(subject: string, nowOn: boolean): string {
  return `tier-slowdown-resume-refused: ${subject} was recorded with --tier-slowdown-stop ${nowOn ? "off" : "on"}, and this session has it ${nowOn ? "on" : "off"}. A run that stops on a tier slowdown and one that only watches it must not share rows (PR-466). Pass the flag as that run had it, or drop the resume flag to run from scratch.`;
}

/** PR-466: `--tier-slowdown-stop` on a backend that is not bcdev. Extends `Error` directly. */
export class TierSlowdownFlagBackendError extends Error {
  constructor(backendKind: string) {
    super(
      `tier-slowdown-flag-backend: --tier-slowdown-stop is for the bcdev backend only (the monitor reads BC test own durations); this run's backend is ${backendKind}. Drop the flag.`,
    );
    this.name = "TierSlowdownFlagBackendError";
  }
}

/** PR-303 rule 6: why a resume across a flag change is refused. */
function reachPruneResumeMessage(subject: string, nowOn: boolean): string {
  return `reach-prune-resume-refused: ${subject} was recorded with ${REACH_PRUNE_ENV} ${nowOn ? "off" : "on"}, and this session has it ${nowOn ? "on" : "off"}. A pruned survivor must never be carried into a run without pruning as an ordinary one (PR-303). Set the flag as that run had it, or drop the resume flag to run from scratch.`;
}

/** PR-303: how many test entries a mutant sends: one per codeunit, or per method when each test is isolated. */
function entryCount(refs: readonly TestMethodRef[], isolatesTests: boolean): number {
  return isolatesTests
    ? new Set(refs.map((r) => `${r.codeunitId}.${r.method}`)).size
    : new Set(refs.map((r) => r.codeunitId)).size;
}

/** PR-298: whether `ref`'s own baseline hit the mutant's reach line; `null` when that is unknown. */
export function baselineHitOf(
  m: Pick<MutantManifestEntry, "reachGrain" | "reachLine" | "objectType" | "codeunitId">,
  ref: TestMethodRef,
  evidence: BaselineReach | undefined,
  modeNow: (codeunitId: number) => "test" | "method",
): boolean | null {
  if (evidence === undefined || m.reachGrain !== "statement" || m.reachLine === undefined) {
    return null;
  }
  const lines = evidence.hits.get(testKeyOf(ref));
  if (lines === undefined) return null;
  if (evidence.modes.get(ref.codeunitId) !== modeNow(ref.codeunitId)) return null;
  return lines.has(`${objectKeyOf(m.objectType, m.codeunitId, "reach site")}:${m.reachLine}`);
}

/** C02-06 decision 13: why a baseline run is not a valid green one, or `undefined` when it is.
 *  Exported for R-384's reach filter, which must judge freshness by exactly this rule. */
export function invalidBaselineReason(v: TestVerdict | undefined): string | undefined {
  if (v === undefined) return "no baseline run";
  if (v.outcome !== "pass") {
    return v.failureMessage !== undefined ? `${v.outcome}: ${v.failureMessage}` : v.outcome;
  }
  if (sessionWasReused(v)) {
    return `not fresh: session ${v.sessionId ?? "?"} had run ${v.testRunsBefore} test(s) before`;
  }
  if (!ranInFreshSession(v)) return "not fresh: the server reported no session keys";
  return undefined;
}
/**
 * R26: runs the configured permission canary and guarantees it cannot end the session.
 *
 * The production implementation (`runPermissionCanary`, permission-canary.ts) already turns every
 * server-side and transport failure into an `"inconclusive"` result rather than throwing, so in
 * practice this catch never fires. It exists because the alternative failure mode is
 * catastrophically asymmetric: a canary that threw would abort a real mutation session BEFORE A
 * SINGLE MUTANT RAN, producing no `SessionReport` at all — the exact outcome the al-runner canary
 * (R7/R8) learned to guard against the hard way, and a far worse one than simply not knowing
 * whether the permission mock is active. The reason is preserved verbatim in `detail`, so a
 * genuinely broken canary is loud in the report rather than silently absent from it.
 */
async function runPermissionCanaryQuietly(
  canary: () => Promise<PermissionCanaryResult>,
): Promise<PermissionCanaryResult> {
  try {
    return await canary();
  } catch (err) {
    return {
      verdict: "inconclusive",
      detail: `the permission canary itself failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * A baseline test outcome that means the test did not pass and the failure is
 * evidence about the TEST, not the infrastructure (spec §9). `fail`/`error`
 * only: a web-service session cannot open TestPages, and an unsupported test
 * type surfaces as one of these. `deadline-exceeded`/`timeout` are our timer /
 * runner nontermination (infra/timing, not a test-type verdict), and `skip`/
 * `pass` are legitimate. Deliberately a single predicate so the two call sites
 * (report naming + the covered-only-by-unsupported exclusion) cannot drift.
 */
function didNotPassAtBaseline(o: TestVerdict["outcome"]): boolean {
  return o === "fail" || o === "error";
}

/**
 * R35. The note for a mutant covered ONLY by tests that did not pass at baseline.
 *
 * Two different facts need two different sentences. "Unsupported test type" is the honest label
 * when a test could not run in the web-service session — but when BC REFUSED the test on
 * permissions it is actively WRONG: it points the reader at the test's type when the cause is a
 * missing `TestPermissions = Disabled`, and a reader who believes it goes looking for a TestPage.
 *
 * `refusedThisBatch` maps a qualified test name to BC's own diagnosis text (see
 * `describeTestPermissionsRefusal`), which is appended verbatim rather than summarised: the
 * detector is a hedged English regex, and the quote is what lets a reader overrule it.
 *
 * Extracted from `runSession` so the mixed case — some covering tests refused, others merely
 * broken — is reachable from a unit test without standing up a two-batch session.
 */
export function unsupportedCoverageNote(
  qualified: readonly string[],
  refusedThisBatch: ReadonlyMap<string, string>,
  testPageThisBatch: ReadonlyMap<string, string> = new Map(),
  /** R609: tests al-runner-v3 refused at baseline (qualified names). */
  v3RefusedThisBatch: ReadonlySet<string> = new Set(),
  /** R713: tests that failed at baseline with the web-service HTTP text (qualified name to diagnosis). */
  httpTextThisBatch: ReadonlyMap<string, string> = new Map(),
): string {
  // "Covered by refused tests AND others" and "covered ONLY by refused tests" are different facts;
  // saying "only" in both cases contradicts the list that follows it. Shared by both named causes.
  const describe = (
    lead: string,
    named: readonly string[],
    diagnosis: string,
    subject: string,
  ): string => {
    const others = qualified.filter((n) => !named.includes(n));
    const alongside =
      others.length > 0
        ? `, and by test(s) that did not pass for another reason (${others.join(", ")})`
        : ", and by no test that passed";
    return `${lead}: mutant covered by test(s) ${subject} (${named.join(", ")})${alongside} — ${diagnosis}`;
  };

  // R35 FIRST, deliberately. A permissions refusal has a one-line fix in the reader's own source; a
  // R69 TestPage refusal has none. When a mutant is covered by one of each, leading with the
  // TestPage cause would tell a reader whose problem IS fixable that nothing can be done.
  const refused = qualified.filter((n) => refusedThisBatch.has(n));
  const refusedFirst = refused[0];
  const refusalText = refusedFirst === undefined ? undefined : refusedThisBatch.get(refusedFirst);
  if (refusalText !== undefined) {
    return describe("permissions refusal", refused, refusalText, "BC refused at baseline");
  }

  // R69: the platform cannot run these tests on this path at all — a fact about the SESSION TYPE,
  // not about the test. Named separately from the generic wording below, which sends a reader to
  // debug a test that is already correct.
  // R1135: the shared describer also returns the request-page text; split by its diagnosis prefix.
  const isRequestPage = (n: string): boolean =>
    testPageThisBatch.get(n)?.startsWith(REQUEST_PAGE_DIAGNOSIS) ?? false;
  const testPage = qualified.filter((n) => testPageThisBatch.has(n) && !isRequestPage(n));
  const testPageFirst = testPage[0];
  const testPageText =
    testPageFirst === undefined ? undefined : testPageThisBatch.get(testPageFirst);
  if (testPageText !== undefined) {
    return describe(
      "testpage unsupported on this path",
      testPage,
      testPageText,
      "that cannot run on this session type",
    );
  }

  // R1135: tests that open a report request page, which this session type cannot show.
  const requestPage = qualified.filter(isRequestPage);
  const requestPageFirst = requestPage[0];
  const requestPageText =
    requestPageFirst === undefined ? undefined : testPageThisBatch.get(requestPageFirst);
  if (requestPageText !== undefined) {
    return describe(
      "request page unsupported on this path",
      requestPage,
      requestPageText,
      "that open a report request page, which this session type cannot show",
    );
  }

  // R713: the test failed with the web-service HTTP text, which the hub writes differently. A note
  // only: the test is already out of the green set, so no verdict depends on this branch.
  const http = qualified.filter((n) => httpTextThisBatch.has(n));
  const httpFirst = http[0];
  const httpText = httpFirst === undefined ? undefined : httpTextThisBatch.get(httpFirst);
  if (httpText !== undefined) {
    return describe(
      "web-service HTTP text differs from the hub's",
      http,
      httpText,
      "that failed with the web-service HTTP text",
    );
  }

  // R609: al-runner v3 refused the test. The coverage is what the test reached before the refusal
  // (the refused statement counts as hit), so it over-approximates: the test reaches this code (or,
  // for a trigger mutant resolved at object level, its object); it does not prove it would catch the
  // mutant. So the note says v3's refusal is the cause, not that the suite has a gap.
  const v3 = qualified.filter((n) => v3RefusedThisBatch.has(n));
  if (v3.length > 0) {
    return describe(
      V3_NOCOV_REFUSAL_LEAD,
      v3,
      "the test reaches this code (or its object, for a trigger mutant) before v3 refused it; v3 refused it, so the mutant is not measured here, and this is not evidence of a gap in your suite",
      "al-runner v3 refused at baseline",
    );
  }

  return `unsupported test type: mutant covered only by test(s) that did not pass at baseline (${qualified.join(", ")})`;
}

/** Human-readable `Codeunit.method` identity for report/notes — unambiguous across codeunits sharing a method name. */
export function qualifiedTestName(ref: TestMethodRef): string {
  return `${ref.codeunitName}.${ref.method}`;
}

/** R1174's re-walk kill tag. Such a kill never calls recordKill live, so a resume never seeds it (R1179). */
const LEDGER_ORDER_SURVIVED = "[ledger-order-survived]";

/** R1179: true when a carried row is a kill a fresh run would have fed to the ledger. */
export function isSeedableCarriedKill(carried: {
  readonly verdict: string;
  readonly failureNote?: string | undefined;
}): boolean {
  return (
    (carried.verdict === "killed" || carried.verdict === "timeout-killed") &&
    !(carried.failureNote ?? "").includes(LEDGER_ORDER_SURVIVED)
  );
}

/**
 * R1179: the killer of a carried kill, as this session's own discovered test: the ONE test the
 * carried row was covered by whose method is its `killingTest`. None, or more than one (the same
 * method in two codeunits), gives `undefined`, and the kill is not seeded into the ledger.
 */
export function carriedKillerRef(
  carried: { readonly killingTest?: string; readonly coveringTests?: readonly string[] },
  tests: readonly TestMethodRef[],
): TestMethodRef | undefined {
  const method = carried.killingTest;
  if (method === undefined) return undefined;
  const names = new Set((carried.coveringTests ?? []).filter((n) => n.endsWith(`.${method}`)));
  if (names.size !== 1) return undefined;
  const hits = tests.filter((t) => t.method === method && names.has(qualifiedTestName(t)));
  return new Set(hits.map(testKeyOf)).size === 1 ? hits[0] : undefined;
}

/**
 * R644/R646: a prior survivor may be reused (lent by history, carried by `--resume`) only when every
 * test covering it NOW is one it faced in the run that scored it. A test red at that run's baseline
 * never ran against it. The caller treats NULL or `[]` as "no record" before asking. An empty
 * covering list never passes; `runSession` cannot reach one today (no green test returns before
 * coverage, and the split keeps only covered mutants), so the guard is pinned by a direct test.
 */
export function facedEveryCoveringTest(
  faced: readonly string[],
  covering: readonly TestMethodRef[],
): boolean {
  const had = new Set(faced);
  return covering.length > 0 && covering.every((ref) => had.has(qualifiedTestName(ref)));
}

const isSeedableKillVerdict = (v: string): boolean => v === "killed" || v === "timeout-killed";

/** PR-456: what a restart-mode resume does with one prior row it matched to this session's mutant. */
export type RestartRowAction =
  | { readonly kind: "carry" }
  /** A kill or timeout-kill: re-run, its prior killer (when one is seedable, D6) goes into R197's ledger first. */
  | { readonly kind: "kill"; readonly seed?: TestMethodRef }
  /** A survivor that is re-run: its batch did not compare equal, or R646's record or faced rule failed. */
  | {
      readonly kind: "rerun";
      readonly why: "batch" | "no-record" | "not-faced" | "not-carryable";
    };

/**
 * PR-456 (r3 items 3-4, r5 #3-#4): the per-row decision of a resume across a restart that lost the
 * database. `carried` is the prior verdict `carriedVerdictFor` matched (the index holds `survived` and
 * kills only: `known-survivor` never enters it in restart mode). A kill is re-run, seeded through
 * `isSeedableCarriedKill` and `carriedKillerRef` as R1179 does. A survivor carries only when its batch's
 * baseline compared equal (`decision.carry`), its own batch hashes to that snapshot (a mismatch throws),
 * and R646 holds (a recorded, non-empty faced list covering every test covering it now).
 */
export function restartRowAction(a: {
  readonly carried: CarriedVerdict;
  readonly covering: readonly TestMethodRef[];
  readonly decision: RestartBatchDecision | undefined;
  readonly tests: readonly TestMethodRef[];
  readonly priorRunId: number;
  /** `snapshotBatchHash(prior, batchIndex)?.batchHash ?? null`. */
  readonly rowBatchHash: (batchIndex: number) => string | null;
}): RestartRowAction {
  const { carried, decision } = a;
  // `known-survivor` (a history lend, R644) and anything else but a survivor or a kill is never carried here.
  if (carried.verdict !== "survived" && !isSeedableKillVerdict(carried.verdict)) {
    return { kind: "rerun", why: "not-carryable" };
  }
  if (carried.verdict !== "survived") {
    const killer = isSeedableCarriedKill(carried) ? carriedKillerRef(carried, a.tests) : undefined;
    return { kind: "kill", ...(killer !== undefined ? { seed: killer } : {}) };
  }
  if (decision?.carry !== true) return { kind: "rerun", why: "batch" };
  assertRestartRowBatch(
    decision,
    a.priorRunId,
    { batchIndex: carried.batchIndex },
    carried.batchIndex === undefined ? undefined : a.rowBatchHash(carried.batchIndex),
  );
  const faced = carried.coveringTests;
  if (faced === undefined || faced.length === 0) return { kind: "rerun", why: "no-record" };
  if (!facedEveryCoveringTest(faced, a.covering)) return { kind: "rerun", why: "not-faced" };
  return { kind: "carry" };
}

/** What the test project's `app.json` has to say for check 2 to have a local expectation at all. */
interface TestAppManifest {
  readonly name?: unknown;
  readonly publisher?: unknown;
  readonly version?: unknown;
}

/** R192: the test app's identity for the published-package read, or `undefined` when the test
 *  project has no readable `app.json` naming both. */
async function readTestAppManifest(
  testDir: string,
): Promise<{ readonly name: string; readonly publisher: string } | undefined> {
  let manifest: TestAppManifest;
  try {
    manifest = JSON.parse(await readFile(join(testDir, "app.json"), "utf8")) as TestAppManifest;
  } catch {
    return undefined;
  }
  if (typeof manifest.name !== "string" || typeof manifest.publisher !== "string") return undefined;
  return { name: manifest.name, publisher: manifest.publisher };
}

/**
 * R139 check 2 — compare the PUBLISHED test app against the local source, before measuring.
 *
 * Every exit here is silent-and-continue except the two that have something to say, and that is the
 * design rather than laziness:
 *
 * - **No backend support** (`al-runner` runs locally, nothing is published): nothing to compare.
 * - **No readable `app.json`** in the test project: the local expectation does not exist. LethAL
 *   does not own the test project and cannot require it to look a particular way.
 * - **The server could not answer**: says so once, because a check that fails silently is
 *   indistinguishable from a check that passed, which is this repo's signature bug in miniature.
 * - **A finding**: the whole point.
 *
 * It never throws, and it never refuses. Check 1 refuses on the SERVER's own words after baseline;
 * this one is a cheap head start on the same diagnosis, and a proactive check built on a derived
 * signal must not be able to stop a run that would otherwise be fine.
 */
/**
 * R139's ONE read of the published test app, split from `reportPublishedTestApp` by R403 phase B:
 * the package's compiled membership decides which suite a bcdev session runs, so it is read before
 * the suite is fixed, while every warning about it is still emitted where it always was.
 */
type PublishedTestAppRead =
  /** The backend publishes nothing (al-runner). */
  | { readonly kind: "no-fetch" }
  /** Nothing was requested: no readable test `app.json`, or the backend could not form it. */
  | { readonly kind: "not-requested" }
  /** The server could not answer; `cause` says why (R630). */
  | { readonly kind: "failed"; readonly name: string; readonly cause: string }
  | {
      readonly kind: "bytes";
      readonly bytes: Uint8Array;
      readonly name: string;
      readonly version: string;
    };

/**
 * PR-558 (review S1): the bytes of the test app that will RUN, for `publishedTestAlSetSha256`. On a hook session the
 * pre-lease read may be the outgoing build, so the hook's own test-app file is used (its after-lease read-back proves
 * those bytes run, R495), and a hook without a test-app file gives `undefined` (the hybrid gate then refuses).
 * Without a hook, the pre-lease read of the served package.
 */
export function testAppBytesThatRun(
  hook: { readonly testApp?: { readonly bytes: Uint8Array } } | undefined,
  read: { readonly kind: string; readonly bytes?: Uint8Array },
): Uint8Array | undefined {
  if (hook !== undefined) return hook.testApp?.bytes;
  return read.kind === "bytes" ? read.bytes : undefined;
}

async function fetchPublishedTestApp(cfg: SessionConfig): Promise<PublishedTestAppRead> {
  const fetchPackage = cfg.backend.fetchPublishedAppPackage;
  if (fetchPackage === undefined) return { kind: "no-fetch" };
  let manifest: TestAppManifest;
  try {
    manifest = JSON.parse(await readFile(join(cfg.testDir, "app.json"), "utf8")) as TestAppManifest;
  } catch {
    return { kind: "not-requested" };
  }
  const { name, publisher, version } = manifest;
  if (typeof name !== "string" || typeof publisher !== "string" || typeof version !== "string") {
    return { kind: "not-requested" };
  }
  const bytes = await fetchPackage.call(cfg.backend, { publisher, name });
  // `undefined` means the backend could not form the request at all — nothing was tried, so there
  // is nothing to report. Only a genuine failed READ (`{ unread }`) is worth an operator's attention.
  if (bytes === undefined) return { kind: "not-requested" };
  if (isUnread(bytes)) return { kind: "failed", name, cause: bytes.unread };
  return { kind: "bytes", bytes, name, version };
}

/**
 * R403 phase B: the env-tool `publishApps` file that IS the test app (plan §7), with its bytes, or
 * `undefined` when none is. Only on a session whose hook will run (`afterLeaseAcquired` under a
 * lease). A file that cannot be read or is not an app package throws `PublishAppUnreadableError`
 * here, before the lease: skipping it would fall back to the pre-lease package, possibly the
 * outgoing build (plan §3(b)), and the publish would fail on it anyway (R232). Several matching
 * files: the LAST is published last, so it is the one that runs. R373/R486: `undefined` when the
 * hook will not run; otherwise also every file's app identity, for the installed check after it.
 */
async function envToolPublishes(cfg: SessionConfig): Promise<EnvToolPublishes | undefined> {
  if (cfg.afterLeaseAcquired === undefined || cfg.lease === undefined) return undefined;
  const paths = cfg.afterLeaseAcquiredPublishes ?? [];
  const want = paths.length === 0 ? undefined : await readTestAppManifest(cfg.testDir);
  let testApp: { readonly path: string; readonly bytes: Uint8Array } | undefined;
  const apps: Array<{ id: string; name: string; publisher: string }> = [];
  for (const path of paths) {
    let bytes: Buffer;
    let identity: ReturnType<typeof readAppIdentity>;
    try {
      bytes = await readFile(path);
      identity = readAppIdentity(bytes);
    } catch (err) {
      throw new PublishAppUnreadableError(path, messageOf(err));
    }
    apps.push({
      id: identity.id.toLowerCase(),
      name: identity.name,
      publisher: identity.publisher,
    });
    if (
      want !== undefined &&
      identity.name === want.name &&
      identity.publisher === want.publisher
    ) {
      testApp = { path, bytes };
    }
  }
  return { apps, ...(testApp !== undefined ? { testApp } : {}) };
}

/**
 * R403 phase B: where this session's test-arm decision comes from (plan §3(b), §3(c)). With a
 * compiled package from the R139 download, the membership check runs HERE, before the lease and
 * the baseline, and throws `TestAppDiffersError` on any difference. With an env-tool test app
 * file, the check is DEFERRED (`deferredCheck`, its path) to after the hook publishes it.
 */
function resolveTestArmEvidence(
  backendKind: BuildBackend["kind"],
  read: PublishedTestAppRead,
  discovery: ArmAwareDiscovery,
  /** The env-tool `publishApps` file that is the test app, when one is (`envToolPublishes`). */
  file: { readonly path: string; readonly bytes: Uint8Array } | undefined,
): { evidence: TestArmEvidence; deferredCheck?: string } {
  // R586: a local runner (v2 or v3) compiles the test app from the source this session read.
  if (isLocalRunner(backendKind)) return { evidence: { kind: "derived" } };
  if (file !== undefined) {
    const m = compiledMembershipOf(file.bytes);
    if (m.kind === "none") {
      return {
        evidence: noTestArmEvidence(
          `the env-tool publishApps file ${file.path}: ${m.why}`,
          discovery,
        ),
      };
    }
    return {
      evidence: { kind: "compiled", from: "env-tool-publish", path: file.path },
      deferredCheck: file.path,
    };
  }
  switch (read.kind) {
    case "no-fetch":
      return {
        evidence: noTestArmEvidence("this backend cannot read the published test app", discovery),
      };
    case "not-requested":
      return { evidence: noTestArmEvidence(NO_PUBLISHED_READ, discovery) };
    case "failed":
      return { evidence: noTestArmEvidence(unreadable(read.cause), discovery) };
    case "bytes": {
      const m = compiledMembershipOf(read.bytes);
      if (m.kind === "none") {
        return {
          evidence: noTestArmEvidence(`the published test app "${read.name}": ${m.why}`, discovery),
        };
      }
      assertTestMembership(m.tests, discovery);
      return { evidence: { kind: "compiled", from: "published-package" } };
    }
  }
}

/**
 * R403 phase B: the deferred env-tool check, after the hook published `path`. The file was read
 * as compiled evidence before the lease, so evidence that has vanished since is not the
 * no-evidence case: the suite was already chosen from it, and it throws rather than guess.
 */
async function checkPublishedTestAppFile(
  path: string,
  discovery: ArmAwareDiscovery,
): Promise<void> {
  const m = compiledMembershipOf(await readFile(path));
  if (m.kind === "none") {
    throw new Error(
      `the env-tool test app ${path} had a readable SymbolReference.json before the lease and has none after its publish (${m.why}); the suite was chosen from it, so refusing rather than measuring a test app nobody read (R403).`,
    );
  }
  assertTestMembership(m.tests, discovery);
}

async function reportPublishedTestApp(
  cfg: SessionConfig,
  read: PublishedTestAppRead,
  tests: readonly TestMethodRef[],
  emit: RunEmitter,
  /** R403 phase B: the derived test set when the session runs the arm-FILTERED suite, so the
   *  published source is filtered alike; absent when it runs the unfiltered one. */
  armSymbols: readonly string[] | undefined,
  /** R373: false on an env-tool session's pre-lease read, which may be the OUTGOING package; its
   *  `published-test-app-mismatch` and `published-test-app-unreadable` warnings are then said
   *  only by the read after its hook. */
  judge = true,
): Promise<{
  /** The cross-session identity (`appContentIdentity` for a package, else `source:`). */
  testAppHash: string | undefined;
  /** PR-476: the within-session republish signal: `package:` + `hashPackage`, or the same `source:`. */
  bytesHash: string | undefined;
  sources: PublishedTestSources;
  /** R486: the package's `bytesHash` only when one was read AND parsed, never the source fallback. */
  packageHash?: string;
}> {
  // R247: this session's test-app identity, from the ONE package read (`testAppHashFor`'s rule:
  // the package's identity when it was read, `undefined` when the read failed, else the test source
  // tree's hash). With no package reader it can only be a hash or `undefined`.
  const sourceHash = async () => hashOf(await testAppHashFor(undefined, cfg.testDir));
  const warn: RunEmitter = judge ? emit : () => {};
  if (read.kind === "no-fetch") {
    const source = await sourceHash();
    return { testAppHash: source, bytesHash: source, sources: { kind: "not-published" } };
  }
  if (read.kind === "not-requested") {
    const source = await sourceHash();
    return {
      testAppHash: source,
      bytesHash: source,
      sources: { kind: "unavailable", why: NO_PUBLISHED_READ },
    };
  }
  const { name } = read;
  if (read.kind === "failed") {
    warn({
      type: "warning",
      code: "published-test-app-unreadable",
      message: `[lethal] could not read the published test app "${name}" from the server (${read.cause}), so this run did not verify that the container holds the suite this project's source declares. A stale test app is still caught at baseline, one round trip later.`,
    });
    return {
      testAppHash: undefined,
      bytesHash: undefined,
      sources: { kind: "unavailable", why: unreadable(read.cause) },
    };
  }
  const { bytes, version } = read;
  // PR-476: the SAME function as `testAppReadFor`, or every bcdev session would drift at batch 0.
  // S1: both values are computed inside the guard: a NAVX-shaped package whose zip cannot be walked
  // takes the `unreadable` branch with neither value, never a raw zip error out of the session.
  let testAppHash: string | undefined;
  let bytesHash: string | undefined;
  let published: PublishedApp;
  try {
    testAppHash = appContentIdentity(bytes);
    bytesHash = `package:${hashPackage(bytes)}`;
    published = parsePublishedApp(
      Buffer.from(bytes),
      armSymbols !== undefined ? { buildSymbols: armSymbols } : {},
    );
  } catch (err) {
    warn({
      type: "warning",
      code: "published-test-app-unreadable",
      message: `[lethal] the server returned a package for the test app "${name}" that could not be read (${err instanceof Error ? err.message : String(err)}), so this run did not verify the published suite.`,
    });
    return { testAppHash, bytesHash, sources: { kind: "unavailable", why: UNREADABLE } };
  }

  const message = publishedTestAppWarning(
    comparePublishedTestApp({ version, tests: tests.map(qualifiedTestName) }, published),
  );
  if (message !== undefined) {
    warn({ type: "warning", code: "published-test-app-mismatch", message });
  }
  const files = publishedAlSources(Buffer.from(bytes));
  return {
    testAppHash,
    bytesHash,
    packageHash: bytesHash,
    sources:
      files.length > 0
        ? { kind: "published", files, pkg: bytes }
        : {
            kind: "source-less",
            pkg: bytes,
            why: `the published test app "${name}" carries no AL source, so the body the server runs cannot be digested. Build the test app so its .app includes its source`,
          },
  };
}

/** R-372: where the test bodies the server runs can be read, or why they cannot. */
type PublishedTestSources =
  /** The backend publishes nothing (al-runner): the source on disk is what runs. */
  | { readonly kind: "not-published" }
  /** The published package's own `.al` entries, and the package (R-371 reads its manifest). */
  | {
      readonly kind: "published";
      readonly files: ReadonlyArray<{ path: string; text: string }>;
      readonly pkg: Uint8Array;
    }
  /** R498: a readable package with no `.al` entries. Nothing to digest (`why`), but its bytes can
   *  still prove an env-tool read-back (`proveReadBack`). */
  | { readonly kind: "source-less"; readonly pkg: Uint8Array; readonly why: string }
  | { readonly kind: "unavailable"; readonly why: string };

const NO_PUBLISHED_READ =
  "the published test app could not be requested from the server (no dev server, no dev-endpoint credentials, or no readable test app.json), and the source on disk is not known to be the body it runs";
const UNREADABLE =
  "the published test app could not be read (on an env-tool session this is the read before its own publish; the published-test-app-unreadable warning appears only if the read after the publish fails too)";
/** R630: `UNREADABLE`, with the read's cause. */
const unreadable = (cause: string): string => `${UNREADABLE}: ${cause}`;

/** R389: a closed-world answer not yet confirmed after execution, and the digests it would give. */
interface PendingClosedWorld {
  readonly guard: ClosedWorldResult;
  readonly digests: Record<string, string>;
  readonly parts: TestDigestParts;
  readonly recheck: () => Promise<ClosedWorldResult>;
}

/**
 * R139 check 2 plus R-278's digests, from ONE package read. R-372: on a backend that publishes, the
 * digest is taken from the PUBLISHED source, never from disk: an edit that was not republished
 * runs its old body, and a digest of the new one would let verify read the edit as measured.
 * A digest for every discovered test or none (NULL plus `test-digests-unavailable`, which verify
 * refuses by name). The published texts go out of scope when this returns.
 */
async function testAppIdentity(
  cfg: SessionConfig,
  read: PublishedTestAppRead,
  tests: readonly TestMethodRef[],
  diskModel: TestAppModel,
  emit: RunEmitter,
  armSymbols: readonly string[] | undefined,
  /** R205: the target's source snapshot, so `targetOf` reads the pinned `app.json`. */
  source: ReadonlyMap<string, Buffer>,
  /** R373: the env-tool hook will run under the lease; the digests are taken after it. */
  deferred: boolean,
): Promise<{
  testAppHash: string | undefined;
  /** PR-476: `testAppHash`'s within-session twin (`hashPackage` form), tagged alike. */
  bytesHash: string | undefined;
  testDigests?: Record<string, string>;
  testDigestParts?: TestDigestParts;
  closedWorld?: PendingClosedWorld;
  /** R496 F9: the full dependency fingerprint the digests were taken over. */
  testDigestDependencies?: string;
  /** R601 (review I3): why this session is open-world, when it is (no `closedWorld`). */
  openWorldWhy?: string;
}> {
  const { testAppHash, bytesHash, sources } = await reportPublishedTestApp(
    cfg,
    read,
    tests,
    emit,
    armSymbols,
    !deferred,
  );
  const none = (why: string) => {
    warnNoTestDigests(emit, why);
    return { testAppHash, bytesHash, openWorldWhy: why };
  };
  // An env-tool session publishes `envTool.publishApps`, PREBUILT .app files, only after the lease
  // is taken, which is after the read above (`afterLeaseAcquiredFor` in cli.ts calls
  // `publishTestApps` in env-tool-session.ts, which publishes each file as it is). Neither that
  // read nor the disk is known to be the body the server runs. R373: when the hook will run, the
  // digests are taken after it (`deferredTestDigests`), which warns if it records none.
  if (cfg.afterLeaseAcquired !== undefined) {
    if (deferred)
      return {
        testAppHash,
        bytesHash,
        openWorldWhy: "an env-tool session's test app is digested open-world (R389)",
      };
    return none(
      "this run publishes its test apps itself (envTool.publishApps, prebuilt .app files) after the published test app is read, so neither that read nor the source on disk is known to be the body the server runs",
    );
  }
  if (sources.kind === "unavailable" || sources.kind === "source-less") return none(sources.why);
  const got = await digestsOf(cfg, sources, tests, diskModel, source);
  if ("why" in got) return none(got.why);
  // R389: the closed-world guard, asked for the package actually DIGESTED (the published one on
  // bcdev; sol's review). The run records OPEN-world digests; the closed-world ones replace them
  // only after the same question, asked again after execution, gets the same answer (`recheck`).
  // An env-tool session returned above, so it stays open-world (the safe direction).
  const digested = sources.kind === "published" ? digestedAppOfPackage(sources.pkg) : undefined;
  const ask = () => closedWorldGuard(cfg.backend, cfg.testDir, digested);
  const guard = await ask();
  if (guard.warn) {
    emit({
      type: "warning",
      code: "closed-world-unmeasured",
      message: `[lethal] public and internal test-app procedures are digested open-world (the safe direction): ${guard.why}`,
    });
  }
  const c = isClosedWorld(guard.closedWorld)
    ? await digestsOf(cfg, sources, tests, diskModel, source, got.dependencies, guard.closedWorld)
    : undefined;
  if (c !== undefined && "why" in c) return none(c.why);
  return {
    testAppHash:
      testAppHash === undefined ? undefined : guardedTestAppHash(testAppHash, guard.closedWorld),
    bytesHash:
      bytesHash === undefined ? undefined : guardedTestAppHash(bytesHash, guard.closedWorld),
    testDigests: got.digests,
    testDigestParts: got.parts,
    testDigestDependencies: got.dependencies,
    ...(c !== undefined
      ? { closedWorld: { guard, digests: c.digests, parts: c.parts, recheck: ask } }
      : { openWorldWhy: guard.why }),
  };
}

/** R-278: the one `test-digests-unavailable` warning, said the same way on every path. */
function warnNoTestDigests(emit: RunEmitter, why: string): void {
  emit({
    type: "warning",
    code: "test-digests-unavailable",
    message: `[lethal] this run records no test digests, so lethal verify will refuse it as source-predates-verify: ${why}`,
  });
}

/**
 * R-371's dependency fingerprint of the test app that RUNS, shared by the digests and (R496) the
 * test-app identity. On a backend that publishes, `pkg` is the SERVED test-app package: its
 * manifest's dependencies (R496 F8: the manifest, never its `.al` entries, so a package without
 * source fingerprints too) and the server's resident dependency packages, each proven installed
 * (F5). On al-runner (`"not-published"`), the test project's app.json and the package folders it
 * is handed. Throws `DependencyUnreadableError` when it cannot be taken.
 */
async function testAppDependencies(
  cfg: SessionConfig,
  pkg: Uint8Array | "not-published",
  source: ReadonlyMap<string, Buffer>,
): Promise<string> {
  const fetchPackage = cfg.backend.fetchPublishedAppPackage?.bind(cfg.backend);
  const published = pkg !== "not-published";
  const inputs = published ? appInputsOfPackage(pkg) : await readAppJsonInputs(cfg.testDir);
  const read =
    published && fetchPackage !== undefined
      ? publishedPackageReader(fetchPackage)
      : packageFolderReader(cfg.backend.dependencyPackageDirs?.() ?? []);
  // R-385: the published path reads Microsoft apps, System and the control app's dependencies by
  // the bytes the server holds (the backend's microsoftMode, required there: never a fallback to
  // declared versions); al-runner keeps declared versions under a tag (D6).
  let microsoft: MicrosoftMode = { kind: "declared" };
  if (published) {
    if (cfg.backend.microsoftMode === undefined) {
      throw new DependencyUnreadableError(
        "this backend publishes the test app but cannot read the Microsoft dependencies, System or the control app's dependencies from the server (it has no microsoftMode)",
      );
    }
    microsoft = cfg.backend.microsoftMode();
  } else if (cfg.backend.dependencyPackageDirs !== undefined) {
    // R435: no server to ask, but the package folders the backend runs against hold the bytes it
    // loads (v3 reads Library Assert from `--package-cache`): hash Microsoft's from there too.
    microsoft = { kind: "folder" };
  }
  const zipsDir =
    microsoft.kind === "folder" ? cfg.backend.dependencyArtifactAppsDir?.() : undefined;
  return dependencyFingerprint(
    inputs,
    read,
    microsoft,
    await targetOf(cfg.projectDir, source),
    zipsDir !== undefined ? sourceZipReader(zipsDir) : undefined,
  );
}

/** R496: `testAppDependencies`, or why it could not be taken. */
async function takeTestAppDependencies(
  cfg: SessionConfig,
  pkg: Uint8Array | "not-published",
  source: ReadonlyMap<string, Buffer>,
): Promise<{ readonly deps: string } | { readonly why: string }> {
  try {
    return { deps: await testAppDependencies(cfg, pkg, source) };
  } catch (err) {
    if (!(err instanceof DependencyUnreadableError)) throw err;
    return { why: err.message };
  }
}

/** R496: one warning when a test app proven installed loses its identity because its dependency
 *  fingerprint could not be taken (and no `test-digests-unavailable` warning says so already). */
function warnTestAppDependenciesUnproven(emit: RunEmitter, why: string): void {
  emit({
    type: "warning",
    code: "test-app-dependencies-unproven",
    message: `[lethal] this session's test app is not proven: ${why}. It lends nothing to a later --resume, --skip-known-survivors or baseline reuse, and borrows nothing (R496).`,
  });
}

/**
 * R-372's digest body, split out by R373 so the env-tool step after the hook runs the same code on
 * its read-back. The digests, or why there are none.
 */
async function digestsOf(
  cfg: SessionConfig,
  sources: Exclude<
    PublishedTestSources,
    { readonly kind: "unavailable" } | { readonly kind: "source-less" }
  >,
  tests: readonly TestMethodRef[],
  diskModel: TestAppModel,
  source: ReadonlyMap<string, Buffer>,
  /** R496: the fingerprint already taken under the lease for this read-back, so it is not walked
   *  twice. Absent: walked here. */
  takenDependencies?: string,
  /** R389: the closed-world answer the digests are taken under. Absent: open-world. */
  closedWorld?: ClosedWorld,
): Promise<
  | {
      readonly digests: Record<string, string>;
      readonly parts: TestDigestParts;
      /** The FULL fingerprint the digests were taken over (the parts keep only 16 hex), for F9. */
      readonly dependencies: string;
    }
  | { readonly why: string }
> {
  // `not-published` digests the disk, `published` the package; nothing else has a body to digest.
  if (sources.kind !== "published" && sources.kind !== "not-published") {
    const unknown: never = sources;
    throw new Error(
      `digestsOf was handed test sources of kind ${String((unknown as { kind: unknown }).kind)}`,
    );
  }
  try {
    const published = sources.kind === "published";
    const inputs = published
      ? appInputsOfPackage(sources.pkg)
      : await readAppJsonInputs(cfg.testDir);
    const dependencies =
      takenDependencies ??
      (await testAppDependencies(cfg, published ? sources.pkg : "not-published", source));
    const { digests, parts } = testDigestsOfModel(
      published ? buildTestAppModel(sources.files) : diskModel,
      tests,
      {
        dependencies,
        buildInputs: inputs.buildInputs,
        ...(closedWorld !== undefined ? { closedWorld } : {}),
      },
    );
    return { digests, parts, dependencies };
  } catch (err) {
    if (err instanceof DependencyUnreadableError) {
      return {
        why: `the test app's dependencies could not be fingerprinted, so an edit to one would not be seen: ${err.message}`,
      };
    }
    if (!(err instanceof TestDigestError)) throw err;
    return {
      why:
        sources.kind === "published"
          ? `the published test app does not declare or parse every discovered test (republish it): ${err.message}`
          : err.message,
    };
  }
}

/** R373/R486: what an env-tool session publishes in its hook, read once before the lease. */
interface EnvToolPublishes {
  /** The `publishApps` file that is the test app, when one is (R403). */
  readonly testApp?: { readonly path: string; readonly bytes: Uint8Array };
  /** Every `publishApps` file's app identity, in publish order. */
  readonly apps: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly publisher: string;
  }>;
}

/**
 * R932: a served test-app package with no `.al` entry cannot show which test BODIES the server
 * runs (a same-version republish that edits only bodies leaves it unchanged, and Windows BC serves
 * a rebuilt symbol-only package with fresh entry times), so it proves no identity. An unreadable
 * package is not "source-less": the callers already refuse it by their own checks.
 */
export function servedWithoutSource(bytes: Uint8Array): boolean {
  try {
    return !listPackageEntries(Buffer.from(bytes)).some(isAlSourceEntry);
  } catch {
    return false;
  }
}

const SOURCE_LESS_UNPROVEN =
  "[lethal] R932: test-app identity not proven: the served test-app package has no AL source, so it cannot show which test bodies run (Windows BC serves a rebuilt symbol-only package; elsewhere, build the test app so its .app includes its source). No drift check, no baseline-snapshot or verdict reuse, and --resume refuses this run.";

/**
 * R495: whether a session WITHOUT a hook measures the test app it identified (`read`). al-runner
 * compiles the test source it hashed, so its `no-fetch` identity is proven by construction (decided
 * by the BACKEND, never by a `source:` prefix: bcdev runs the published app, not the disk). bcdev's
 * served package is proven only when its OWN manifest's id and version (never the local app.json's)
 * have exactly one installed row (`checkInstalled`, as `proveReadBack` does). Anything else: false.
 */
async function provenWithoutHook(
  cfg: SessionConfig,
  backendKind: BuildBackend["kind"],
  read: PublishedTestAppRead,
): Promise<boolean> {
  // R586: v3 also reads the test source itself (and its compile proof hashes that dir per run).
  if (isLocalRunner(backendKind)) return read.kind === "no-fetch";
  if (read.kind !== "bytes") return false;
  if (servedWithoutSource(read.bytes)) return false; // R932
  let got: ReturnType<typeof readAppIdentity>;
  try {
    got = readAppIdentity(Buffer.from(read.bytes));
  } catch {
    return false; // not an app package with a readable manifest
  }
  try {
    const mode = cfg.backend.microsoftMode?.();
    if (mode?.kind !== "bytes") return false;
    await checkInstalled(
      mode,
      { id: got.id.toLowerCase(), name: got.name, publisher: got.publisher, version: got.version },
      got.version,
    );
    return true;
  } catch (err) {
    // bcdev's `microsoftMode` throws `DependencyUnreadableError` with no harness verifier, and
    // `checkInstalled` throws it when the proof fails: an unproven identity, never a session abort.
    if (!(err instanceof DependencyUnreadableError)) throw err;
    return false;
  }
}

/**
 * R373, R492: proof that an env-tool session's test app read back after its hook published
 * `publishApps` (`sources`) is what runs: exactly one INSTALLED row at the served version for the
 * test app and for every app the hook published (R-385 D2: `dev/packages` serves a version that
 * may be published but not installed), and, when a `publishApps` file is the test app, the
 * read-back's identity, version and `.al` source set equal that file's (R498: a read-back with no
 * `.al` must equal the file byte for byte instead). Anything else is `why`.
 * The run's test-app identity, its history hash and its digests are recorded only with this proof.
 * It assumes BC holds one package per app id and version, so the bytes served at the installed
 * version are the installed bytes.
 */
async function proveReadBack(
  cfg: SessionConfig,
  publishes: EnvToolPublishes,
  sources: PublishedTestSources,
): Promise<{ readonly proven: true } | { readonly why: string }> {
  const AFTER = "after the hook published envTool.publishApps";
  if (sources.kind === "not-published") {
    return { why: `this backend cannot read the published test app back ${AFTER}` };
  }
  if (sources.kind === "unavailable") return { why: `${AFTER}: ${sources.why}` };
  // R498: `source-less` takes the same identity and installed checks as `published`; only the
  // final comparison with the publishApps file differs (bytes, as it has no `.al` set).
  // bcdev's `microsoftMode` throws `DependencyUnreadableError` with no harness verifier: that is a
  // run without digests, never a session abort.
  let mode: MicrosoftMode | undefined;
  try {
    mode = cfg.backend.microsoftMode?.();
  } catch (err) {
    if (!(err instanceof DependencyUnreadableError)) throw err;
    return { why: `the installed app versions cannot be read ${AFTER}: ${err.message}` };
  }
  const fetchPackage = cfg.backend.fetchPublishedAppPackage?.bind(cfg.backend);
  if (mode?.kind !== "bytes" || fetchPackage === undefined) {
    return {
      why: `this backend cannot read installed app versions, so the test app read back ${AFTER} is not proven to be the installed one`,
    };
  }
  let got: ReturnType<typeof readAppIdentity>;
  try {
    got = readAppIdentity(Buffer.from(sources.pkg));
  } catch (err) {
    return { why: `the test app read back ${AFTER} has no readable identity: ${messageOf(err)}` };
  }
  try {
    await checkInstalled(
      mode,
      { id: got.id.toLowerCase(), name: got.name, publisher: got.publisher, version: got.version },
      got.version,
    );
    for (const app of publishes.apps) {
      const bytes = await fetchPackage({ publisher: app.publisher, name: app.name });
      if (!(bytes instanceof Uint8Array)) {
        throw new DependencyUnreadableError(
          `the package of "${app.name}" (${app.id}) could not be read back${isUnread(bytes) ? ` (${bytes.unread})` : ""}`,
        );
      }
      let served: ReturnType<typeof readAppIdentity>;
      try {
        served = readAppIdentity(Buffer.from(bytes));
      } catch (err) {
        throw new DependencyUnreadableError(
          `the package read back for "${app.name}" (${app.id}) is not an app package: ${messageOf(err)}`,
        );
      }
      if (served.id.toLowerCase() !== app.id) {
        throw new DependencyUnreadableError(
          `the package read back for "${app.name}" (${app.id}) is app ${served.id}, not the one published`,
        );
      }
      await checkInstalled(mode, { ...app, version: served.version }, served.version);
    }
  } catch (err) {
    if (!(err instanceof DependencyUnreadableError)) throw err;
    return { why: `an app read back ${AFTER} is not proven installed: ${err.message}` };
  }
  const file = publishes.testApp;
  // R932: a source-less read-back proves nothing unless it is byte-equal to a publishApps file
  // (below); with no such file there is nothing to prove it against.
  if (file === undefined && sources.kind === "source-less") {
    return { why: `${SOURCE_LESS_UNPROVEN.replace("[lethal] ", "")}` };
  }
  if (file !== undefined) {
    let local: Buffer;
    let want: ReturnType<typeof readAppIdentity>;
    try {
      local = await readFile(file.path);
      want = readAppIdentity(local);
    } catch (err) {
      return {
        why: `the publishApps test app ${file.path} could not be read ${AFTER}: ${messageOf(err)}`,
      };
    }
    const describe = (a: typeof got) =>
      `"${a.name}" by "${a.publisher}" (${a.id.toLowerCase()}) version ${a.version}`;
    if (describe(got) !== describe(want)) {
      return {
        why: `the test app read back ${AFTER} is ${describe(got)}, but the publishApps file ${file.path} is ${describe(want)}, so that file is not known to be what runs`,
      };
    }
    if (sources.kind === "source-less") {
      // R498: nothing to compare by source, so the served package must BE the file: measured, the
      // dev endpoint serves back exactly the bytes published, with or without `.al`.
      const served = hashPackage(sources.pkg);
      const published = hashPackage(local);
      if (served !== published) {
        return {
          why: `the test app read back ${AFTER} carries no AL source and its bytes differ from the publishApps file ${file.path} (sha256 ${served}, file ${published}), so that file is not known to be what runs (a publish that skipped an already-installed version, say; or R932: Windows BC serves a rebuilt package that never equals the file)`,
        };
      }
      return { proven: true };
    }
    const sourceSet = (files: ReadonlyArray<{ path: string; text: string }>) =>
      JSON.stringify(files.map((f) => [f.path, f.text]).sort());
    if (sourceSet(sources.files) !== sourceSet(publishedAlSources(local))) {
      return {
        why: `the test app read back ${AFTER} carries other .al sources than the publishApps file ${file.path}, so that file is not known to be what runs (a publish that skipped an already-installed version, say)`,
      };
    }
  }
  return { proven: true };
}

/**
 * `ExecutionBackend`
 * doesn't declare a `close()` method (not every backend needs one — the
 * in-memory ones don't), so this duck-types rather than importing concrete
 * backend classes, keeping the orchestrator decoupled from any specific
 * backend implementation.
 */
async function closeIfSupported(backend: ExecutionBackend): Promise<void> {
  const maybeCloseable = backend as { close?: () => Promise<void> };
  if (typeof maybeCloseable.close === "function") {
    await maybeCloseable.close();
  }
}

/** R517: the figures a position-1 timeout confirm was judged on. */
interface JudgedConfirm {
  /** The figure judged: the confirm's own duration (`measuredDurationMs ?? durationMs`) for a
   *  timeout in the test body, else (R534) its wall clock. */
  readonly confirmMs: number;
  /** The confirm's wall clock (`durationMs`). */
  readonly wallMs: number;
  /** `min(budget, reported stop, inRunStopMs)`. */
  readonly stopMs: number;
}

/** R517: the judged figure, plus the wall clock where it differs. */
function durationsText(j: JudgedConfirm): string {
  return j.confirmMs === j.wallMs
    ? `${j.confirmMs} ms`
    : `${j.confirmMs} ms by its own figure (${j.wallMs} ms wall clock)`;
}

/** R517: what the confirm was weighed against: the budget, or the reported stop below it. */
function stopText(stopMs: number, budgetMs: number, setFrom: string): string {
  return stopMs < budgetMs
    ? `${stopMs} ms in-run stop al-runner reported (below the ${budgetMs} ms budget ${setFrom})`
    : `${budgetMs} ms budget ${setFrom}`;
}

/**
 * PR-600 (R1301): appended to a capped confirmation's note when its killer was sent to PR-538's alone re-run and the
 * mutant still ended with no kill. It is the mutant's note only when that is so.
 */
export const CAPPED_ALONE_NOTE =
  "the killer was then run alone under the mutant (PR-538's path) and gave no confirmed, reproduced kill there, and no later covering test killed the mutant, so the batched kill stays unconfirmed: not a survivor (R1301)";

/**
 * PR-55 (R1067): what a kill measured ALONE under the mutant says when the same test also fails
 * (or hangs) alone with no mutant. The cause stays `unstable`.
 */
export const ALONE_UNSTABLE_NOTE =
  "fails (or hangs) when run alone with no mutant: it ran alone under the mutant after a cut in its codeunit, and tests of a codeunit share state in order, so the failure is not attributable to the mutant";

/**
 * R516 (I3 b): the note of a position-1 timeout whose unmutated confirm passed in more than half the
 * budget the run was sent (R517: or the lower stop al-runner reported it enforced). It prints both
 * durations and their ratio; the 1.25 threshold picks the wording only, never a verdict.
 */
function timeoutUnconfirmedNote(
  method: string,
  judged: JudgedConfirm,
  budgetMs: number,
  source: BudgetSource,
): string {
  const d = source.durationMs;
  // The ratio compares like with like: the confirm's wall clock against the budget's source.
  const confirmMs = judged.wallMs;
  const from =
    source.kind === "confirm"
      ? `the confirm of mutant ${source.confirmOf}, ${d} ms (R515)`
      : source.kind === "baseline"
        ? `this run's baseline, ${d} ms`
        : `the --mutant-timeout-ms floor (the test's measured duration is ${d} ms)`;
  const ratio = d > 0 ? confirmMs / d : Number.POSITIVE_INFINITY;
  const why =
    source.kind === "floor"
      ? "the budget is the --mutant-timeout-ms floor and the test takes more than half of it"
      : source.kind === "confirm"
        ? "the budget is twice that confirm's duration"
        : "the budget is twice its measured duration, or on al-runner one-shot the compile counts against it";
  // R517: failed by the in-run stop alone (twice the test's own run fits the budget, not the stop).
  const stopBound = judged.stopMs < budgetMs && 2 * judged.confirmMs <= budgetMs;
  const band = stopBound
    ? `the test's own run (${judged.confirmMs} ms) is more than half the ${judged.stopMs} ms in-run stop, which is below its budget; the stop is the larger of --mutant-timeout-ms and the baseline timeout, so raising --mutant-timeout-ms above twice this test's own run raises the stop and re-scores it`
    : ratio <= 1.25
      ? `the test ran about as fast as when its budget was set, so this is R516's boundary band (${why}); raise --mutant-timeout-ms above twice this test's duration to re-score it`
      : "the test is slower now than when its budget was set, or this worker's tier is slower than the baseline's; raise --mutant-timeout-ms to re-score it";
  const half =
    judged.stopMs < budgetMs
      ? `the ${judged.stopMs} ms in-run stop al-runner reported (below its ${budgetMs} ms budget, which was set from ${from})`
      : `its ${budgetMs} ms budget, which was set from ${from}`;
  return `timeout-unconfirmed ${method}: timed out at position 1 under the mutant; unmutated it completed in ${durationsText(judged)} on this backend, more than half ${half}; ratio ${confirmMs}/${d} = ${Number.isFinite(ratio) ? ratio.toFixed(2) : "inf"}. The timeout is not attributed to the mutant (R53's 2x margin, R516). ${band[0]?.toUpperCase() ?? ""}${band.slice(1)}.`;
}

/**
 * R206 §2.2: the warm confirmation. A kill (a `fail` or a `timeout`) at group position k > 1 was
 * measured in a session that had already run methods 1..k-1 of the same call, so it is confirmed
 * by replaying EXACTLY that prefix unmutated, in another fresh session, through one ordinary
 * `RunMutantMany` call (`confirmation: true`, `activate(null)` first). Confirmed iff the replay
 * answers `complete` AND ran all k AND every entry passed (stated positively: a `cap` with one
 * passing entry satisfies "every method that ran passed" and is NOT a confirmation), and for a
 * timeout additionally iff entry k completed in at most HALF its own budget (R53's 2x margin).
 * R514: on a reused baseline (R192) that budget is another day's, so a complete all-pass replay
 * beyond half of it is `reused-budget-stale`. R516: a fresh batch uses the same half-budget rule;
 * beyond it the replay is `warm-timeout-unconfirmed`, whose note tells "outside the budget" from
 * "within it but over half of it".
 *
 * Every other ending is an error, never a kill: j < k failing → `warm-prefix-unstable`; j = k
 * failing → `unstable` (today's cause, the warm wording); k completing outside its budget or
 * being stopped → `warm-timeout-unconfirmed`; `cap` → `warm-confirmation-incomplete`; the
 * replay's own non-verdict endings (a lease answer, a lost ack, a group cause, a transport error)
 * through `classifyNonVerdictStep`, side effects included, with `stopped-after-completion` mapped
 * to `warm-timeout-unconfirmed` (the replay could not establish k's duration) and `abortSession`
 * honoured exactly as a covering step honours it. The replay's rows are buffered with
 * `mutantCode: null`, `op_kind: many`, and its durations are NOT added to the mutant's `spent`,
 * as the cold confirmation's is not. The R59 runner-disagreement note is never attached from a
 * replay: it states a hub-green test failed under the hub's conditions, which a warm session is not.
 */
type WarmDecision =
  | { readonly kind: "confirmed"; readonly killPosition: number }
  | {
      readonly kind: "error";
      readonly cause: MutantErrorCause;
      readonly failureNote: string;
      readonly permissionRefusedTest?: string;
      readonly transportError: boolean;
      /** PR-565: the ending says nothing about whether the killer fails unmutated; the replay cache does not record it. */
      readonly undecided?: true;
      /** PR-600 (R1301): the replay stopped at the server's headroom cap before reaching the killer. */
      readonly capped?: true;
    };

/**
 * PR-552 (R1278): the warm confirmation, through the batch's replay cache when one is given. A served decision is a
 * replay this batch already ran live, twice, with the same unmutated answer (`warm-replay-cache.ts`); only `unstable`
 * endings are ever served (amendment 1). On a hit the mutant is still deactivated first, exactly as the
 * live replay does, so the walk's state after it is the same; only the `RunMutantMany` call is skipped.
 */
async function confirmWarm(
  p: Parameters<typeof confirmWarmLive>[0] & { readonly cache?: WarmReplayCache<WarmDecision> },
): Promise<WarmDecision> {
  const { cache } = p;
  if (cache === undefined) return confirmWarmLive(p);
  const s = p.step.callSettings;
  const key = warmReplayKey(p.step.chunkPrefix, s.requestCeilingMs, s.stopGraceMs);
  const served = cache.serve(key);
  if (served !== undefined) {
    await activateOnce(p.args.backend, p.args.safety, null);
    return served;
  }
  const startedMs = monoNow();
  const decision = await confirmWarmLive(p);
  cache.record(key, decision, monoNow() - startedMs, p.step.ref.method);
  return decision;
}

async function confirmWarmLive(p: {
  readonly args: {
    readonly backend: ExecutionBackend;
    readonly safety: SessionSafety;
    readonly emit: RunEmitter;
    readonly attestation: AttestationLedger;
    readonly quarantineStore?: QuarantineStore | undefined;
    readonly resourceKey?: string | undefined;
    readonly nowIso: () => string;
    /** R514: see `runMutantsOnBackend`'s field; it decides the over-half timeout grain's CAUSE
     *  (`reused-budget-stale` on a reused batch), not the margin, which is 2x on every batch (R516). */
    readonly baselineReused: ReusedBaseline | undefined;
    /** PR-301: see `RunMutantsArgs.stopHungSessions`. */
    readonly stopHungSessions?: boolean;
  };
  readonly m: MutantManifestEntry;
  readonly step: CoveringStep;
  readonly leaseSession: LeaseSession | undefined;
  readonly resyncOpSeq: (() => Promise<void>) | undefined;
  readonly testResultBuffer: Array<{
    mutantCode: string | null;
    ref: TestMethodRef;
    outcome: TestVerdict["outcome"];
    durationMs: number;
    /** PR-589 (R1293): wall clock when the call that gave this row returned, for the suspend log's window. */
    endWallMs?: number;
    /** R963: the test's own time; absent = unknown (`durationMs` is the call's wall). */
    ownDurationMs?: number;
    failureMessage: string | undefined;
    opKind?: "single" | "many";
    sessionId?: number;
    callId?: string;
  }>;
  /** PR-51 (F1): `reproduceKill` runs the (single, position 1) killer alone. Unused by the warm replay. */
  readonly alone?: true;
}): Promise<WarmDecision> {
  const { args, m, step, leaseSession, resyncOpSeq, testResultBuffer } = p;
  const k = step.groupPosition;
  const killer = step.ref;
  const grain = step.verdict.outcome === "timeout" ? "timeout" : "fail";
  const prefix = step.chunkPrefix;
  const last = prefix[k - 1];
  if (prefix.length !== k || last === undefined || testKeyOf(last.ref) !== testKeyOf(killer)) {
    throw new Error(
      `confirmWarm: mutant ${m.mutantId}'s step names position ${k} but its chunk prefix has ${prefix.length} method(s) ending in ${prefix[prefix.length - 1]?.ref.method ?? "nothing"}, not ${killer.method} — caller-contract violation`,
    );
  }
  const what = `confirming ${killer.method} by replaying ${k} method(s) unmutated`;
  const error = (
    cause: MutantErrorCause,
    failureNote: string,
    extra?: { permissionRefusedTest?: string; transportError?: boolean; capped?: true },
  ): Extract<WarmDecision, { kind: "error" }> => ({
    kind: "error",
    cause,
    failureNote,
    ...(extra?.permissionRefusedTest !== undefined
      ? { permissionRefusedTest: extra.permissionRefusedTest }
      : {}),
    transportError: extra?.transportError === true,
    ...(extra?.capped === true ? { capped: true } : {}),
  });
  // PR-565 (PR-552 amendments 3 and 4): an ending that says nothing about whether the killer fails unmutated (the replay
  // never reached it, answered without a verdict, or was load-bound at it). The cache does not record it. Only these
  // sites mark it (a transport ending is marked through the non-verdict branch); any other ending is recorded, so a new
  // one can only turn the cache off. The sites are pinned in pr552-warm-replay-cache.test.ts.
  const undecidedError = (...a: Parameters<typeof error>): WarmDecision => ({
    ...error(...a),
    undecided: true,
  });

  await activateOnce(args.backend, args.safety, null);
  const chunk: RunManyOpts = {
    methods: prefix,
    requestCeilingMs: step.callSettings.requestCeilingMs,
    stopGraceMs: step.callSettings.stopGraceMs,
    confirmation: true,
  };
  const out = await runFencedMany(
    args.backend,
    args.safety,
    chunk,
    leaseSession,
    args.emit,
    resyncOpSeq,
    m.mutantId,
  );
  const provenance = {
    lostAck: out.lostAck,
    retried: out.retried,
    ...(out.retryAfter !== undefined ? { retryAfter: out.retryAfter } : {}),
    ...(out.original !== undefined ? { original: out.original } : {}),
  };
  const groupBudgetMs = chunk.requestCeilingMs + chunk.stopGraceMs;
  const budgetOfIndex = (i: number) => prefix[i - 1]?.budgetMs ?? 0;

  if (out.result.kind === "call") {
    const { verdict, cause, abortSession, methodIndex } = out.result;
    const j = Math.min(Math.max(methodIndex, 1), k);
    testResultBuffer.push({
      mutantCode: null,
      ref: verdict.ref,
      outcome: verdict.outcome,
      durationMs: verdict.durationMs,
      endWallMs: Date.now(), // PR-589: when the call returned (the suspend log's window)
      ...(verdict.measuredDurationMs !== undefined
        ? { ownDurationMs: verdict.measuredDurationMs }
        : {}),
      failureMessage: verdict.failureMessage,
      opKind: "many",
      ...(verdict.sessionId !== undefined ? { sessionId: verdict.sessionId } : {}),
    });
    feedAttestation(args.attestation, verdict.attestation);
    // R658 (I1 on the warm replay): our stop was sent, not refused, and BC never sent its 408. A
    // `completed` reconcile then proves nothing, because our own stop writes that tombstone while
    // the AL session may still run. Checked here, before `classifyNonVerdictStep`, so the note names
    // the replay; since R665 that branch strands the same shape too.
    if (verdict.operation === "in-flight-unknown" && !stopIsRetrySafe(verdict.stopState)) {
      await quarantineInFlight({
        safety: args.safety,
        quarantineStore: args.quarantineStore,
        resourceKey: args.resourceKey,
        nowIso: args.nowIso,
        detail: `warm replay stopped without BC's 408, ${what} (mutant ${m.mutantId})${verdict.failureMessage !== undefined ? `: ${verdict.failureMessage}` : ""}${tombstoneSentence(verdict.stopState)}`,
      });
      return undecidedError(
        "stranded",
        `${STRANDED_NOTE_PREFIX}${what}: the replay ran past its budget and LethAL stopped it, but BC never sent its 408, so the session may still run on the server — container may be stranded (R658)`,
      );
    }
    if (cause === "stopped-after-completion") {
      // G3(a): R204's narrowing fired on the REPLAY's own 408; the covering call's wording would
      // describe the mutated run. What it means here is that k's duration could not be established.
      return undecidedError(
        "warm-timeout-unconfirmed",
        `warm-timeout-unconfirmed ${what}: the replay's method ${j} (${verdict.ref.method}) ran past its budget and was stopped, but the stop landed after its completion was recorded (R204), so the replay could not establish that it completes inside the budget measured cold; the ${grain} at position ${k} is not attributed to the mutant (R206)`,
      );
    }
    const replayStep: CoveringStep = {
      ...provenance,
      ref: verdict.ref,
      verdict,
      testBudgetMs: budgetOfIndex(j),
      // Not read by `classifyNonVerdictStep`, the only consumer of this step.
      testBudgetSource: step.testBudgetSource,
      groupBudgetMs,
      opKind: "many",
      ...(cause !== undefined ? { cause } : {}),
      ...(abortSession !== undefined ? { abortSession } : {}),
      groupPosition: j,
      chunkPrefix: prefix.slice(0, j),
      callSettings: step.callSettings,
    };
    const nonVerdict = await classifyNonVerdictStep(replayStep, {
      m,
      leaseSession,
      safety: args.safety,
      quarantineStore: args.quarantineStore,
      resourceKey: args.resourceKey,
      nowIso: args.nowIso,
      what,
      ...(args.stopHungSessions !== undefined ? { stopHungSessions: args.stopHungSessions } : {}),
    });
    if (nonVerdict !== null) {
      return undecidedError(
        nonVerdict.cause ?? "warm-confirmation-incomplete",
        nonVerdict.failureNote ?? `${what}: the replay ended without a readable answer`,
        { transportError: nonVerdict.transportError },
      );
    }
    if (verdict.outcome === "timeout") {
      // The replay's own watchdog stopped method j unmutated.
      if (j < k) {
        return undecidedError(
          "warm-prefix-unstable",
          `warm-prefix-unstable ${what}: method ${j} (${verdict.ref.method}) ran past its budget and was stopped in the replay, without the mutant; the prefix does not complete on its own, so the ${grain} at position ${k} is the suite's own order sensitivity, not the mutant (R206)`,
        );
      }
      return undecidedError(
        "warm-timeout-unconfirmed",
        `warm-timeout-unconfirmed ${what}: method ${k} (${verdict.ref.method}) ran past its cold-measured budget (${budgetOfIndex(k)} ms) and was stopped in the replay too, without the mutant; the warm session, not the mutant, makes it slow (R206)`,
      );
    }
    // A `call` result that is neither a non-verdict nor a timeout is a shape this function does
    // not know; refuse to confirm rather than guess.
    return undecidedError(
      "warm-confirmation-incomplete",
      `warm-confirmation-incomplete ${what}: the replay answered at call level with outcome ${verdict.outcome}${verdict.failureMessage !== undefined ? ` (${verdict.failureMessage})` : ""}, which confirms nothing (R206)`,
    );
  }

  const { endedBy, ranCount, verdicts } = out.result;
  for (const rv of verdicts) {
    testResultBuffer.push({
      mutantCode: null,
      ref: rv.ref,
      outcome: rv.outcome,
      durationMs: rv.durationMs,
      endWallMs: Date.now(), // PR-589: when the call returned (the suspend log's window)
      ...(rv.measuredDurationMs !== undefined ? { ownDurationMs: rv.measuredDurationMs } : {}),
      failureMessage: rv.failureMessage,
      opKind: "many",
      ...(rv.sessionId !== undefined ? { sessionId: rv.sessionId } : {}),
    });
    feedAttestation(args.attestation, rv.attestation);
  }
  const reusedIn = verdicts.find(sessionWasReused);
  if (reusedIn !== undefined) {
    return undecidedError(
      "session-reused",
      `session-reused ${what}: the server reported ${reusedIn.testRunsBefore} test method(s) had already run in session ${reusedIn.sessionId ?? "?"} before the replay started, so the replay did not start from a fresh session; the kill is unconfirmed (R206)`,
    );
  }
  if (endedBy === "failure") {
    const j = ranCount;
    const failed = verdicts[j - 1];
    const text = failed?.failureMessage;
    const refusal = describeTestPermissionsRefusal(text);
    const refused =
      failed !== undefined && refusal !== undefined ? qualifiedTestName(failed.ref) : undefined;
    if (j < k) {
      return undecidedError(
        "warm-prefix-unstable",
        `warm-prefix-unstable ${what}: method ${j} (${failed?.ref.method ?? "?"}) failed in the replay, without the mutant, in the position it had; the suite's own order sensitivity, so the ${grain} at position ${k} is not attributed to the mutant${text !== undefined ? ` — replay failure: ${text.split("\n")[0] ?? ""}` : ""}${refusal !== undefined ? ` — ${refusal}` : ""} (R206)`,
        { ...(refused !== undefined ? { permissionRefusedTest: refused } : {}) },
      );
    }
    return error(
      "unstable",
      `unstable test ${killer.method}: fails unmutated at position ${k} of the replay (warm), so the failure the mutated run saw says nothing about the mutant${text !== undefined ? ` — replay failure: ${text.split("\n")[0] ?? ""}` : ""}${refusal !== undefined ? ` — ${refusal}` : ""} (R206)`,
      { ...(refused !== undefined ? { permissionRefusedTest: refused } : {}) },
    );
  }
  if (endedBy === "cap") {
    return undecidedError(
      "warm-confirmation-incomplete",
      `warm-confirmation-incomplete ${what}: the replay ran ${ranCount} of ${k} method(s) and stopped at the server's headroom cap before reaching ${killer.method}; a replay is a slower re-run on wall clock, so the cap can fire on a prefix that fitted once. The kill is unconfirmed (R206)`,
      { capped: true },
    );
  }
  // endedBy === "complete": the transport guarantees ranCount === methods.length and every
  // entry passed; both are re-asserted here so the confirmation can never be satisfied by less.
  if (ranCount !== k || verdicts.length !== k || !verdicts.every((rv) => rv.outcome === "pass")) {
    return undecidedError(
      "warm-confirmation-incomplete",
      `warm-confirmation-incomplete ${what}: the replay answered complete with ${ranCount} entr${ranCount === 1 ? "y" : "ies"} (${verdicts.filter((rv) => rv.outcome === "pass").length} passing) where ${k} passing entries were required (R206)`,
    );
  }
  if (grain === "timeout") {
    const kth = verdicts[k - 1];
    const budget = budgetOfIndex(k);
    const reusedFrom = args.baselineReused;
    if (
      kth !== undefined &&
      reusedFrom !== undefined &&
      step.testBudgetSource.kind !== "confirm" &&
      2 * kth.durationMs > budget
    ) {
      // R514: on a reused baseline the budget is another day's; R53's 2x margin, as the cold
      // confirm uses. Not when R515 re-budgeted the test from today's confirm (R516 M1).
      return error(
        "reused-budget-stale",
        `reused-budget-stale ${what}: method ${k} (${killer.method}) completed unmutated in ${kth.durationMs} ms at position ${k} of the replay, more than half the ${budget} ms budget set from run ${reusedFrom.runId}'s reused baseline (R192), so the timeout is not attributed to the mutant; a run without --resume re-measures the baseline (R514)`,
      );
    }
    if (kth === undefined || kth.durationMs > budget) {
      return error(
        "warm-timeout-unconfirmed",
        `warm-timeout-unconfirmed ${what}: method ${k} (${killer.method}) completed unmutated in ${kth?.durationMs ?? "?"} ms, outside the ${budget} ms budget measured for it cold; the warm session, not the mutant, makes it slow (R206)`,
      );
    }
    if (2 * kth.durationMs > budget) {
      // R516: a fresh batch uses the same 2x margin (R53's): a replay inside the budget but over
      // half of it does not separate the mutant from drift, so it is not a kill either.
      return error(
        "warm-timeout-unconfirmed",
        `warm-timeout-unconfirmed ${what}: method ${k} (${killer.method}) completed unmutated in ${kth.durationMs} ms at position ${k} of the replay, within its ${budget} ms budget but more than half of it (R53's 2x margin, R516); the timeout is not attributed to the mutant`,
      );
    }
  }
  return { kind: "confirmed", killPosition: k };
}

/** R577: a kill decision that is not a kill: `WarmDecision`'s error shape, its cause optional as a
 *  covering step's is (a lease loss and a transport error carry none). */
interface KillErrorDecision {
  readonly kind: "error";
  readonly cause: MutantErrorCause | undefined;
  readonly failureNote: string;
  readonly transportError: boolean;
  /** PR-600 (R1301): the reproduction stopped at the server's headroom cap before reaching the killer. */
  readonly capped?: true;
}

type ReproDecision =
  | {
      readonly kind: "reproduced";
      /** `record()`'s `reproduction` argument: the reproduction's own text, when it had one. */
      readonly reproduction: { readonly reproducedFailure?: string };
      /** GitHub #49: the reproduction run's own stop evidence; the row keeps the weaker of it and the kill's. */
      readonly stopEvidence?: StopEvidence;
    }
  | KillErrorDecision;

/**
 * R577: "a kill must reproduce". Called after a kill's unmutated confirmation passed (cold at
 * position 1, `confirmWarm` at k > 1), on a backend with `killsMustReproduce`. It re-activates the
 * mutant (MANDATORY: al-runner `--server` caches its suite per activation and `activate` clears
 * it, so without it the run would read the confirm's null suite), then re-runs the kill in its
 * own context at the budget the killing run was SENT: at k = 1 one single run (`op_kind` single);
 * at k > 1 the call's prefix 1..k through one `runMany` with no `confirmation` flag.
 *
 * Reproduced: the killer itself answers `fail` again (any text) for a fail kill, or `timeout` again
 * for a timeout kill; at k > 1 only as method k of a replay that ran all k. Everything else that
 * is an outcome is `kill-not-reproduced`, and the note says how the reproduction ended. A
 * non-verdict ending (lost, deadline, stranded, a lease answer, a transport error) keeps its own
 * cause through `classifyNonVerdictStep`, side effects included; a reused session is
 * `session-reused`; a cap is `warm-confirmation-incomplete`. Never `survived`. The rows are
 * MUTATED rows (`mutantCode` set) and their durations are not added to `spent`.
 */
async function reproduceKill(p: Parameters<typeof confirmWarm>[0]): Promise<ReproDecision> {
  const { args, m, step, leaseSession, resyncOpSeq, testResultBuffer } = p;
  const k = step.groupPosition;
  const killer = step.ref;
  const timedOut = step.verdict.outcome === "timeout";
  const firstLine = step.verdict.failureMessage?.split("\n")[0];
  const what = `reproducing ${killer.method} under the mutant (first run ${
    timedOut
      ? `timed out at its ${step.testBudgetMs} ms budget`
      : `failed: ${firstLine ?? "no text"}`
  })`;
  const error = (
    cause: MutantErrorCause | undefined,
    failureNote: string,
    transportError = false,
  ) => ({ kind: "error", cause, failureNote, transportError }) as const;
  const replay = k > 1 ? ` by replaying the same ${k} method(s) of its call` : "";
  const notReproduced = (how: string) =>
    error(
      "kill-not-reproduced",
      `kill-not-reproduced ${killer.method}: ${
        timedOut
          ? `timed out under the mutant at its ${step.testBudgetMs} ms budget`
          : `failed under the mutant${firstLine !== undefined ? ` (${firstLine})` : ""}`
      }, passed with no mutant active, then ${how}; the ${
        timedOut ? "timeout" : "failure"
      } did not repeat, so it is not attributed to the mutant (R577). Re-run with --resume to measure it again.`,
    );
  // `how` for the killer's own answer in the reproduction, when it was not the reproducing one.
  const answered = (outcome: TestVerdict["outcome"]) =>
    outcome === "pass"
      ? `passed when LethAL re-ran it under the mutant${replay}`
      : outcome === "fail"
        ? `failed instead of timing out when LethAL re-ran it under the mutant at the same budget${replay}`
        : outcome === "timeout"
          ? `timed out instead of failing when LethAL re-ran it under the mutant${replay}`
          : `answered ${outcome} when LethAL re-ran it under the mutant${replay}`;
  const reproduced = (v: TestVerdict): ReproDecision => ({
    kind: "reproduced",
    reproduction: v.failureMessage !== undefined ? { reproducedFailure: v.failureMessage } : {},
    ...(v.stopEvidence !== undefined ? { stopEvidence: v.stopEvidence } : {}),
  });
  const fromNonVerdict = (nv: NonVerdictDecision): ReproDecision => {
    const note = nv.failureNote ?? "the reproduction ended without a readable answer";
    // I5: say the row came from the reproduction. Never in front of a strand's note, whose prefix
    // `--resume` reads (`isStrandedNote`).
    return error(
      nv.cause,
      nv.cause === "stranded" || note.includes(what) ? note : `${what}: ${note}`,
      nv.transportError,
    );
  };
  const push = (v: TestVerdict, opKind: "single" | "many", ref = v.ref) => {
    testResultBuffer.push({
      mutantCode: m.mutantId,
      ref,
      outcome: v.outcome,
      durationMs: v.durationMs,
      endWallMs: Date.now(), // PR-589: when the call returned (the suspend log's window)
      ...(v.measuredDurationMs !== undefined ? { ownDurationMs: v.measuredDurationMs } : {}),
      failureMessage: v.failureMessage,
      opKind,
      ...(v.sessionId !== undefined ? { sessionId: v.sessionId } : {}),
      ...(v.callId !== undefined ? { callId: v.callId } : {}),
    });
    feedAttestation(args.attestation, v.attestation);
  };
  const classifyCtx = {
    m,
    leaseSession,
    safety: args.safety,
    quarantineStore: args.quarantineStore,
    resourceKey: args.resourceKey,
    nowIso: args.nowIso,
    what,
    ...(args.stopHungSessions !== undefined ? { stopHungSessions: args.stopHungSessions } : {}),
  };
  const reusedNote = (v: TestVerdict) =>
    `session-reused ${what}: the server reported ${v.testRunsBefore} test method(s) had already run in session ${v.sessionId ?? "?"} before the reproduction started, so it did not run in the kill's context; the kill is unconfirmed (R577)`;

  await activateOnce(args.backend, args.safety, m.mutantId);

  if (k === 1) {
    const r = await singleStep(
      { backend: args.backend, safety: args.safety, leaseSession, emit: args.emit, resyncOpSeq },
      killer,
      { ms: step.testBudgetMs, source: step.testBudgetSource },
      p.alone,
    );
    push(r.verdict, "single", killer);
    const nonVerdict = await classifyNonVerdictStep(r, classifyCtx);
    if (nonVerdict !== null) return fromNonVerdict(nonVerdict);
    if (sessionWasReused(r.verdict)) return error("session-reused", reusedNote(r.verdict));
    const want = timedOut ? "timeout" : "fail";
    return r.verdict.outcome === want
      ? reproduced(r.verdict)
      : notReproduced(answered(r.verdict.outcome));
  }

  const out = await runFencedMany(
    args.backend,
    args.safety,
    {
      methods: step.chunkPrefix,
      requestCeilingMs: step.callSettings.requestCeilingMs,
      stopGraceMs: step.callSettings.stopGraceMs,
    },
    leaseSession,
    args.emit,
    resyncOpSeq,
    m.mutantId,
  );
  const provenance = {
    lostAck: out.lostAck,
    retried: out.retried,
    ...(out.retryAfter !== undefined ? { retryAfter: out.retryAfter } : {}),
    ...(out.original !== undefined ? { original: out.original } : {}),
  };
  const prefix = step.chunkPrefix;
  if (out.result.kind === "call") {
    const { verdict, cause, abortSession, methodIndex } = out.result;
    const j = Math.min(Math.max(methodIndex, 1), k);
    push(verdict, "many");
    const nonVerdict = await classifyNonVerdictStep(
      {
        ...provenance,
        ref: verdict.ref,
        verdict,
        testBudgetMs: prefix[j - 1]?.budgetMs ?? 0,
        testBudgetSource: step.testBudgetSource,
        groupBudgetMs: step.callSettings.requestCeilingMs + step.callSettings.stopGraceMs,
        opKind: "many",
        ...(cause !== undefined ? { cause } : {}),
        ...(abortSession !== undefined ? { abortSession } : {}),
        groupPosition: j,
        chunkPrefix: prefix.slice(0, j),
        callSettings: step.callSettings,
      },
      classifyCtx,
    );
    if (nonVerdict !== null) return fromNonVerdict(nonVerdict);
    if (verdict.outcome === "timeout") {
      if (j < k) {
        return notReproduced(
          `${j}. ${verdict.ref.method} timed out first when LethAL replayed the same ${k} method(s) of its call under the mutant`,
        );
      }
      return timedOut ? reproduced(verdict) : notReproduced(answered("timeout"));
    }
    return error(
      "warm-confirmation-incomplete",
      `warm-confirmation-incomplete ${what}: the replay answered at call level with outcome ${verdict.outcome}${verdict.failureMessage !== undefined ? ` (${verdict.failureMessage})` : ""}, which reproduces nothing (R577)`,
    );
  }
  const { endedBy, ranCount, verdicts } = out.result;
  for (const rv of verdicts) push(rv, "many");
  const reusedIn = verdicts.find(sessionWasReused);
  if (reusedIn !== undefined) return error("session-reused", reusedNote(reusedIn));
  if (endedBy === "failure") {
    const failed = verdicts[ranCount - 1];
    if (ranCount < k) {
      return notReproduced(
        `${ranCount}. ${failed?.ref.method ?? "?"} failed first when LethAL replayed the same ${k} method(s) of its call under the mutant`,
      );
    }
    if (failed !== undefined && ranCount === k && failed.outcome === "fail") {
      return timedOut ? notReproduced(answered("fail")) : reproduced(failed);
    }
  }
  if (endedBy === "cap") {
    return {
      ...error(
        "warm-confirmation-incomplete",
        `warm-confirmation-incomplete ${what}: the replay stopped at the server's cap after ${ranCount} of ${k} method(s), before reaching ${killer.method}; the kill is unconfirmed (R577)`,
      ),
      capped: true,
    };
  }
  if (
    endedBy === "complete" &&
    ranCount === k &&
    verdicts.length === k &&
    verdicts.every((rv) => rv.outcome === "pass")
  ) {
    return notReproduced(answered("pass"));
  }
  return error(
    "warm-confirmation-incomplete",
    `warm-confirmation-incomplete ${what}: the replay answered ${endedBy} with ${ranCount} of ${k} method(s), which reproduces nothing (R577)`,
  );
}

/** R688: the note naming the test codeunits a mutant's covering loop skipped, or `undefined`. */
function discoveryFailedNote(found: readonly TestMethodRef[]): string | undefined {
  if (found.length === 0) return undefined;
  const codeunits = found.map((r) => `"${r.codeunitName}" (${r.codeunitId})`).join(", ");
  return `test codeunit(s) ${codeunits} were skipped under this mutant: BC's suite discovery listed none of their methods when asked for ${found.map((r) => qualifiedTestName(r)).join(", ")}, which passed with no mutant active`;
}

/** R688: how `confirmFoundNone` ended. `abort` is thrown only after the mutant is recorded. */
type FoundNoneDecision =
  | { readonly kind: "confirmed" }
  | { readonly kind: "abort"; readonly message: string }
  | KillErrorDecision;

/**
 * R688: BC's suite discovery listed no methods for `step.ref` (the single path's found-0 answer)
 * under mutant `m`. Run the same test once more with NO mutant active, at the budget the mutated
 * run was sent, as the kill confirm does. The row is an unmutated row (`mutantCode` null) and its
 * duration is not added to `spent`.
 *
 * - A reused session proves nothing: `session-reused` (R206).
 * - `pass`: confirmed. The test runs without the mutant, so the found-0 was the mutant's doing.
 * - found-0 again, `fail`, `timeout` (or `skip`): the environment changed, not this mutant (the
 *   test passed at this batch's baseline). An abort, thrown by the caller after recording.
 * - Any other non-verdict keeps its own cause through `classifyNonVerdictStep`, side effects
 *   included; with `transportError` it is today's generic abort.
 */
async function confirmFoundNone(p: Parameters<typeof confirmWarm>[0]): Promise<FoundNoneDecision> {
  const { args, m, step, leaseSession, resyncOpSeq, testResultBuffer } = p;
  const ref = step.ref;
  const what = `confirming ${ref.method} with no mutant active after BC's suite discovery listed none of it under mutant ${m.mutantId}`;
  await activateOnce(args.backend, args.safety, null);
  const r = await singleStep(
    { backend: args.backend, safety: args.safety, leaseSession, emit: args.emit, resyncOpSeq },
    ref,
    { ms: step.testBudgetMs, source: step.testBudgetSource },
  );
  const v = r.verdict;
  testResultBuffer.push({
    mutantCode: null,
    ref,
    outcome: v.outcome,
    durationMs: v.durationMs,
    endWallMs: Date.now(), // PR-589: when the call returned (the suspend log's window)
    ...(v.measuredDurationMs !== undefined ? { ownDurationMs: v.measuredDurationMs } : {}),
    failureMessage: v.failureMessage,
    opKind: "single",
    ...(v.sessionId !== undefined ? { sessionId: v.sessionId } : {}),
  });
  feedAttestation(args.attestation, v.attestation);
  if (sessionWasReused(v)) {
    return {
      kind: "error",
      cause: "session-reused",
      failureNote: `session-reused ${what}: the server reported ${v.testRunsBefore} test method(s) had already run in session ${v.sessionId ?? "?"} before the confirm started, so it does not show the test runs without the mutant (R688)`,
      transportError: false,
    };
  }
  if (v.outcome === "pass") return { kind: "confirmed" };
  const ended =
    v.outcome === "fail"
      ? "failed"
      : v.outcome === "timeout"
        ? "timed out"
        : v.outcome === "skip"
          ? "was skipped"
          : r.cause === undefined &&
              v.operation === undefined &&
              isRunMutantFoundNone(v.failureMessage)
            ? "was again not listed by BC's suite discovery (found 0)"
            : undefined;
  if (ended !== undefined) {
    return {
      kind: "abort",
      message: `under mutant ${m.mutantId} (${m.operatorName} in ${m.file}), BC's suite discovery listed no methods for test codeunit "${ref.codeunitName}" (asked for ${qualifiedTestName(ref)}); with no mutant active ${qualifiedTestName(ref)} then ${ended}${v.failureMessage !== undefined ? ` (${v.failureMessage.split("\n")[0] ?? ""})` : ""}, though it passed at this batch's baseline: the published test app, the server or committed data changed; this is not mutant ${m.mutantId}'s verdict. Check the published test app and re-run; --resume keeps the verdicts already scored (R688).`,
    };
  }
  const nv = await classifyNonVerdictStep(r, {
    m,
    leaseSession,
    safety: args.safety,
    quarantineStore: args.quarantineStore,
    resourceKey: args.resourceKey,
    nowIso: args.nowIso,
    what,
    ...(args.stopHungSessions !== undefined ? { stopHungSessions: args.stopHungSessions } : {}),
  });
  const note = nv?.failureNote ?? `${what}: the confirm answered ${v.outcome}`;
  return {
    kind: "error",
    cause: nv?.cause,
    // Never in front of a strand's note, whose prefix `--resume` reads (`isStrandedNote`).
    failureNote: nv?.cause === "stranded" || note.includes(what) ? note : `${what}: ${note}`,
    transportError: nv?.transportError ?? true,
  };
}

/**
 * R206: what the covering loop and the warm confirmation's replay do with a step that carries NO
 * verdict (a lease answer, a lost ack, the group call's own per-mutant causes, our own deadline,
 * a transport error). Everything here used to be inline in `runMutantsOnBackend`'s loop; it is
 * one function now so the replay classifies its non-verdict endings by the SAME branches as a
 * covering call, side effects included (the lease latch, the op-in-flight poll, the tier
 * quarantine). Returns `null` for a real outcome (`pass`, `fail`, `timeout`), which the caller
 * decides. `what` names the activity for the notes ("running X" on a covering call).
 */
interface NonVerdictDecision {
  readonly failureNote: string | undefined;
  readonly cause?: MutantErrorCause;
  /** Abort the session after this mutant is recorded (spec §11 / R198's abortSession). */
  readonly transportError: boolean;
}

async function classifyNonVerdictStep(
  step: CoveringStep,
  ctx: {
    readonly m: MutantManifestEntry;
    readonly leaseSession: LeaseSession | undefined;
    readonly safety: SessionSafety;
    readonly quarantineStore: QuarantineStore | undefined;
    readonly resourceKey: string | undefined;
    readonly nowIso: () => string;
    readonly what?: string;
    /** PR-301: the session's `--stop-hung-sessions`; an overrun names the stop only when this is `false`. */
    readonly stopHungSessions?: boolean;
  },
): Promise<NonVerdictDecision | null> {
  const {
    ref,
    verdict: v,
    lostAck,
    retried,
    retryAfter,
    original,
    testBudgetMs: budget,
    groupBudgetMs,
  } = step;
  const what = ctx.what ?? `running ${ref.method}`;
  let note: string | undefined;
  let cause: MutantErrorCause | undefined;
  let transportError = false;
  // Layer 5C-B1 (design §5/§6/§8): classify a lease answer BEFORE the generic
  // `requiresUnsafeLatch` branch below. That branch is right for `in-flight-unknown` and
  // WRONG for both lease kinds: it would record a durable tier quarantine for a lease loss
  // that leaves the container healthy, and it would latch (and so invalidate the whole batch)
  // for a same-attempt duplicate claim that is not a loss at all.
  const leaseKind = classifyLeaseVerdict(v);
  if (leaseKind === "lost") {
    // R194 (second half), rule 2c: a retry issued because the ORIGINAL was never claimed can
    // be refused by phase 1 for one benign reason, the original arrived late after all. The
    // marker is read for the original's coordinates before this is called a lease loss.
    const refusal =
      retryAfter === "not-started" && original !== undefined && ctx.leaseSession !== undefined
        ? await ctx.leaseSession.classifyRetryRefusal(original, groupBudgetMs)
        : "genuine";
    if (refusal === "original-completed" || refusal === "original-cleared") {
      // The abandoned original ran and tombstoned its op; its answer went to a socket nobody
      // holds. The lease was never lost and the container is clean. This mutant's result is
      // lost, which `result-lost` already means: the op completed, only the answer did not
      // arrive. `--resume` re-runs it.
      note = `lost ack ${what}: the first attempt was reconciled as never claimed and retried, but the abandoned original arrived late and ${refusal === "original-completed" ? "had already completed" : "was still executing, then completed"} — the retry was refused by the fence as it should be, the original's result went to a closed socket, and the lease was NOT lost (R194)`;
      cause = "result-lost";
      return { failureNote: note, ...(cause !== undefined ? { cause } : {}), transportError };
    }
    if (refusal === "original-stuck") {
      // The late original is executing and did not clear within the mutant's budget: a
      // strand, with the same two-way statement every other strand makes.
      note = `${STRANDED_NOTE_PREFIX}${ref.method}: the first attempt was reconciled as never claimed and retried, but the abandoned original arrived late and is still executing after the budget — the container may be stranded on it (R194)`;
      cause = "stranded";
      await quarantineInFlight({
        safety: ctx.safety,
        quarantineStore: ctx.quarantineStore,
        resourceKey: ctx.resourceKey,
        nowIso: ctx.nowIso,
        detail: `late original still executing after a never-claimed reconciliation and retry, ${what} (mutant ${ctx.m.mutantId})`,
      });
      return { failureNote: note, ...(cause !== undefined ? { cause } : {}), transportError };
    }
    // Genuine loss: latch `lease-lost`, stop scheduling. The current batch's stored verdicts are
    // invalidated by `noteLeaseLost`'s `onLost`, and again in the session's `finally` (design §6,
    // R508) — not by this function, which sees one mutant only. No durable tier
    // quarantine: a clean lease loss means the container itself is fine.
    const detail = `${ref.method} (mutant ${ctx.m.mutantId}): ${v.failureMessage ?? "RunMutant lease-invalid"}`;
    noteLeaseLostOrThrow(ctx.leaseSession, detail);
    note = `lease-lost while ${what}: this run's result was refused by the fence and never recorded server-side`;
    return { failureNote: note, ...(cause !== undefined ? { cause } : {}), transportError };
  }
  if (leaseKind === "op-in-flight") {
    // OUR OWN (opSeq, attemptId) is still executing server-side. design §5: poll/wait — never
    // re-dispatch (the server would refuse the duplicate again, forever), never `RecoverOp`
    // (the op may still be running AL, which is exactly what that rule protects), and never
    // treat this as lease loss. This mutant's result is simply lost; the session continues.
    const cleared = (await ctx.leaseSession?.pollUntilOpClears()) ?? false;
    if (cleared) {
      note = `op-in-flight: RunMutant refused a duplicate claim on this attempt while it was still executing; the operation has since completed but its result was not returned, so ${ref.method}'s verdict for this mutant is discarded rather than re-dispatched (design §5)`;
    } else {
      // R122(a): a STRAND, and it says so two ways that must agree.
      //
      // This branch quarantines the tier because the operation never cleared and the container
      // may still be executing — i.e. we do not know whether this mutant finished. That is the
      // definition of a strand, and it is exactly what `deadline-exceeded` must NOT be used for:
      // that cause promises a backend told us the run was over, which is the one thing nobody
      // can say here. It also inflated `counts.deadlineExceeded` with runs no deadline produced.
      //
      // The note gains `STRANDED_NOTE_PREFIX` along with the cause, and the two go together on
      // purpose: `buildResumeIndex` decides what `--resume` SKIPS by reading that prefix, so a
      // cause without the prefix would leave `explain` calling this stranded while `--resume`
      // re-ran it. Skipping is the right behaviour — a claim that never clears reproduces every
      // time — and `--retry-stranded` is the escape.
      note = `${STRANDED_NOTE_PREFIX}op-in-flight: RunMutant refused a duplicate claim on this attempt and the operation never cleared — the container may still be executing it. Raise the floor with --mutant-timeout-ms and re-run with --resume to keep this session's verdicts`;
      cause = "stranded";
      await quarantineInFlight({
        safety: ctx.safety,
        quarantineStore: ctx.quarantineStore,
        resourceKey: ctx.resourceKey,
        nowIso: ctx.nowIso,
        detail: `operation never cleared after an op-in-flight refusal ${what} (mutant ${ctx.m.mutantId})`,
      });
    }
    return { failureNote: note, ...(cause !== undefined ? { cause } : {}), transportError };
  }
  if (leaseKind === "op-stopped") {
    // R203: our OWN stop tombstoned this op while its session was still finishing, and phase 3
    // refused to record the result. No verdict, no lease loss, no quarantine: the container is
    // clean and the next mutant is scored. Before R203 this latched `lease-lost` and
    // invalidated the batch with a note naming a cause nobody caused.
    note = `op-stopped ${what}: the run exceeded its budget (${budget} ms) and LethAL's stop was confirmed, but the session finished the test before the stop landed, so the fence refused to record its result — no verdict, the lease was NOT lost (R203). Raise the floor with --mutant-timeout-ms if the test is slow rather than hung, and re-run with --resume`;
    cause = "op-stopped";
    return { failureNote: note, ...(cause !== undefined ? { cause } : {}), transportError };
  }
  if (v.operation !== undefined && requiresUnsafeLatch(v.operation)) {
    // Layer 5C-B2 (design §5): reaching here means `runFenced` could not turn this run into a
    // readable answer — it already reconciled, and (when the op was proven complete) already
    // spent its one fresh attempt on it. All that is left is which diagnosis to record.
    if (step.cause === "stop-outcome-unconfirmed") {
      // R-204b (R202) kept the retry withheld: a run our stop may have ended is never retried.
      // R665 (R658's C1 on the mutant path): neither clean-looking read proves the server clean.
      // `completed` may be our own stop's tombstone while the AL session still runs beside the
      // next mutant on the same database (a false-kill door). `not-started` after an unrefused
      // stop whose answer was lost means the original may still arrive, unretried, with the op
      // counter one off. Both strand: no verdict, quarantine, stop scheduling.
      const risk =
        lostAck === "completed"
          ? `the operation reconciled completed, which may be our own stop's tombstone while the session still runs${tombstoneSentence(v.stopState)}`
          : "the attempt was never claimed when the marker was read, but the stop was sent and its answer was lost, so the original may still arrive; nothing was re-dispatched";
      await quarantineInFlight({
        safety: ctx.safety,
        quarantineStore: ctx.quarantineStore,
        resourceKey: ctx.resourceKey,
        nowIso: ctx.nowIso,
        detail: `stop outcome unconfirmed ${what} (mutant ${ctx.m.mutantId}), stop ${v.stopState ?? "unknown"}${v.failureMessage !== undefined ? `: ${v.failureMessage}` : ""}; ${risk}`,
      });
      note = `${STRANDED_NOTE_PREFIX}${ref.method}: LethAL sent a stop for this run (${v.stopState ?? "unknown"}) and its answer could not be read${v.failureMessage !== undefined ? ` (${v.failureMessage})` : ""}; ${risk} — container may be stranded, no verdict (R665)`;
      cause = "stranded";
      // R198, as in the generic strand below: an identity disagreement or a missing route still
      // names itself and aborts the session.
      if (step.abortSession !== undefined) {
        note = `${note} — ${step.abortSession}`;
        transportError = true;
      }
      return { failureNote: note, cause, transportError };
    }
    if (lostAck === "completed") {
      // Phase 3 ran: the op is tombstoned and the container is clean. This mutant's RESULT is
      // genuinely lost (so `error`, never a verdict), but there is nothing to recycle, nothing
      // to latch, and the session runs on to the next mutant.
      note = `lost ack ${what}: RunMutant's response was unreadable${v.failureMessage !== undefined ? ` (${v.failureMessage})` : ""}, but GetOperationStatus confirms the operation COMPLETED server-side — the run was retried once and that attempt was unreadable too, so this mutant's result is discarded; the container is not stranded (design §5)`;
      // R122(b): the third thing, and it had no machine value at all until now. Not
      // `deadline-exceeded` (no budget elapsed) and emphatically not `stranded` (we KNOW the op
      // finished — that is what the reconciling read just established, and it is why this
      // branch writes no quarantine). `--resume` re-runs an `error` outcome, so this one fixes
      // itself on the next pass; saying so is only possible with a cause to key on.
      cause = "result-lost";
      return { failureNote: note, ...(cause !== undefined ? { cause } : {}), transportError };
    }
    // Unresolved: latch unsafe, record a durable tier quarantine, and stop — no further
    // work-plane call (spec §8, §12).
    // R692: "raise the floor" is advice for a budget overrun only. A failure that came back inside
    // the budget names itself instead (its HTTP status when the message has one).
    const overran = v.outcome === "deadline-exceeded" || v.durationMs >= budget;
    const status = /\bHTTP (\d{3})\b/.exec(v.failureMessage ?? "")?.[1];
    const early = `${status !== undefined ? `HTTP ${status}` : "an error"} after ${v.durationMs} ms, inside its ${budget} ms budget`;
    // PR-301 (GitHub #52): an overrun may be a mutant that never ends, which only the hung-session
    // stop scores (timeout-killed). Named only when the session is known to run with it OFF; with it
    // on, or unknown (a caller that does not pass it), the note says nothing about it.
    const stopHint =
      overran && ctx.stopHungSessions === false
        ? "; this session ran without --stop-hung-sessions: if the mutant never ends (a hang), that switch (or config bcdev.stopHungSessions: true, which an envTool config ignores) lets LethAL end its BC session and score it timeout-killed; it is off unless the server's owner turns it on"
        : "";
    await quarantineInFlight({
      safety: ctx.safety,
      quarantineStore: ctx.quarantineStore,
      resourceKey: ctx.resourceKey,
      nowIso: ctx.nowIso,
      // Carry the transport's own failure message into the record. Without it the operator
      // is told to recycle a tier and clear a quarantine with no statement of what actually
      // went wrong — and this record outlives the process that wrote it.
      detail: `test in-flight-unknown ${what} (mutant ${ctx.m.mutantId})${retried ? " — a first, proven-complete attempt had already been retried once" : ""}${v.failureMessage !== undefined ? `: ${v.failureMessage}` : ""} [${overran ? `budget was ${budget} ms; raise the floor with --mutant-timeout-ms and continue with --resume${stopHint}` : `${early}; continue with --resume`}]`,
    });
    // R47: the two things the operator needs are the budget this run used and the fact that
    // the verdicts already measured are NOT lost. Both went unsaid until a real project hit
    // this at mutant 13 of 138 and discarded the first twelve.
    note = `${STRANDED_NOTE_PREFIX}${ref.method} returned no readable result and its operation could not be confirmed complete — container may be stranded. ${overran ? `Its budget was ${budget} ms; if the mutant was merely slow rather than stranded, raise the floor with --mutant-timeout-ms and re-run with --resume to keep this session's verdicts${stopHint}` : `It failed with ${early}, so a longer budget will not help; re-run with --resume to keep this session's verdicts`}`;
    // R114: the machine value that goes with the prose above. Without it this outcome shipped
    // `cause: undefined`, so `lethal explain`'s R91 prescription — keyed on `cause`, which is
    // the right thing to key on — could never fire for the very case R91 measured. Deliberately
    // NOT `deadline-exceeded`: that one means a backend told us the run was over, and the whole
    // point of this branch is that nobody can say whether it is.
    //
    // Set at exactly the two sites that write `STRANDED_NOTE_PREFIX`, so this value and
    // `isStrandedNote` (resume.ts) describe the same set of mutants. `--resume` still reads the
    // prose, because rows recorded before this cause existed have nothing else to read.
    cause = "stranded";
    // R198: an identity disagreement or a missing route is reconciled and quarantined like any
    // unreadable answer, and THEN aborts the session: the server is running something this
    // request did not ask for, or is not the control app the version gate saw.
    if (step.abortSession !== undefined) {
      note = `${note} — ${step.abortSession}`;
      transportError = true;
    }
    return { failureNote: note, ...(cause !== undefined ? { cause } : {}), transportError };
  }
  if (step.cause !== undefined) {
    // R198: the group call's own per-mutant causes (the server's loop raised; its answer did
    // not match the request; the stop landed after the method had recorded its completion).
    // Recorded, never a verdict, never a session abort: the next mutant is scored.
    note = v.failureMessage ?? `${step.cause} ${what}`;
    cause = step.cause;
    return { failureNote: note, ...(cause !== undefined ? { cause } : {}), transportError };
  }
  if (v.outcome === "deadline-exceeded") {
    // Our timer, not the runner's: says nothing about the mutant.
    note = `deadline exceeded ${what} (infrastructure, not a kill)`;
    cause = "deadline-exceeded";
    return { failureNote: note, ...(cause !== undefined ? { cause } : {}), transportError };
  }
  if (v.outcome === "error") {
    // runOnce already retried a pre-dispatch-rejected run internally — reaching "error"
    // here means either that retry also failed, or the first failure wasn't retry-safe
    // (e.g. in-flight-unknown) and was rethrown as-is without a second attempt. Spec §11:
    // that aborts the whole session, not just this mutant (unlike the "unstable test" error
    // path below, which is a legitimate flakiness finding, not a transport failure).
    note = v.failureMessage;
    transportError = true;
    return { failureNote: note, ...(cause !== undefined ? { cause } : {}), transportError };
  }
  return null;
}

/** What `runMutantsOnBackend` takes; `runMutantsParallel` builds one per procedure scope. */
interface RunMutantsArgs {
  readonly backend: ExecutionBackend;
  /**
   * R766 (b), `--workers > 1` only: the lane's face of the ordered commit. With it the loop does not
   * record a finished mutant at once; it hands the record to the sink, which keeps it or discards it
   * by the stop rule. Absent (every N = 1 run): the loop records at once, as before.
   */
  readonly sink?: LaneSink | undefined;
  /** R766 (b): the owner already prefetched the whole batch once, so this call does not. */
  readonly skipPrefetch?: boolean;
  /**
   * PR-599 (R1300): each mutant's share of the prefetch requests that served it (`chargePrefetch`). The parallel queue
   * passes its own, filled by the lanes' unit prefetches; absent, this call keeps one for its own window prefetches.
   */
  readonly prefetchShareMs?: Map<string, number>;
  /**
   * PR-552 (R1278): the BATCH's warm-replay cache (one per deployed build, shared by its lanes). Absent: every warm
   * confirmation replays live, as before.
   */
  readonly warmReplayCache?: WarmReplayCache<WarmDecision>;
  /** R912: the session's `--time-budget` clock, when the flag is set. */
  readonly timeBudget?: TimeBudget | undefined;
  /** PR-466: fed by the test-row loop of `commitRecord`; absent for probes (`runNamedMutants`) and al-runner. */
  readonly slowdown?: TierSlowdownMonitor | undefined;
  /** PR-340: the carry walk is allowed (al-runner-v3 and `LETHAL_V3_CARRY_WALK` not `off`). */
  readonly carryWalk?: true;
  readonly safety: SessionSafety;
  readonly mutants: readonly MutantManifestEntry[];
  /** What plans and runs. Under `LETHAL_V3_REACH_PRUNE=on` this is the PRUNED map (PR-303); else the full one. */
  readonly perMutantTests: ReadonlyMap<string, readonly TestMethodRef[]>;
  /** PR-303: the FULL covering map, for everything that reports; absent: `perMutantTests` is the full map. */
  readonly fullPerMutantTests?: ReadonlyMap<string, readonly TestMethodRef[]>;
  /** Which attribution path placed each mutant's covering tests — see `CoverageSplit.attribution`. */
  readonly coverageAttribution: ReadonlyMap<string, CoverageAttribution>;
  readonly baselineDuration: ReadonlyMap<string, number>;
  /** R914: see `CoveringPlan.measuredDuration`; the cost model reads this, the budget reads `baselineDuration`. */
  readonly measuredDuration: ReadonlyMap<string, number>;
  readonly fallbackTimeoutMs: number;
  /** R47: floor for the per-mutant budget — `SessionConfig.mutantTimeoutMs`, already defaulted. */
  readonly minMutantBudgetMs: number;
  readonly store: ResultsStore;
  readonly runId: number;
  readonly batchIndex: number;
  readonly outcomes: SessionOutcome[];
  /**
   * Durable-quarantine sink for an in-flight-unknown deadline (Task 12, spec §9). `undefined`
   * for exactly the sessions `runSession`'s own consult block already tolerates missing tier
   * identity for — al-runner (no shared server-side tier to strand) or an authoritative caller
   * that omitted `resourceServer`/`resourceServerInstance` — the latch still always trips in
   * that case, there's just nothing durable on disk to record.
   */
  readonly quarantineStore?: QuarantineStore | undefined;
  readonly resourceKey?: string | undefined;
  readonly nowIso: () => string;
  /**
   * Layer 5C-A Task 8, Task 10 (design §G): this batch's artifact-scoped clean-attestation
   * ledger — shared (by reference) across every worker/shard `runSession` fans this batch's
   * mutants out to, since they all exercise the SAME deployed artifact. Mutated in place: set
   * `clean = true` the first time any covered run attests cleanly, never reset. R512: fed only
   * through `feedAttestation`, which also marks the snapshot in use suspect.
   */
  readonly attestation: AttestationLedger;
  /**
   * Layer 5C-B1: the session's lease, when it holds one. Present only for an authoritative
   * session configured with `SessionConfig.lease` — the branch that classifies a `lease-lost`
   * verdict still latches without it (via `safety`), it just cannot poll or scope an
   * invalidation.
   */
  readonly leaseSession?: LeaseSession | undefined;
  readonly emit: RunEmitter;
  /** R197: kills seen so far this session, shared across batches and shards. */
  readonly killLedger: KillLedger;
  /** PR-247: see `TestCostsAcc`. */
  readonly testCosts: TestCostsAcc;
  /** R197: members covered per test at THIS batch's baseline; empty under coverage "none". */
  readonly memberCountsByTest: ReadonlyMap<string, number>;
  /** R198: group-run settings, or `undefined` for the sequential loop. */
  readonly groupRuns?: GroupRunSettings | undefined;
  /** R206 §2.1: session-scoped, shared across batches and shards: the once-only warning flag.
   *  R517 (M-a): `stopWarned`, the same for a reported stop that is not the configured one.
   *  R534 (D1b): `wordingWarned`, the same for a proven al-runner timeout in unknown wording. */
  readonly sessionReuse: { warned: boolean; stopWarned?: boolean; wordingWarned?: boolean };
  /** PR-301: see `BatchScope.stopHungSessions`. Absent: unknown, and the note does not name the stop. */
  readonly stopHungSessions?: boolean;
  /** PR-472: see `BatchScope.killLedgerOff`. Orders by the no-ledger order, so no re-walk is asked for. */
  readonly killLedgerOff?: boolean;
  /** R514: this batch's baseline came from a stored snapshot (R192), so its durations, and every
   *  budget derived from them, are from another day. Since R516 every position-1 `timeout` is
   *  confirmed unmutated with R53's 2x margin on every batch; this field only names the cause of
   *  an unconfirmed one: `reused-budget-stale` when the budget came from the snapshot, otherwise
   *  `timeout-unconfirmed`. `undefined` for a baseline measured in this run. */
  readonly baselineReused: ReusedBaseline | undefined;
  /** R926: baseline line coverage for deciding reach where the backend attests none. */
  readonly baselineReach?: BaselineReach;
  /** PR-298: stages each mutant's raw-reach trace row; absent: nothing is traced. */
  readonly reachTrace?: ReachTrace;
  /** PR-606: the reach prune's batch inputs, when `LETHAL_BC_REACH_PRUNE` is plan or shadow. */
  readonly prune?: PruneBatch;
}

/**
 * The per-mutant kill-detection loop, run on `cfg.backend` over every mutant of the batch.
 */
async function runMutantsOnBackend(args: RunMutantsArgs): Promise<void> {
  const leaseSession = args.leaseSession;
  const resyncOpSeq =
    leaseSession !== undefined ? () => leaseSession.resyncOpSeq(args.backend) : undefined;
  // R515: per covering test, the largest duration a PASSING timeout confirm measured in this call,
  // and the mutant whose confirm measured it. Local to the call: each call is one shard on one
  // worker's backend, so a measurement stays with the tier it was taken on and a slow tier never
  // raises a fast tier's budgets. It only ever raises a budget (`budgetOf` takes the max with the
  // baseline's duration); every kill is still judged against the budget its run was SENT.
  const measuredToday = new Map<string, { readonly ms: number; readonly byMutant: string }>();
  // PR-599 (R1300): the prefetch share each mutant carries into its `costMs`, timed on the session's clock (monotonic;
  // the `clockMs` seam in tests).
  const prefetchShare = args.prefetchShareMs ?? new Map<string, number>();
  const costNow = args.timeBudget?.now ?? monoNow;
  const bcCapMs = isBcServer(args.backend.capabilities().kind)
    ? bcBudgetCapMs(STOP_GRACE_MS)
    : undefined;
  const cappedTests = new Set<string>();
  const budgetOf = (ref: TestMethodRef): TestBudget => {
    const key = testKeyOf(ref);
    const baseline = args.baselineDuration.get(key) ?? args.fallbackTimeoutMs;
    const today = measuredToday.get(key);
    const durationMs = today !== undefined && today.ms > baseline ? today.ms : baseline;
    const source: BudgetSource =
      args.minMutantBudgetMs > 2 * durationMs
        ? { kind: "floor", durationMs }
        : today !== undefined && today.ms > baseline
          ? { kind: "confirm", confirmOf: today.byMutant, durationMs }
          : { kind: "baseline", durationMs };
    const ms = Math.max(2 * durationMs, args.minMutantBudgetMs);
    // R1296: on a BC server no call may outlive the OData operation limit; a longer budget is cut to fit, once said.
    if (bcCapMs === undefined || ms <= bcCapMs) return { ms, source };
    if (!cappedTests.has(key)) {
      cappedTests.add(key);
      args.emit({
        type: "warning",
        code: "bc-budget-capped",
        message: `[lethal] bc-budget-capped: ${ref.codeunitName}.${ref.method}'s budget ${ms} ms (from ${durationMs} ms) is capped at ${bcCapMs} ms, so its call with the ${STOP_GRACE_MS} ms stop grace ends inside BC's OData operation limit (R1296). While the test itself takes more than half the cap, a mutant that runs it past ${bcCapMs} ms is timeout-unconfirmed (an error, not a kill: R516's 2x rule). Said once per test in each batch.`,
      });
    }
    return { ms: bcCapMs, source };
  };
  const noteMeasured = (ref: TestMethodRef, ms: number, byMutant: string) => {
    // R516 I1: only where the in-run stop IS the budget. On al-runner `--server` a larger budget
    // moves no stop, so re-budgeting would only let a later confirm pass the 2x rule.
    if (args.backend.inRunStopIsBudget !== true) return;
    const key = testKeyOf(ref);
    const prev = measuredToday.get(key);
    if (prev === undefined || ms > prev.ms) measuredToday.set(key, { ms, byMutant });
  };
  // R635 §4, R912: the covered mutants of this call are prefetched in WINDOWS: one window's covering
  // refs, then that window is scored, then the next. A stop loses at most one window. A window
  // starts at its first mutant, so the prefetch rides the top of the loop below.
  const prefetch = args.skipPrefetch !== true ? args.backend.prefetchMutants : undefined;
  const windowAt = new Map<string, readonly MutantManifestEntry[]>();
  if (prefetch !== undefined) {
    const windows = cutWindows(
      args.mutants,
      args.perMutantTests,
      costModelOf(args.backend, args.measuredDuration, args.fallbackTimeoutMs),
    );
    for (const w of windows) windowAt.set(w[0]?.mutantId ?? "", w);
    // Nothing to window (no mutants): the one empty prefetch the whole-batch call made.
    if (windows.length === 0) await prefetch.call(args.backend, []);
  }
  let firstWindow = true;
  /** R912: true when the budget is used up. Records the stop only if a covered mutant is left out. */
  const budgetSpent = (at: number): boolean => {
    if (args.timeBudget?.exhausted !== true || args.sink !== undefined) return false;
    const left = args.mutants
      .slice(at)
      .filter((x) => args.perMutantTests.get(x.mutantId) !== undefined).length;
    if (left > 0) reachBudget(args.timeBudget, left, args.batchIndex + 1);
    return true;
  };
  // PR-99 (§10.2): at N = 1 (no sink) record, per procedure-scope unit, the scoring wall (the window prefetch
  // excluded) and its entries, and per window the prefetch wall: the input of the scheduling bound
  // (`scripts/simulate-lanes.ts`). Timing only; a mutant's time is read at the next iteration's top.
  const timings =
    args.sink === undefined && args.backend.noteUnitTimings !== undefined
      ? {
          units: new Map<
            string,
            { window: number; scope: string; mutants: number; entries: number; scoringMs: number }
          >(),
          windows: [] as { window: number; mutants: number; entries: number; prefetchMs: number }[],
          window: -1,
          mark: undefined as
            | { readonly key: string; readonly t0: number; readonly entries: number }
            | undefined,
        }
      : undefined;
  const entriesOf = (mutantId: string): number => {
    return entryCount(args.perMutantTests.get(mutantId) ?? [], args.backend.isolatesTests === true);
  };
  const flushTiming = (): void => {
    const t = timings;
    if (t?.mark === undefined) return;
    const u = t.units.get(t.mark.key);
    if (u !== undefined) {
      u.mutants += 1;
      u.entries += t.mark.entries;
      u.scoringMs += performance.now() - t.mark.t0;
    }
    t.mark = undefined;
  };
  // PR-327 (c), R1174: a survivor whose ledger order crossed test codeunits is walked once more, in the
  // no-ledger order, by yielding the same mutant a second time. `ask` is set by the walk's end, `cur` is
  // live for the second yield only. The second walk's rows replace the first's: it is scored alone.
  // PR-599 (review 3): `prior` carries the first walk's call costs into the re-walk's `costMs` (its `durationMs` stays
  // the re-walk's only, as before).
  type RewalkPrior = { covering: number; warmReplay: number; reproduce: number; confirm: number };
  const rw: {
    ask?:
      | { readonly id: string; readonly order: TestMethodRef[]; readonly prior?: RewalkPrior }
      | undefined;
    cur?:
      | { readonly id: string; readonly order: TestMethodRef[]; readonly prior?: RewalkPrior }
      | undefined;
  } = {};
  const mutantEntries = function* () {
    for (const e of args.mutants.entries()) {
      yield e;
      if (rw.ask !== undefined && rw.ask.id === e[1].mutantId) {
        rw.cur = rw.ask;
        rw.ask = undefined;
        yield e;
        rw.cur = undefined;
      }
    }
  };
  mutantLoop: for (const [at, m] of mutantEntries()) {
    if (rw.cur === undefined) flushTiming(); // a re-walk adds to the same unit's timing
    // R766 (b): the queue closed (a latch or a stop elsewhere) or the session latched unsafe: take no more.
    if (args.sink !== undefined && (args.sink.closed || args.safety.isUnsafe)) break;
    // R912: `--time-budget`, before each window and each live mutant (a lane's mutants belong to
    // `runMutantsParallel`'s window, which checks it): stop scheduling; the rest is left out.
    if (budgetSpent(at)) break;
    const win = windowAt.get(m.mutantId);
    if (win !== undefined && prefetch !== undefined && rw.cur === undefined) {
      const clock = args.timeBudget;
      const prefetchT0 = performance.now();
      const winPlans = prefetchPlans({ ...args, mutants: win });
      const shareT0 = costNow();
      await prefetch.call(args.backend, winPlans, {
        // R955: no clamp for a session with no `--time-budget` (its clock is only a signal latch).
        ...(clock !== undefined && Number.isFinite(clock.seconds)
          ? { remainingMs: () => clock.remainingMs() }
          : {}),
        ...(firstWindow ? { batchPlans: prefetchPlans(args) } : {}),
      });
      chargePrefetch(prefetchShare, winPlans, costNow() - shareT0); // PR-599
      firstWindow = false;
      if (timings !== undefined) {
        timings.window += 1;
        timings.windows.push({
          window: timings.window,
          mutants: win.filter((x) => args.perMutantTests.get(x.mutantId) !== undefined).length,
          entries: win.reduce((n, x) => n + entriesOf(x.mutantId), 0),
          prefetchMs: performance.now() - prefetchT0,
        });
      }
      // The prefetch itself can use up the budget: no live mutant runs after that.
      if (budgetSpent(at)) break;
    }
    const covering = args.perMutantTests.get(m.mutantId);
    if (covering === undefined) continue; // uncovered, already recorded above
    // PR-303: the FULL covering list, for everything that reports; `covering` (pruned under the flag) plans and runs.
    const fullCovering = args.fullPerMutantTests?.get(m.mutantId) ?? covering;
    if (timings !== undefined && rw.cur === undefined) {
      const scope = procedureScopeOf(m);
      const key = `${Math.max(0, timings.window)}|${scope}`;
      if (!timings.units.has(key))
        timings.units.set(key, {
          window: Math.max(0, timings.window),
          scope,
          mutants: 0,
          entries: 0,
          scoringMs: 0,
        });
      timings.mark = { key, t0: performance.now(), entries: entriesOf(m.mutantId) };
    }
    // R1014: a LANE checks the budget (a signal spends it, R955) before each mutant too. Between
    // windows only let one window of hanging mutants (each a whole test timeout) run on past the
    // budget and a SIGTERM (DO, R-998: 40 min). The commit stops as the memory guard's does: what
    // finished stays recorded, what never started is left out (R962).
    if (args.sink !== undefined && args.timeBudget?.exhausted === true) {
      args.sink.memoryStop(m.mutantId, "the time budget was used up (or a stop signal spent it)");
      break;
    }
    // R948: the memory guard, per group start (each lane's loop too): when it stops the session
    // this group is not started, and the budget it spent ends the loop and the report names memory.
    if (args.backend.mayStartGroup !== undefined && !(await args.backend.mayStartGroup())) {
      // Sequential: `budgetSpent` counts this mutant and the rest as left out. A lane: its commit is
      // closed as a budget stop (`runMutantsParallel` counts the window's unrecorded mutants).
      args.sink?.memoryStop(m.mutantId);
      budgetSpent(at);
      break;
    }
    if (rw.cur === undefined) args.sink?.begin(m.mutantId);
    if (covering.length === 0 && fullCovering.length > 0) {
      // PR-303 rule 4: every covering codeunit was pruned. Survived without running, never `no-coverage`;
      // the reach and the note are read over the FULL covering set. Before the `no-coverage` branch below.
      const prunedSurvivor = () => {
        const modeNow = (cu: number) => args.backend.isolationOf?.(cu) ?? "test";
        const reach = reachWhy(m, fullCovering, args.baselineReach, modeNow).reach;
        const survNote = args.backend.survivorNote?.(fullCovering, m);
        const note = survNote !== undefined ? `${PRUNED_NOTE}; ${survNote}` : `${PRUNED_NOTE}`;
        args.reachTrace?.stage(m.mutantId, {
          file: m.file,
          startLine: m.startLine,
          operatorName: m.operatorName,
          startIndex: m.startIndex,
          endIndex: m.endIndex,
          verdict: "survived",
          reachGrain: m.reachGrain ?? null,
          reachLine: m.reachLine ?? null,
          killingTest: null,
          reachOverCovering: reach?.guardReached ?? null,
          reachOverRan: null,
          killerBaselineHit: null,
          nullCause: null,
          reachFinal: reach?.guardReached ?? null,
        });
        record(
          args.store,
          args.runId,
          m,
          "survived",
          args.outcomes,
          args.batchIndex,
          args.emit,
          undefined, // killingTest
          note,
          undefined, // cause
          0, // spent: nothing ran
          fullCovering.map((ref) => qualifiedTestName(ref)),
          args.coverageAttribution.get(m.mutantId),
          undefined, // guardObserved
          undefined, // carried
          undefined, // strandedSkip
          undefined, // runner
          undefined, // runnerDisagreement
          undefined, // runnerDisagreementTest
          undefined, // fromRunId
          undefined, // permissionRefusedTest
          undefined, // killingTestFailure
          undefined, // unplaceable
          undefined, // killPosition
          reach,
        );
      };
      if (args.sink === undefined) prunedSurvivor();
      else args.sink.finish(m.mutantId, prunedSurvivor);
      continue;
    }
    if (covering.length === 0) {
      // Defensive: the covering-test list resolved to zero refs (e.g. a
      // coverage index key whose tests no longer exist in `greenTests`).
      // Treat it the same as "no coverage" rather than silently
      // reporting "survived" for a mutant nothing actually ran against.
      const noCoverage = () =>
        record(args.store, args.runId, m, "no-coverage", args.outcomes, args.batchIndex, args.emit);
      if (args.sink === undefined) noCoverage();
      else args.sink.finish(m.mutantId, () => void noCoverage());
      continue;
    }
    await activateOnce(args.backend, args.safety, m.mutantId);
    let verdict: SessionVerdict = "survived";
    let killingTest: string | undefined;
    // C02-06 decision 14: the killer's FULL ref, set beside `killingTest` at every site that
    // decides a kill. Internal (`SessionOutcome` only): see its doc comment for why.
    let killingTestRef: TestMethodRef | undefined;
    /**
     * R86: the failure text of the run that KILLED this mutant — see `MutantOutcome`'s field of the
     * same name for what it is for.
     *
     * It is assigned ONLY from the MUTATED run's verdict (`v.failureMessage`), never from the
     * null-activation confirmation rerun below. That rerun PASSES on the kill path by definition,
     * so its `failureMessage` is always `undefined`: wiring it here would leave the field silently
     * absent on every kill in every real run while every "absent for a survivor?" test stayed
     * green. Empty-vs-empty, which is this project's signature bug.
     */
    let killingTestFailure: string | undefined;
    // R206 §2.4: the killer's position within its call; set beside `killingTest` at every kill site.
    let killPosition: number | undefined;
    // GitHub #49: which answer ended a `timeout-killed`'s stopped run(s): the WEAKER of the kill's
    // and its reproduction's (`weakerStopEvidence`). Set only at the two timeout kill sites.
    let stopEvidence: StopEvidence | undefined;
    /**
     * Every `failureNote` this loop composes is copied VERBATIM into the report and out again
     * through `lethal explain` (`ExplainNotMeasured.failureNote`), so it reaches every consumer of
     * this run unedited — the projection deliberately does not rewrite it, because silently editing
     * the target's own recorded note would be empty-vs-empty in a new costume.
     *
     * The target/tool line therefore applies HERE, at the write sites, and nothing checks it: say
     * what LethAL's own machinery did and what to do about IT — the `STRANDED_NOTE_PREFIX` note
     * below, "raise the floor with --mutant-timeout-ms and re-run with --resume", is the model —
     * never what test the reader should write about their own code. See explain.ts's "THE LINE"
     * for why, and for the measured cost of getting it wrong.
     *
     * That model note is cited by NAME rather than by line because the first draft of this comment
     * cited `:3700` and, being twelve lines long, pushed its own target to `:3712` in the same
     * commit — R113(a) in one edit.
     */
    let failureNote: string | undefined;
    let cause: MutantErrorCause | undefined;
    // R577: set at a kill site when the kill reproduced (`record()`'s `reproduction`).
    let reproduction: { readonly reproducedFailure?: string } | undefined;
    // R577 (I4): the FIRST kill that did not reproduce. The covering loop goes on with the mutant
    // active; a later test that kills and reproduces makes it `killed`, a later error keeps that
    // error, and a loop that ends with no other verdict records this one.
    let notReproduced: KillErrorDecision | undefined;
    // R639: the FIRST refusal flagged `refusedAfterStop` (its note); see the covering loop.
    let refusedPending: string | undefined;
    // Fix round 2, residual 1 (events.ts doc comment): the exact instant the kill-confirmation
    // loop below decides `cause: "unstable"` because a HUB-green test failed on the FENCE is also
    // the exact instant it knows WHICH test disagreed — captured here so the eventual `record()`
    // call (after this loop) can carry both.
    let runnerDisagreement: string | undefined;
    let runnerDisagreementTest: string | undefined;
    // Event-stream refactor (spec 2026-08-05 §A): the R35 counterpart to `runnerDisagreementTest`
    // above — captured at the SAME instant this loop decides a permissions refusal, and carried on
    // `mutant-scored` because that event is the ONLY way the fold can learn it.
    // `SessionReport.permissionsRefused` is folded from here; R105 deleted the session-level Set
    // this used to be written to alongside, which nothing ever read.
    let permissionRefusedTest: string | undefined;
    let spent = 0;
    // PR-599 (R1300): the calls `spent` leaves out, timed where they are made (monotonic: a suspend is outside).
    const extraMs = { warmReplay: 0, reproduce: 0, confirm: 0 };
    const timedAs = async <T>(role: keyof typeof extraMs, run: () => Promise<T>): Promise<T> => {
      const t0 = costNow();
      try {
        return await run();
      } finally {
        extraMs[role] += costNow() - t0;
      }
    };
    // PR-599: this mutant's `costMs`, the first walk's added on a re-walk (review 3). Review 1: a mutant that got a
    // prefetch share was answered from that prefetch (al-runner-v3), so its covering rows' time is already inside
    // `prefetch`: `covering` is 0 there, never counted twice. (A mutant served partly from a prefetch and partly live
    // loses its live part from `covering`; named, rare.) `durationMs` is unchanged.
    const costOf = (coveringMs: number): MutantCostMs => {
      const prefetch = Math.round(prefetchShare.get(m.mutantId) ?? 0);
      const prior = rw.cur?.id === m.mutantId ? rw.cur.prior : undefined;
      return {
        covering: (prefetch > 0 ? 0 : coveringMs) + (prior?.covering ?? 0),
        warmReplay: Math.round(extraMs.warmReplay + (prior?.warmReplay ?? 0)),
        reproduce: Math.round(extraMs.reproduce + (prior?.reproduce ?? 0)),
        confirm: Math.round(extraMs.confirm + (prior?.confirm ?? 0)),
        prefetch,
      };
    };
    const chargedWalls = new Set<string>(); // R963: the calls whose wall is already charged (rows with no own time)
    // Whether any instrumented guard fired during this mutant's runs — see
    // `MutantOutcome.guardObserved`. Left undefined on a backend that never attests.
    let guardObserved: boolean | undefined;
    // GH-24: per-test reach, folded into `guardReached`/`reachedBy` after the loop.
    const reachedBy: string[] = [];
    let reachAnswered = false;
    let reachUnanswered = false;
    // mutant_row_id isn't known until recordMutant() runs below (the
    // verdict — and thus the recordMutant call — only lands AFTER this
    // loop finishes), so buffer this mutant's test-result rows here and
    // flush them once record() returns the row id.
    const testResultBuffer: Array<{
      mutantCode: string | null;
      ref: TestMethodRef;
      outcome: TestVerdict["outcome"];
      durationMs: number;
      /** PR-589 (R1293): wall clock when the call that gave this row returned. */
      endWallMs?: number;
      ownDurationMs?: number;
      failureMessage: string | undefined;
      opKind?: "single" | "many";
      sessionId?: number;
      /** PR-247: the call the row came from; `ownTimeCharge` charges a row with no own time its call's wall once. */
      callId?: string;
    }> = [];
    let transportErrorRef: TestMethodRef | undefined;
    // R688: the test codeunits whose discovery this mutant blanked, confirmed with no mutant active
    // (per mutant, never shared), the found-0 tests in order, and an abort to throw after recording.
    const skip = new Set<number>();
    const discoveryFailed: TestMethodRef[] = [];
    let abortAfterRecord: string | undefined;
    // R197: tests that already killed in this procedure first, then the narrowest, then the
    // fastest. A cost heuristic only; see test-order.ts for the measurement behind it.
    const ordered =
      rw.cur?.order ??
      orderCoveringTests(
        covering,
        m,
        args.killLedgerOff === true ? newKillLedger() : args.killLedger, // PR-472
        args.memberCountsByTest,
      );
    // R586 (F5): a backend that runs a whole test codeunit per call learns every covering ref's
    // budget up front, so one call can be sent the largest of them.
    args.backend.useCoveringBudgets?.(
      m.mutantId,
      ordered.map((ref) => ({ ref, budgetMs: budgetOf(ref).ms })),
    );
    // PR-606: the planned calls for the FULL ordered S (frozen baseline durations), then, in shadow, the warm replay of
    // that sequence, unmutated, before the mutant's first covering call. The walk follows the plan until it leaves it.
    let plan: PlanState | undefined;
    let pruneMethods: { key: string; baselineMs: number; budgetMs: number }[] = [];
    let pruneWarm: { warm: WarmOutcome; key: string | undefined; ms: number } | undefined;
    const pruneSteps: WalkStep[] = [];
    if (args.prune !== undefined) {
      pruneMethods = ordered.map((ref) => ({
        key: pruneTestKey(ref),
        baselineMs: args.baselineDuration.get(testKeyOf(ref)) ?? args.fallbackTimeoutMs,
        budgetMs: budgetOf(ref).ms,
      }));
      plan = { calls: planCalls(pruneMethods, PRUNE_PLAN), next: 0, offPlan: undefined };
      const shadowM = shadowMutantOf(m, args.coverageAttribution.get(m.mutantId));
      if (
        args.prune.settings.mode === "shadow" &&
        ineligibleBecause(shadowM).length === 0 &&
        m.bcReachLine !== null &&
        m.bcReachLine !== undefined
      ) {
        pruneWarm = await pruneReplay({
          prune: args.prune,
          fenced: fencedReplayBackend({
            backend: args.backend,
            safety: args.safety,
            leaseSession,
            emit: args.emit,
            resyncOpSeq,
            m,
            controlVersion: args.prune.controlVersion,
            quarantineStore: args.quarantineStore,
            resourceKey: args.resourceKey,
            nowIso: args.nowIso,
            stopHungSessions: args.stopHungSessions,
            stop: () => budgetCutsWalk(args.timeBudget),
          }),
          safety: args.safety,
          store: args.store,
          runId: args.runId,
          refs: ordered,
          methods: pruneMethods,
        });
        // The replay ran with no mutant active: activate this one again before its first covering call.
        await activateOnce(args.backend, args.safety, m.mutantId);
      }
    }
    // R198: every method a call REPORTED as run with a mapped pass/fail result. A survivor stands
    // only if this equals the covering set (checked after the loop): a chunking bug that skipped a
    // test must not manufacture a survivor. On the sequential path it is trivially complete.
    const attempted = new Set<string>();
    const ranRefs: TestMethodRef[] = []; // R926: the covering tests that ran, in run order
    // PR-570 (R1285): the passes' `readerNote`s (v3), written into the row's note only if it SURVIVES.
    const readerNotes: string[] = [];
    // PR-51 (R1057): a timeout step is HELD, not scored, and the walk goes on. A later test that
    // fails, confirmed and reproduced, makes the mutant `killed`; otherwise the held step is replayed
    // through the timeout path below, unchanged, with the mutant-level fields as they were when it
    // was held. So the class does not depend on which covering test is met first.
    // Addendum 1: a later timeout keeps its step too (`noted`, in walk order). When the held one's
    // reproduction fails, the next is replayed the same way, as R577's I4 walk did before.
    // `cut` is the backend's per-mutant cut state when the step was met (v3 only).
    type HeldTimeout = {
      readonly step: CoveringStep;
      readonly cut: unknown;
      readonly snap: {
        readonly verdict: SessionVerdict;
        readonly cause: MutantErrorCause | undefined;
        readonly failureNote: string | undefined;
        readonly permissionRefusedTest: string | undefined;
        readonly runnerDisagreement: string | undefined;
        readonly runnerDisagreementTest: string | undefined;
        readonly notReproduced: KillErrorDecision | undefined;
        readonly refusedPending: string | undefined;
        readonly transportErrorRef: TestMethodRef | undefined;
        readonly abortAfterRecord: string | undefined;
      };
    };
    let held: HeldTimeout | undefined;
    const noted: HeldTimeout[] = [];
    const afterHeld: string[] = []; // the tests a later step answered, names only
    let replayStep: CoveringStep | undefined;
    let replaying = false;
    let walkClosed = false;
    let heldNote: string | undefined;
    // PR-108 (R1057's cap, addendum 2): the 3rd non-replay hang ENDS the walk as a natural end does.
    // Moves it can cause (a lost kill, never a false one): killed -> timeout-killed or error,
    // timeout-killed -> error (only a later hang reproduces), a terminal answer past the cap not
    // reached. Every capped walk is noted on its `failureNote` and warned by name below.
    let hangs = 0; // non-replay timeouts met so far
    let capRef: TestMethodRef | undefined; // the 3rd hang's ref: set only on a capped walk
    // PR-108 (R1014): the CLOCK budget (or a signal, never a memory stop, nor PR-250's churn stop unless a
    // signal came too) ran out between two covering steps. The mutant is dropped unrecorded; see the exit
    // right after the `for await`.
    let budgetCut = false;
    const clockSpent = (): boolean => budgetCutsWalk(args.timeBudget);
    // PR-81 (R1066): the mutant-level fields now; one copy per step start and one per held error.
    type WalkSnap = HeldTimeout["snap"];
    const snapNow = (): WalkSnap => ({
      verdict,
      cause,
      failureNote,
      permissionRefusedTest,
      runnerDisagreement,
      runnerDisagreementTest,
      notReproduced,
      refusedPending,
      transportErrorRef,
      abortAfterRecord,
    });
    const restoreWalk = (s: WalkSnap): void => {
      verdict = s.verdict;
      cause = s.cause;
      failureNote = s.failureNote;
      permissionRefusedTest = s.permissionRefusedTest;
      runnerDisagreement = s.runnerDisagreement;
      runnerDisagreementTest = s.runnerDisagreementTest;
      notReproduced = s.notReproduced;
      refusedPending = s.refusedPending;
      transportErrorRef = s.transportErrorRef;
      abortAfterRecord = s.abortAfterRecord;
    };
    // The FIRST non-terminal error met (its own fields and its test); later ones are only named.
    let heldErr: { readonly test: string; readonly snap: WalkSnap } | undefined;
    const notedErr: string[] = [];
    const afterErr: string[] = []; // the tests a later step answered, names only
    // PR-341: held errors met BEFORE the kept one, when a later withheld-eligible error replaced them (names only).
    const earlierErr: string[] = [];
    let stepSnap: WalkSnap = snapNow();
    let stepDeactivated = false; // this step ran a confirm and left the mutant NOT active
    let stepTerminal = false; // this step's cold confirm did not FAIL: its `unstable` is not holdable
    let needsReactivate = false; // a held confirm left the mutant inactive; `feed` re-activates it
    let stepRef: TestMethodRef | undefined;
    let heldRounds = 0;
    let errNoted = false; // the held error is already named in the note
    let errNote: string | undefined;
    // PR-538 (R1273): tests whose warm replay showed a batch-only failure, queued to run once more alone (a single
    // call, a fresh session) before the next batched chunk; `aloneRechecked` names each one queued, for the row's mark.
    const aloneQueue: TestMethodRef[] = [];
    const aloneRechecked: string[] = [];
    const walkerArgs = {
      backend: args.backend,
      safety: args.safety,
      ordered,
      budgetOf,
      leaseSession,
      emit: args.emit,
      resyncOpSeq,
      group: args.groupRuns,
      mutantId: m.mutantId,
      skip,
      ...(plan !== undefined ? { plan } : {}),
      beforeRun: async () => {
        if (!needsReactivate) return;
        needsReactivate = false;
        await activateOnce(args.backend, args.safety, m.mutantId);
      },
    };
    const walker = coveringRuns(walkerArgs);
    const feed = async function* (): AsyncGenerator<CoveringStep, void, undefined> {
      if (replayStep !== undefined) {
        const again = replayStep;
        replayStep = undefined;
        yield again;
        return;
      }
      while (!walkClosed) {
        if (!replaying && clockSpent()) {
          budgetCut = true;
          return;
        }
        // PR-538: a queued alone re-run goes first, so the test is decided at its own place in the order.
        const alone = aloneQueue.shift();
        if (alone !== undefined) {
          await walkerArgs.beforeRun();
          yield await singleStep(walkerArgs, alone, budgetOf(alone));
          continue;
        }
        // PR-81 (L1): the re-activation is sent by `beforeRun`, inside this pull, so it comes after
        // the clock check above and only when a covering test is really about to run.
        const next = await walker.next();
        if (next.done === true) return;
        yield next.value;
      }
    };
    for (;;) {
      for await (const step of feed()) {
        // Layer 5C-B2: `runFenced` (or R198's `runFencedMany`), not `runOnce` — a lost ack that
        // reconciliation PROVES completed earns one fresh attempt, and `v` is then that attempt's
        // verdict. Only the final verdict is buffered/attested/classified below, exactly as
        // `runOnce`'s own pre-dispatch-rejected retry already behaves. `budget` is the per-TEST
        // budget the operator-facing notes quote; `groupBudgetMs` is what a refused retry is
        // classified against (a chunk legitimately runs for minutes).
        const {
          ref,
          verdict: v,
          lostAck,
          retried,
          retryAfter,
          original,
          testBudgetMs: budget,
          groupBudgetMs,
        } = step;
        // PR-81: this step's start state, so a held error leaves none of its fields on a later kill.
        stepSnap = snapNow();
        stepDeactivated = false;
        stepTerminal = false;
        stepRef = ref;
        // PR-51: the replay of the held step was counted when it was first met.
        if (!replaying) {
          if (held !== undefined) afterHeld.push(qualifiedTestName(ref));
          if (heldErr !== undefined) afterErr.push(qualifiedTestName(ref));
          testResultBuffer.push({
            mutantCode: m.mutantId,
            ref,
            outcome: v.outcome,
            durationMs: v.durationMs,
            endWallMs: Date.now(), // PR-589: when the call returned (the suspend log's window)
            ...(v.measuredDurationMs !== undefined ? { ownDurationMs: v.measuredDurationMs } : {}),
            failureMessage: v.failureMessage,
            opKind: step.opKind,
            ...(v.sessionId !== undefined ? { sessionId: v.sessionId } : {}),
            ...(v.callId !== undefined ? { callId: v.callId } : {}),
          });
          if (v.outcome === "pass" || v.outcome === "fail") {
            attempted.add(testKeyOf(ref));
            ranRefs.push(ref);
          }
          if (plan !== undefined)
            pruneSteps.push({
              test: pruneTestKey(ref),
              planCall: step.planCall,
              sessionId: v.sessionId,
              retried,
              ownMs: v.measuredDurationMs,
              callElapsedMs: step.callElapsedMs,
              reachedActive: v.reachedActive,
            });
          if (
            v.outcome === "pass" &&
            v.readerNote !== undefined &&
            !readerNotes.includes(v.readerNote)
          )
            readerNotes.push(v.readerNote);
          // R934: the test's own time where the backend measured it. On al-runner `durationMs` is the whole
          // call's (the whole request on serve), so summing it per covering test multiplied it. A row with
          // no own figure is charged its call's wall ONCE per call, not once per row (R963).
          spent += ownTimeCharge(v, chargedWalls);
        }
        // R688: a chunk refused whole for a found-0; the generator runs its methods singly next.
        if (step.discoveryRefused === true) continue;
        // Layer 5C-A Task 8, Task 10 (design §G): this covering run went through the coverage:
        // "none" transport path (the only path that ever attests) — feed the artifact's ledger.
        if (!replaying) {
          feedAttestation(args.attestation, v.attestation);
          // Per-mutant, not just per-artifact: OR-ed across this mutant's covering runs so a survivor
          // can say whether any guarded code ran at all. `undefined` stays `undefined` on a backend
          // that cannot attest — see `MutantOutcome.guardObserved`.
          if (v.attestation !== undefined) {
            guardObserved = (guardObserved ?? false) || v.attestation.observedAny;
          }
          // GH-24: per-test reach. Unmeasured, never false: a run without an answer (timeout, a
          // stopped 408, transport error, in-flight, al-runner) leaves the mutant unmeasured unless
          // another run reached. Only statement-grain mutants are ever decided (after the loop).
          if (v.reachedActive === undefined) reachUnanswered = true;
          else {
            reachAnswered = true;
            if (v.reachedActive) reachedBy.push(qualifiedTestName(ref));
          }
        }
        // R534 (D1b): al-runner proved it stopped this row at its timeout, in wording LethAL does not
        // know. Scored `runner-test-error` below; said once per session, so a moved wording is loud.
        if (v.timeoutWordingUnknown === true && args.sessionReuse.wordingWarned !== true) {
          args.sessionReuse.wordingWarned = true;
          args.emit({
            type: "warning",
            code: "alrunner-timeout-wording-unrecognised",
            message: `[lethal] alrunner-timeout-wording-unrecognised: al-runner stopped ${ref.method} (mutant ${m.mutantId}) at its timeout but the row's message is neither known timeout wording (${v.failureMessage ?? "no message"}); such hangs are scored runner-test-error, not timeout-killed, until RUNNER_TIMEOUT_MESSAGE / RUNNER_ONRUN_TIMEOUT_MESSAGE learn it (R534)`,
          });
        }
        // R577: the reproduction, after a kill's confirmation passed; `undefined` with the rule off,
        // which leaves every kill site exactly as it was.
        // PR-51 (F1), PR-55 (R1067): a fail or timeout the backend measured ALONE is confirmed and
        // reproduced alone too, whatever the isolation; no kill pair is sent for it.
        const aloneKill =
          (v.outcome === "fail" || v.outcome === "timeout") && v.selection === "alone";
        if (aloneKill && step.groupPosition > 1) {
          throw new Error(
            `covering loop: mutant ${m.mutantId}'s ${ref.method} is marked alone at group position ${step.groupPosition} — caller-contract violation (an alone request runs one test, so its position is 1) (PR-55)`,
          );
        }
        const reproduce = async (): Promise<ReproDecision | undefined> => {
          if (args.backend.killsMustReproduce !== true) return undefined;
          const r = await timedAs("reproduce", () =>
            reproduceKill({
              args,
              m,
              step,
              leaseSession,
              resyncOpSeq,
              testResultBuffer,
              ...(aloneKill ? { alone: true as const } : {}),
            }),
          );
          stepDeactivated = false; // reproduceKill re-activates the mutant first
          return r;
        };
        // R577: a kill that did not reproduce. `true`: the covering loop goes on (I4).
        const notKilled = (r: KillErrorDecision): boolean => {
          if (r.cause === "kill-not-reproduced") {
            notReproduced ??= r;
            return true;
          }
          verdict = "error";
          cause = r.cause;
          failureNote = r.failureNote;
          if (r.transportError) transportErrorRef = ref;
          return false;
        };
        // PR-600 (R1301): a warm kill whose replay or reproduction stopped at the server's headroom cap confirmed
        // nothing either way. Its killer goes to PR-538's alone re-run next, where the position-1 path decides it
        // (a cold, unmutated alone confirm, then an alone reproduction). The capped ending is held like R577's
        // `kill-not-reproduced`: if no test kills the mutant after it, the mutant is that error, never `survived`.
        // `true`: the covering loop goes on. Fail kills only: the op stopped at the failure, as PR-538 relies on.
        // After a capped reproduction the mutant is still active and no pair is pending, so the drop and the
        // re-activation cost one spare activate there; kept on purpose, so both paths share one helper.
        const queueCappedAlone = (d: {
          readonly capped?: true;
          readonly cause: MutantErrorCause | undefined;
          readonly failureNote: string;
        }): boolean => {
          if (d.capped !== true || replaying || aloneRechecked.includes(qualifiedTestName(ref)))
            return false;
          aloneQueue.push(ref);
          aloneRechecked.push(qualifiedTestName(ref));
          args.backend.dropPendingPair?.(m.mutantId);
          needsReactivate = true;
          notReproduced ??= {
            kind: "error",
            cause: d.cause,
            failureNote: `${d.failureNote}; ${CAPPED_ALONE_NOTE}`,
            transportError: false,
          };
          return true;
        };
        // R639: v3's refusal that follows a timeout in the same call is a cascade of that stop. The
        // next covering test's row is one it would get were it first in the order, so the loop goes
        // on; the refusal stays pending and ends the mutant as an error if nothing else decides it.
        // Here and not in `classifyNonVerdictStep`: a refused row in a CONFIRM (which shares it) must
        // still end the mutant. PR-81: a `runner-refused` in a kill's REPRODUCTION no longer ends it
        // either: it is in N, so the walk holds it and goes on (spec, section N).
        if (step.cause === "runner-refused" && v.refusedAfterStop !== undefined) {
          refusedPending ??= v.failureMessage ?? `${step.cause} running ${ref.method}`;
          continue;
        }
        // R206: every non-verdict ending (a lease answer, a lost ack, a group cause, our own
        // deadline, a transport error) is classified by `classifyNonVerdictStep`, the same branches
        // the warm confirmation's replay is classified by. `null` means a real outcome, decided below.
        const nonVerdict = await classifyNonVerdictStep(step, {
          m,
          leaseSession,
          safety: args.safety,
          quarantineStore: args.quarantineStore,
          resourceKey: args.resourceKey,
          nowIso: args.nowIso,
          ...(args.stopHungSessions !== undefined
            ? { stopHungSessions: args.stopHungSessions }
            : {}),
        });
        if (nonVerdict !== null) {
          // R688: BC's suite discovery listed no methods for this test under the mutant. Confirm it
          // with no mutant active; a pass makes it a non-run of that codeunit, and the loop goes on.
          if (
            step.opKind === "single" &&
            nonVerdict.transportError &&
            nonVerdict.cause === undefined &&
            step.cause === undefined &&
            v.operation === undefined &&
            isRunMutantFoundNone(v.failureMessage)
          ) {
            stepDeactivated = true;
            const d = await timedAs("confirm", () =>
              confirmFoundNone({
                args,
                m,
                step,
                leaseSession,
                resyncOpSeq,
                testResultBuffer,
              }),
            );
            if (d.kind === "confirmed") {
              skip.add(ref.codeunitId);
              discoveryFailed.push(ref);
              // MANDATORY, as in `reproduceKill`: the confirm cleared the activation.
              await activateOnce(args.backend, args.safety, m.mutantId);
              continue;
            }
            verdict = "error";
            if (d.kind === "abort") {
              failureNote = d.message;
              abortAfterRecord = d.message;
            } else {
              cause = d.cause;
              failureNote = d.failureNote;
              if (d.transportError) transportErrorRef = ref;
            }
            break;
          }
          verdict = "error";
          failureNote = nonVerdict.failureNote;
          cause = nonVerdict.cause;
          if (nonVerdict.transportError) transportErrorRef = ref;
          break;
        }
        // R206 §2.1, the session guard: the server's own per-session count of test methods run
        // BEFORE this call. Anything but 0 means the platform handed this call a session another
        // call had run tests in, so the state at the call's start was that call's, possibly another
        // mutant's. A failure or a timeout measured there is not attributable: an error, never a
        // kill. A pass stands (a reused session can hide a kill, never manufacture one). A 408
        // carries no keys, so a `timeout` is not asserted here; a warm one is, through its replay.
        const reused = sessionWasReused(v);
        if (reused && !args.sessionReuse.warned) {
          args.sessionReuse.warned = true;
          args.emit({
            type: "warning",
            code: "session-reuse-observed",
            message: `[lethal] session-reuse-observed: the server reported ${v.testRunsBefore} test method(s) had already run in session ${v.sessionId ?? "?"} before the call for ${ref.method} (mutant ${m.mutantId}) started — this environment hands LethAL sessions other calls have used; a failure or timeout measured in such a session is recorded as \`session-reused\`, never as a kill (R206)`,
          });
        }
        // R517 (M-a): al-runner enforced a stop other than the --test-timeout it was started with
        // (a build that ignores the flag). The confirm already judges against the reported one.
        const configuredStop = args.backend.inRunStopMs;
        if (
          v.reportedStopMs !== undefined &&
          configuredStop !== undefined &&
          v.reportedStopMs !== configuredStop &&
          args.sessionReuse.stopWarned !== true
        ) {
          args.sessionReuse.stopWarned = true;
          args.emit({
            type: "warning",
            code: "alrunner-stop-mismatch",
            message: `[lethal] alrunner-stop-mismatch: al-runner reported a ${v.reportedStopMs / 1000}s stop although it was started with --test-timeout ${configuredStop / 1000} (${ref.method}, mutant ${m.mutantId}); a timeout is judged against the stop it reported (R517)`,
          });
        }
        if (reused && v.outcome !== "pass") {
          verdict = "error";
          cause = "session-reused";
          failureNote = `session-reused running ${ref.method}: the server reported ${v.testRunsBefore} test method(s) had already run in session ${v.sessionId ?? "?"} before this call started, so its state was another call's; a ${v.outcome} measured there is not attributable to this mutant (R206)`;
          break;
        }
        if (v.outcome === "timeout" && !replaying) {
          // PR-51: hold the first timeout; a later one is only noted (confirmed and scored only if
          // every timeout before it fails to reproduce).
          const entry: HeldTimeout = {
            step,
            cut: args.backend.cutState?.(m.mutantId),
            snap: snapNow(),
          };
          if (held === undefined) held = entry;
          else noted.push(entry);
          hangs += 1;
          // The 3rd hang ENDS the walk as a natural end does: nothing more is fed, and the after-walk
          // code below replays the held step (then the noted ones) unchanged.
          if (hangs === WALK_HANG_CAP) {
            capRef = ref;
            walkClosed = true;
          }
          continue;
        }
        if (v.outcome === "timeout") {
          if (step.groupPosition > 1) {
            stepDeactivated = true;
            const warm = await timedAs("warmReplay", () =>
              confirmWarm({
                args,
                m,
                step,
                leaseSession,
                resyncOpSeq,
                testResultBuffer,
                ...(args.warmReplayCache !== undefined ? { cache: args.warmReplayCache } : {}),
              }),
            );
            if (warm.kind === "confirmed") {
              // PR-43: always reproduced here; the warm replay has no unmutated confirm of this
              // test's own time, so the v3-cpu-stop skip (cold site below) cannot apply.
              const repro = await reproduce();
              if (repro?.kind === "error") {
                if (notKilled(repro)) continue;
                break;
              }
              reproduction = repro?.reproduction;
              stopEvidence = weakerStopEvidence(v.stopEvidence, repro?.stopEvidence);
              verdict = "timeout-killed";
              killingTest = ref.method;
              killingTestRef = ref;
              killingTestFailure = v.failureMessage;
              killPosition = warm.killPosition;
              if (rw.cur === undefined) recordKill(args.killLedger, m, ref);
            } else {
              verdict = "error";
              cause = warm.cause;
              failureNote = warm.failureNote;
              if (warm.permissionRefusedTest !== undefined)
                permissionRefusedTest = warm.permissionRefusedTest;
              if (warm.transportError) transportErrorRef = ref;
            }
            break;
          }
          // R516: every position-1 timeout, fresh batch or reused (R514), falls through to the
          // unmutated confirm below, on this worker's own backend, instead of being scored here.
        }
        if (v.outcome === "fail" && step.groupPosition > 1) {
          // R206 §2.2: a kill at group position k > 1 was measured WARM. Confirm it by replaying
          // methods 1..k of the SAME call unmutated, in another fresh session.
          stepDeactivated = true;
          const warm = await timedAs("warmReplay", () =>
            confirmWarm({
              args,
              m,
              step,
              leaseSession,
              resyncOpSeq,
              testResultBuffer,
              ...(args.warmReplayCache !== undefined ? { cache: args.warmReplayCache } : {}),
            }),
          );
          if (warm.kind === "confirmed") {
            const repro = await reproduce();
            if (repro?.kind === "error") {
              if (queueCappedAlone(repro) || notKilled(repro)) continue;
              break;
            }
            reproduction = repro?.reproduction;
            verdict = "killed";
            killingTest = ref.method;
            killingTestRef = ref;
            // R86: the MUTATED run's text, never the replay's (which passed).
            killingTestFailure = v.failureMessage;
            killPosition = warm.killPosition;
            if (rw.cur === undefined) recordKill(args.killLedger, m, ref);
          } else if (
            warm.cause === "unstable" &&
            !replaying &&
            !aloneRechecked.includes(qualifiedTestName(ref))
          ) {
            // PR-538 (R1273): the killer fails unmutated only in the batched replay, so the failure may be state an
            // earlier method of the op left in the shared session. Run it once more alone, under the mutant, next;
            // the position-1 path decides it (its cold confirm is the alone baseline). The confirm left the mutant
            // inactive, so the alone step re-activates it first, after dropping any pending pair as the held path
            // does. "Next" is before the walker's next step, which is the next batched call: the op stopped at
            // this failure, so nothing of it is left behind the alone step.
            aloneQueue.push(ref);
            aloneRechecked.push(qualifiedTestName(ref));
            args.backend.dropPendingPair?.(m.mutantId);
            needsReactivate = true;
            continue;
          } else if (queueCappedAlone(warm)) {
            continue;
          } else {
            verdict = "error";
            cause = warm.cause;
            failureNote = warm.failureNote;
            if (warm.permissionRefusedTest !== undefined)
              permissionRefusedTest = warm.permissionRefusedTest;
            if (warm.transportError) transportErrorRef = ref;
          }
          break;
        }
        // The cold kill confirmation: a `fail` at position 1, and (R514, R516) every position-1
        // `timeout`, the only timeout that reaches here.
        if (v.outcome === "fail" || v.outcome === "timeout") {
          const timedOut = v.outcome === "timeout";
          // R514: a timeout's confirm runs at the baseline's deadline when that is longer, and judges
          // the duration against the budget the timed-out run was SENT (`budget`, R516 M2) with R53's
          // 2x margin. With the default floor (above the baseline deadline) it runs at the budget.
          // R658: an unmutated run has the stop on bcdev, so a confirm slower than that is stopped:
          // BC's 408 gives `confirm-stopped`, a stop with no 408 a strand; never a kill.
          const confirmMs = timedOut ? Math.max(budget, args.fallbackTimeoutMs) : budget;
          // R653: a fail kill's confirm and its R577 reproduction may travel as ONE request (al-runner
          // v3 serve-entries, confirm first); the two reads below are unchanged.
          if (
            !timedOut &&
            !aloneKill &&
            args.backend.killsMustReproduce === true &&
            args.backend.sendKillPair !== undefined
          ) {
            args.safety.assertSafe(`sendKillPair(${m.mutantId})`);
            // PR-599 (review 2): the pair request runs the unmutated confirm and the reproduction at once; the reads
            // after it are near 0 ms, so its wall is charged here, as the confirm's.
            const sendKillPair = args.backend.sendKillPair.bind(args.backend);
            await timedAs("confirm", () => sendKillPair(m.mutantId, ref));
          }
          if (aloneKill) {
            // PR-55: one event per alone confirm, so a measured diff can attribute a moved verdict.
            args.emit({
              type: "warning",
              code: "alone-confirm",
              message: `[lethal] alone-confirm: ${ref.method} (mutant ${m.mutantId}) was measured alone under the mutant (${v.outcome}); its unmutated confirm and its reproduction run alone too, and no kill pair is sent (R1067)`,
            });
          }
          stepDeactivated = true;
          // Layer 5C-B2: `runFenced` here too — the confirm rerun earns the same single fresh
          // attempt after a proven-complete lost ack, so an intermittent unreadable answer during
          // confirmation costs a kill verdict no more than it costs a covering run's.
          // PR-599: timed with its activation, as the cold confirm's cost (R516).
          const {
            verdict: confirmRaw,
            lostAck: confirmLostAck,
            retried: confirmRetried,
            retryAfter: confirmRetryAfter,
            original: confirmOriginal,
          } = await timedAs("confirm", async () => {
            await activateOnce(args.backend, args.safety, null);
            return runFenced(
              args.backend,
              args.safety,
              ref,
              {
                coverage: "none",
                timeoutMs: confirmMs,
                ...(aloneKill ? { alone: true as const } : {}),
              },
              leaseSession,
              args.emit,
              resyncOpSeq,
            );
          });
          // R658 (D6): our stop's `op-stopped` and `stopped-after-completion` on the confirm are the
          // timeout they are, so they reach `confirm-stopped` below, never a lease branch.
          const confirm = ownStopAsTimeout(confirmRaw);
          const confirmRefusal =
            classifyLeaseVerdict(confirm) === "lost" &&
            confirmRetryAfter === "not-started" &&
            confirmOriginal !== undefined &&
            leaseSession !== undefined
              ? await leaseSession.classifyRetryRefusal(confirmOriginal, confirmMs)
              : "genuine";
          testResultBuffer.push({
            mutantCode: null,
            ref,
            outcome: confirm.outcome,
            durationMs: confirm.durationMs,
            ...(confirm.measuredDurationMs !== undefined
              ? { ownDurationMs: confirm.measuredDurationMs }
              : {}),
            failureMessage: confirm.failureMessage,
            ...(confirm.sessionId !== undefined ? { sessionId: confirm.sessionId } : {}),
          });
          // Layer 5C-A Task 8, Task 10 (design §G): the kill-confirmation rerun is a
          // null-activation run that ALSO goes through the coverage:"none" transport path (see
          // the covering-run feed above) — it attests too, so it must feed the same ledger.
          feedAttestation(args.attestation, confirm.attestation);
          const confirmLease = classifyLeaseVerdict(confirm);
          if (confirmLease !== "none") {
            // Same design §5/§6 split as the covering run above, applied to the confirmation rerun:
            // a genuine loss latches `lease-lost` (no durable quarantine — the container is fine);
            // an op-in-flight duplicate is polled out, never re-dispatched, and never latched.
            const detail = `confirming ${ref.method} (mutant ${m.mutantId}): ${confirm.failureMessage ?? "RunMutant lease-invalid"}`;
            verdict = "error";
            if (confirmLease === "lost" && confirmRefusal !== "genuine") {
              // R194 (second half), rule 2c on the confirmation rerun: the late original ran the
              // baseline confirmation and its answer was lost, or it is stuck. The kill stays
              // unconfirmed either way; only the second is a strand.
              if (confirmRefusal === "original-stuck") {
                failureNote = `${STRANDED_NOTE_PREFIX}confirming ${ref.method}: the first confirmation attempt was reconciled as never claimed and retried, but the abandoned original arrived late and is still executing after the budget (R194)`;
                cause = "stranded";
                await quarantineInFlight({
                  safety: args.safety,
                  quarantineStore: args.quarantineStore,
                  resourceKey: args.resourceKey,
                  nowIso: args.nowIso,
                  detail: `late original still executing after a never-claimed reconciliation and retry, confirming ${ref.method} (mutant ${m.mutantId})`,
                });
              } else {
                failureNote = `lost ack confirming ${ref.method}: the first confirmation attempt was reconciled as never claimed and retried, but the abandoned original arrived late and completed — the retry was refused as it should be, the original's answer went to a closed socket, so the kill could not be confirmed; the lease was NOT lost (R194)`;
                cause = "result-lost";
              }
            } else if (confirmLease === "lost") {
              noteLeaseLostOrThrow(leaseSession, detail);
              failureNote = `lease-lost while ${detail} — the kill could not be confirmed under a provable lease`;
            } else if (confirmLease === "op-stopped") {
              // R203 on the confirmation rerun. Since R658 the confirm has the stop, and
              // `ownStopAsTimeout` maps our own `op-stopped` (it carries a `stopState`) to
              // `confirm-stopped`; this is left for an `op-stopped` with no stop state recorded.
              failureNote = `op-stopped while ${detail} — the fence refused to record the confirmation because our own stop had tombstoned its op; the kill could not be confirmed and the lease was NOT lost (R203)`;
              cause = "op-stopped";
            } else {
              const cleared = (await leaseSession?.pollUntilOpClears()) ?? false;
              // R122(a), confirmation-side twin of the covering-run branch above — same reasoning,
              // and the `STRANDED_NOTE_PREFIX` must ride on the same condition as the cause so
              // `--resume` and `explain` cannot disagree about which mutants are stranded.
              failureNote = `${cleared ? "" : STRANDED_NOTE_PREFIX}op-in-flight while ${detail} — polled instead of re-dispatched (design §5); the operation ${cleared ? "cleared, but its result was not returned" : "never cleared"}`;
              if (!cleared) {
                cause = "stranded";
                await quarantineInFlight({
                  safety: args.safety,
                  quarantineStore: args.quarantineStore,
                  resourceKey: args.resourceKey,
                  nowIso: args.nowIso,
                  detail: `operation never cleared after an op-in-flight refusal confirming ${ref.method} (mutant ${m.mutantId})`,
                });
              }
            }
          } else if (confirm.operation !== undefined && requiresUnsafeLatch(confirm.operation)) {
            // Layer 5C-B2 (design §5): `runFenced` already reconciled this answer and, when the op
            // was proven complete, already spent its one fresh attempt. The kill is unconfirmable
            // either way (`error`, never `killed`); what differs is whether the tier is condemned.
            // The post-loop `safety.isUnsafe` check (below) stops scheduling only if it is.
            verdict = "error";
            // Covers `runFenced`'s `stop-outcome-unconfirmed` (that cause is only ever set on such a
            // verdict) and an unresolved reconcile after a stop, which gets the tombstone sentence.
            if (confirm.operation === "in-flight-unknown" && !stopIsRetrySafe(confirm.stopState)) {
              // R658 (I1, D4): our stop was sent, not refused, and BC never sent its 408. A
              // `completed` reconciliation then proves nothing, because our own stop writes that
              // tombstone while the AL session may still run. Before `result-lost`, never after it.
              await quarantineInFlight({
                safety: args.safety,
                quarantineStore: args.quarantineStore,
                resourceKey: args.resourceKey,
                nowIso: args.nowIso,
                detail: `confirm stopped without BC's 408, confirming ${ref.method} (mutant ${m.mutantId})${confirm.failureMessage !== undefined ? `: ${confirm.failureMessage}` : ""}${tombstoneSentence(confirm.stopState)}`,
              });
              failureNote = `${STRANDED_NOTE_PREFIX}${ref.method} confirm ran past its ${confirmMs} ms budget and LethAL stopped it, but BC never sent its 408, so the session may still run on the server — container may be stranded (R658)`;
              cause = "stranded";
            } else if (confirmLostAck === "completed") {
              failureNote = `lost ack confirming ${ref.method}: RunMutant's response was unreadable${confirm.failureMessage !== undefined ? ` (${confirm.failureMessage})` : ""}, but GetOperationStatus confirms the operation COMPLETED server-side — the confirmation was retried once and that attempt was unreadable too, so the kill could not be confirmed; the container is not stranded (design §5)`;
              // R122(b), confirmation-side twin — the op provably finished, only its answer was lost.
              cause = "result-lost";
            } else {
              await quarantineInFlight({
                safety: args.safety,
                quarantineStore: args.quarantineStore,
                resourceKey: args.resourceKey,
                nowIso: args.nowIso,
                detail: `test in-flight-unknown confirming ${ref.method} (mutant ${m.mutantId})${confirmRetried ? " — a first, proven-complete attempt had already been retried once" : ""}${confirm.failureMessage !== undefined ? `: ${confirm.failureMessage}` : ""}`,
              });
              failureNote = `${STRANDED_NOTE_PREFIX}${ref.method} confirm returned no readable result and its operation could not be confirmed complete — container may be stranded`;
              // R114, the confirmation-side twin of the covering-run strand above — same reasoning,
              // and it must be set here too or the two `STRANDED_NOTE_PREFIX` sites would disagree
              // about whether a strand has a cause.
              cause = "stranded";
            }
          } else if (confirm.workDateRefusal !== undefined) {
            // R1131: the confirmation started on another WorkDate than the batch's baseline (or the batch
            // had already moved). Its pass or fail says nothing about the killer: `error`, never `unstable`.
            verdict = "error";
            cause = confirm.workDateRefusal;
            failureNote = `${confirm.failureMessage ?? "workdate-changed"} (confirming ${ref.method}; the kill is unconfirmed)`;
          } else if (sessionWasReused(confirm)) {
            // R206 §2.1: the confirmation ran in a session another call had run tests in, so it
            // did not measure the killer cold. Not a kill.
            verdict = "error";
            cause = "session-reused";
            failureNote = `session-reused confirming ${ref.method}: the server reported ${confirm.testRunsBefore} test method(s) had already run in session ${confirm.sessionId ?? "?"} before the confirmation started, so the killer was not re-run cold; the kill is unconfirmed (R206)`;
          } else if (confirm.outcome === "pass") {
            // R515: a passing timeout confirm measured the test on this worker's backend today;
            // later mutants of this call are budgeted from it. Recorded BEFORE the judgement below,
            // which must therefore read the budget the timed-out run was SENT (`budget`), never a
            // recomputed one (R516 M2): recomputed now, it would already include this measurement.
            // R963: stays the call's WALL (compile included, which the budget is checked against).
            // It runs only where `inRunStopIsBudget` (bcdev, v3 one-shot: a confirm is one test's
            // call); on serve-entries, where a batched wall could be shared, `noteMeasured` returns.
            // PR-55: not for an alone confirm; its wall is a one-test request's, not the codeunit call's.
            if (timedOut && !aloneKill) noteMeasured(ref, confirm.durationMs, m.mutantId);
            // R517: the stop the run really enforced. al-runner reports it on its timeout row;
            // `--server` (which declares `inRunStopMs`) must, or the timeout stays unconfirmed.
            // bcdev reports none and declares none: the stop is the budget, as before.
            const reported = v.reportedStopMs;
            const stopUnreported = args.backend.inRunStopMs !== undefined && reported === undefined;
            const stopMs = Math.min(
              budget,
              reported ?? Number.POSITIVE_INFINITY,
              args.backend.inRunStopMs ?? Number.POSITIVE_INFINITY,
            );
            // The test's own duration, on the stop's clock (al-runner's per-test figure, not the
            // suite's or the process's wall clock); bcdev's is its wall clock. R534 (I1): only when
            // the stop fired in the test BODY. An OnRun-trigger timeout, or one that does not say
            // where it fired, is judged on the wall clock, which includes the OnRun (no pass row
            // reports its time): fail-closed, it can only over-state the unmutated run.
            const confirmMs =
              v.timeoutIn === "body"
                ? (confirm.measuredDurationMs ?? confirm.durationMs)
                : confirm.durationMs;
            if (timedOut && (stopUnreported || 2 * confirmMs > stopMs)) {
              // R514, R516: the test passes unmutated but takes more than half the stop it ran
              // under, so a budget measured now would be larger: the timeout is not the mutant's. The
              // cause follows where that budget came from (I3 c).
              verdict = "error";
              const source = step.testBudgetSource;
              const judged = { confirmMs, wallMs: confirm.durationMs, stopMs };
              // R517: the in-run stop failed it, not the budget: a re-measured baseline would not
              // help, so never `reused-budget-stale`.
              const stopBound = stopMs < budget && 2 * confirmMs <= budget;
              if (stopUnreported) {
                cause = "timeout-unconfirmed";
                failureNote = `timeout-unconfirmed ${ref.method}: timed out at position 1 under the mutant, but al-runner did not say which stop it enforced (its row has no "Test exceeded <N>s timeout."), so the timeout cannot be weighed against the ${confirmMs} ms the test took unmutated and is not attributed to the mutant (R517)`;
              } else if (
                args.baselineReused !== undefined &&
                source.kind !== "confirm" &&
                !stopBound
              ) {
                cause = "reused-budget-stale";
                failureNote = `reused-budget-stale ${ref.method}: completed unmutated in ${durationsText(judged)}, more than half the ${stopText(stopMs, budget, `set from run ${args.baselineReused.runId}'s reused baseline (R192)`)}, so the timeout at position 1 is not attributed to the mutant; a run without --resume re-measures the baseline (R514)`;
              } else {
                cause = "timeout-unconfirmed";
                failureNote = timeoutUnconfirmedNote(ref.method, judged, budget, source);
              }
              if (v.timeoutIn === "onrun") {
                failureNote = `${failureNote ?? ""} The stop fired in the test codeunit's OnRun trigger, and al-runner does not report the OnRun's own time, so the confirm's wall clock was judged; it includes the OnRun and, on one-shot, the compile (R534).`;
              }
              break;
            }
            // R577: the kill must reproduce under the mutant, at the budget `v` was sent, before it
            // is a kill and before R197's ledger learns from it.
            // PR-43: a provable v3 CPU-time stop (the backend's `cpuStop`, from the row's clock and
            // duration) whose unmutated confirm just passed in at most a quarter of the stop is not
            // reproduced: load cannot cause it. Any condition failing reproduces as before.
            // al-runner omits `durationMs` on a row whose time is zero (alrunner-cli output.rs
            // `test_row`: `if !time.is_zero()`), so a 0 ms test has no `measuredDurationMs`. Then the
            // call's wall (`confirm.durationMs`), an upper bound of the test's own time, is the bound:
            // the rule stays conservative.
            const confirmBoundMs =
              typeof confirm.measuredDurationMs === "number"
                ? confirm.measuredDurationMs
                : confirm.durationMs;
            const cpuStopSkip =
              timedOut && v.cpuStop === true && confirmBoundMs <= (v.reportedStopMs ?? 0) / 4;
            const repro = cpuStopSkip ? undefined : await reproduce();
            if (repro?.kind === "error") {
              if (notKilled(repro)) continue;
              break;
            }
            reproduction = repro?.reproduction;
            if (timedOut) {
              stopEvidence = cpuStopSkip
                ? "v3-cpu-stop"
                : weakerStopEvidence(v.stopEvidence, repro?.stopEvidence);
            }
            verdict = timedOut ? "timeout-killed" : "killed";
            killingTest = ref.method;
            killingTestRef = ref;
            killPosition = 1;
            // R586 (I1): the backend's tagged note on this kill (v3's shared-codeunit run).
            if (v.backendNote !== undefined) failureNote = v.backendNote;
            // PR-327 (c): a re-walk kill never feeds the ledger; master made no such entry.
            if (rw.cur === undefined) recordKill(args.killLedger, m, ref);
            // R86: `v`, the MUTATED run that failed — not `confirm`, which just passed. See the
            // `killingTestFailure` declaration above for why the distinction is the whole point.
            killingTestFailure = v.failureMessage;
          } else if (confirm.outcome === "deadline-exceeded") {
            // Our timer, not the runner's, fired during confirmation — infrastructure,
            // not evidence the test is flaky. Must not inflate counts.unstable.
            verdict = "error";
            failureNote = `deadline exceeded confirming ${ref.method} (infrastructure, not a kill)`;
            cause = "deadline-exceeded";
          } else if (stoppedByUs(confirm)) {
            // R658 (I3): our stop ended the unmutated run cleanly (BC's 408, or phase 3 refused an op
            // our stop had tombstoned). It says the test is slow or hangs with no mutant, which is not
            // `unstable` and not a kill; no quarantine.
            verdict = "error";
            cause = "confirm-stopped";
            failureNote = `confirming ${ref.method}: unmutated, the test also ran past its ${confirmMs} ms budget and LethAL stopped it (BC's 408, or on BC 29 its exact 400 after our confirmed stop, or the op was already tombstoned by that stop), so the ${v.outcome} under the mutant is not attributed to it (R658)`;
          } else {
            // Fails under the mutant AND at baseline: by construction this says nothing about the
            // mutant, so it stays `error cause=unstable` (the verdict is NOT reconsidered below).
            // But "unstable" is a guess about flakiness, and one specific cause is deterministic and
            // fully explicable: a test codeunit that omits `TestPermissions = Disabled` is stripped
            // of write permission and refused on BOTH runs, every time (ROADMAP R26, measured A/B —
            // see `describeTestPermissionsRefusal`). When BC's own refusal text is in either run's
            // message, NAME it here rather than leave the user with "unstable" for a one-line fix.
            // Strictly additive: the diagnosis is appended to the note, never substituted for the
            // failure, and this branch is only reachable once the outcome is already decided.
            verdict = "error";
            const refusal =
              describeTestPermissionsRefusal(confirm.failureMessage) ??
              describeTestPermissionsRefusal(v.failureMessage);
            // R35: record it session-wide too, so the report's `permissionsRefused` field and this
            // note cannot disagree about whether the run hit a permissions refusal.
            if (refusal !== undefined) {
              permissionRefusedTest = qualifiedTestName(ref);
            }
            // R59: in a HUB coverage mode this test was hub-GREEN by construction — a covering test
            // comes from the green set, and the green set came from bc-dev-mcp — and it has just
            // failed unmutated on the FENCE. That is the runner disagreement itself, observed at no
            // extra cost, and reporting it only as "unstable" sends the reader to debug flakiness.
            // Strictly a diagnosis: the verdict is already `error cause=unstable` and does not move.
            const disagreement = describeRunnerDisagreement(args.backend.capabilities().coverage);
            if (disagreement !== undefined) {
              runnerDisagreement = disagreement;
              runnerDisagreementTest = qualifiedTestName(ref);
            }
            failureNote = `unstable test ${ref.method}: ${
              aloneKill ? ALONE_UNSTABLE_NOTE : "fails at baseline confirmation"
            }${refusal !== undefined ? ` — ${refusal}` : ""}${
              disagreement !== undefined ? ` — ${disagreement}` : ""
            }`;
            cause = "unstable";
            // PR-81 (M2): only a confirm that FAILED says the test is unstable. An `error` confirm (a
            // rejected dispatch, a v3 `runner-test-error` row) or anything else is terminal, as before.
            stepTerminal = confirm.outcome !== "fail";
          }
          break;
        }
      }
      // PR-108 (R1014): the clock budget ran out between two covering steps. Before the held replay,
      // R577's I4, R198's check, any note and `commitRecord`: a partial walk is never recorded, and the
      // mutant is counted as left out (`--resume` scores it). The signal exit below, for a lane or not.
      if (budgetCut) {
        await walker.return(undefined);
        if (args.sink === undefined) budgetSpent(at);
        else
          args.sink.memoryStop(
            m.mutantId,
            "the time budget was used up (or a stop signal spent it)",
          );
        break mutantLoop;
      }
      // PR-81 (R1066): a step that ended the mutant as a non-terminal error is HELD, like a timeout:
      // the walk goes on from the next covering test, with the fields as this step found them.
      // L4 reliance: a `runner-refused` not after a stop is held although R639 once stopped there.
      // A refusal is `notRun`: the refused test never executed, so it left no state, and a later
      // test's plain FAIL in the same call is as trustworthy as any (R637 already scores it as a kill,
      // with a note, when the walk meets it first). What can NOT be trusted is a row after an
      // UNFINISHED test: v3 marks it (upstream #5776) and R-435 maps it to `runner-test-error`, which
      // is terminal (never held). Leg C pins those markings: `refusal-cascade` and
      // `dependent-fail-after-timeout-is-notrun` (al-runner-v3-contract.ts). DO's store count (0
      // unmarked fail rows) is NOT evidence: those walks broke at the refusal (spec addendum A).
      if (
        !replaying &&
        stepRef !== undefined &&
        verdict === "error" &&
        cause !== undefined &&
        HELD_ERROR_CAUSES.has(cause) &&
        !stepTerminal &&
        transportErrorRef === undefined &&
        // Redundant today (the abort branch sets no `cause`, so `cause !== undefined` rejects it); kept so an
        // abort can never be held if that branch ever gains a cause. No test can go red on it alone.
        abortAfterRecord === undefined &&
        !args.safety.isUnsafe // checked first: a latched session is terminal, nothing re-activated
      ) {
        // Each hold consumes a step the walker had not yielded before, so a walk holds at most
        // once per covering test. More means the fields were not restored and the walk would loop.
        heldRounds += 1;
        if (heldRounds > ordered.length + noted.length + 1) {
          throw new Error(
            `covering loop: mutant ${m.mutantId} held ${heldRounds} errors for ${ordered.length} covering test(s) — the walk is not advancing (PR-81)`,
          );
        }
        const name = qualifiedTestName(stepRef);
        // PR-341 (R1178): PR-144's recheck picks a mutant by the kept held error's note. Keep the first withheld-ELIGIBLE
        // one, so eligibility does not depend on walk order: a later eligible error replaces a kept one that is not, and
        // the replaced one is only named, as any later held error is.
        const eligible = (s: WalkSnap): boolean =>
          withheldKillOf(s.verdict, s.cause, s.failureNote) !== undefined;
        // PR-545 (amendments 1, 2): the order kept is a withheld-eligible error (PR-341), then the cap's row (it names
        // the cause), then any other held error, whatever the walk order. The mutant stays an error; a real kill
        // still ends the walk.
        const isCap = (s: WalkSnap): boolean =>
          s.failureNote?.startsWith(V3_MUTANT_CHURN_CAP_CAUSE) === true;
        const snap = snapNow();
        if (heldErr === undefined) heldErr = { test: name, snap };
        else if (
          (eligible(snap) && !eligible(heldErr.snap)) ||
          (isCap(snap) && !isCap(heldErr.snap) && !eligible(heldErr.snap))
        ) {
          // The replaced error ran BEFORE the kept one: named as earlier, and the "after" list restarts here.
          notedErr.push(heldErr.test);
          earlierErr.push(heldErr.test);
          afterErr.length = 0;
          heldErr = { test: name, snap };
        } else notedErr.push(name);
        restoreWalk(stepSnap);
        if (stepDeactivated) {
          // Only a step that deactivated the mutant (a confirm) re-activates it. An error met on the
          // covering row leaves it active, and re-activating would throw away v3's prefetched rows.
          // The pair a failed cold confirm left pending is dropped first, or `activateOn` would read
          // this activation as the pair's reproduction. The re-activation itself waits for `feed`,
          // after its clock check, so a spent clock or an empty tail sends none.
          args.backend.dropPendingPair?.(m.mutantId);
          needsReactivate = true;
        }
        continue;
      }
      // PR-51: the walk ended. With nothing held, or after the held step's replay, that is final.
      const h: HeldTimeout | undefined =
        held ?? (replaying && verdict === "survived" ? noted.shift() : undefined);
      if (h === undefined) break;
      const carried = replaying ? notReproduced : undefined;
      const heldName = qualifiedTestName(h.step.ref);
      const wasFirst = h === held;
      held = undefined;
      if (verdict === "killed") {
        // A later test failed, was confirmed and reproduced: the mutant is killed, the timeout dropped.
        heldNote = `the timeout of ${heldName} was not scored: ${killingTestRef !== undefined ? qualifiedTestName(killingTestRef) : "a later test"} failed under the mutant and the failure reproduced`;
        break;
      }
      if (args.safety.isUnsafe && verdict === "survived") {
        // Nothing was scored on a latched session: the held timeout's confirm would have thrown here.
        args.safety.assertSafe(`confirming the held timeout of ${heldName} (mutant ${m.mutantId})`);
      }
      if (
        args.safety.isUnsafe ||
        transportErrorRef !== undefined ||
        abortAfterRecord !== undefined ||
        cause === "stranded" ||
        cause === "result-lost" ||
        cause === "deadline-exceeded"
      ) {
        // A terminal answer keeps its handling; no call goes out over a session or transport that
        // just failed. The held timeout is only named, after any strand prefix `--resume` reads.
        heldNote = `a timeout of ${heldName} was held earlier in this walk and not scored`;
        break;
      }
      // No kill found: score the held step through the timeout path above, as it would have been.
      verdict = h.snap.verdict;
      cause = h.snap.cause;
      failureNote = h.snap.failureNote;
      permissionRefusedTest = h.snap.permissionRefusedTest;
      runnerDisagreement = h.snap.runnerDisagreement;
      runnerDisagreementTest = h.snap.runnerDisagreementTest;
      // The first reproduction that failed stays the earliest `kill-not-reproduced` of the walk.
      notReproduced = carried ?? h.snap.notReproduced;
      refusedPending = h.snap.refusedPending;
      transportErrorRef = h.snap.transportErrorRef;
      abortAfterRecord = h.snap.abortAfterRecord;
      if (wasFirst) {
        // PR-81: a held error's test (and a later one's) is named here too, names only.
        const errNames = heldErr !== undefined ? [heldErr.test, ...notedErr] : [];
        const names = [...new Set([...errNames, ...afterHeld])];
        errNoted = heldErr !== undefined;
        heldNote = names.length > 0 ? `after the timeout: ${names.join(", ")}` : undefined;
      }
      // v3: the cut state this step met, so its reproduction routes as it did in the old walk.
      args.backend.restoreCutState?.(m.mutantId, h.cut);
      walkClosed = true;
      replaying = true;
      replayStep = h.step;
    }
    await walker.return(undefined);
    // PR-81: the held error becomes the outcome when nothing else decided the mutant. It goes
    // BEFORE the two resolutions below, so a pending `kill-not-reproduced` or R639 refusal does not
    // outrank an error met earlier; after a held timeout's replay, that replay's result stands.
    const adoptHeldError = (): void => {
      if (heldErr === undefined) return;
      verdict = heldErr.snap.verdict;
      cause = heldErr.snap.cause;
      failureNote = heldErr.snap.failureNote;
      permissionRefusedTest = heldErr.snap.permissionRefusedTest;
      runnerDisagreement = heldErr.snap.runnerDisagreement;
      runnerDisagreementTest = heldErr.snap.runnerDisagreementTest;
      const later = [...new Set(afterErr)];
      const earlier = [...new Set(earlierErr)];
      const parts = [
        ...(later.length > 0 ? [`after the error: ${later.join(", ")}`] : []),
        ...(earlier.length > 0
          ? [`an earlier held error (not a withheld kill): ${earlier.join(", ")}`]
          : []),
      ];
      errNote = parts.length > 0 ? parts.join("; ") : undefined;
      errNoted = true;
    };
    if (verdict === "survived" && !replaying) adoptHeldError();
    // R577 (I4): the loop ended with no other verdict after a kill that did not reproduce, so the
    // mutant is that error, never `survived`. Before R198's check below, which guards survivors
    // only: a group timeout's earlier methods are never in `attempted`, and this is no survivor.
    if (verdict === "survived" && notReproduced !== undefined) {
      verdict = "error";
      cause = notReproduced.cause;
      failureNote = notReproduced.failureNote;
    } else if (verdict === "survived" && refusedPending !== undefined) {
      // R639: no test decided the mutant past the refusal, so it is that refusal, as before.
      verdict = "error";
      cause = "runner-refused";
      failureNote = refusedPending;
    }
    // PR-81 (L5), the safety net: a mutant with a held error is never a survivor.
    if (verdict === "survived") adoptHeldError();
    if (heldErr !== undefined && !errNoted) {
      // A kill (names only, never the error's diagnosis) or a terminal answer ended the walk.
      const names = [...new Set([heldErr.test, ...notedErr])].join(", ");
      errNote =
        verdict === "killed" || verdict === "timeout-killed"
          ? `the error of ${names} was not scored: ${killingTestRef !== undefined ? qualifiedTestName(killingTestRef) : "a later test"} failed under the mutant and the failure reproduced`
          : `an error of ${names} was held earlier in this walk and not scored`;
    }
    // PR-51: names only, after any strand prefix (`--resume` reads it) and any other note.
    for (const note of [heldNote, errNote]) {
      if (note !== undefined)
        failureNote = failureNote !== undefined ? `${failureNote} ${note}` : note;
    }
    // PR-108: a walk the 3rd hang ended says so, even with nothing left to run (k = 0). `k`: the
    // ordered covering refs after the 3rd hang's ref, minus the skipped codeunits. A ref that is not in
    // the ordered list is a caller-contract violation: it throws, never a silent k.
    let capK: number | undefined;
    if (capRef !== undefined) {
      const cap = cappedWalkNote(ordered, capRef, skip, m.mutantId);
      capK = cap.k;
      const capNote = cap.note;
      failureNote = failureNote !== undefined ? `${failureNote} ${capNote}` : capNote;
    }
    // R198: a survivor is a mutant EVERY covering test ran against. On the group path a chunking
    // bug could skip tests and still answer all-pass; on the sequential path the set is complete
    // by construction. Checked here, before anything is recorded.
    // R688 (S5): the tests of a codeunit whose discovery the mutant blanked are not wanted, and no
    // pass of theirs counts; every other covering test must still have been attempted.
    const blanked = discoveryFailedNote(discoveryFailed);
    if (verdict === "survived") {
      const skippedKeys = new Set(
        ordered.filter((ref) => skip.has(ref.codeunitId)).map((ref) => testKeyOf(ref)),
      );
      const wanted = new Set(
        ordered.map((ref) => testKeyOf(ref)).filter((k) => !skippedKeys.has(k)),
      );
      const missing = [...wanted].filter((k) => !attempted.has(k));
      const counted = [...attempted].filter((k) => !skippedKeys.has(k)).length;
      if (missing.length > 0 || counted !== wanted.size) {
        verdict = "error";
        cause = "group-coverage-incomplete";
        failureNote = `group-coverage-incomplete: every call answered and every returned method passed, but ${missing.length} of ${wanted.size} covering test(s) were never attempted (${missing.slice(0, 5).join(", ")}${missing.length > 5 ? ", …" : ""}) — not a survivor (R198)`;
      } else if (blanked !== undefined) {
        verdict = "error";
        cause = "test-discovery-failed";
        failureNote = `test-discovery-failed: ${blanked}; ${wanted.size > 0 ? `the other ${wanted.size} covering test(s) ran and none killed it` : "no other test covers it"}, so this is not a survivor (R688)`;
      }
    } else if (blanked !== undefined && (verdict === "killed" || verdict === "timeout-killed")) {
      // Q6: a kill elsewhere stands, and says which tests did not run against the mutant.
      failureNote = failureNote !== undefined ? `${failureNote} ${blanked}` : blanked;
    }
    // PR-327 (c), R1174: a survivor in a ledger order that put one test codeunit ahead of another is
    // walked once more in the no-ledger order, bcdev only (a session carries state across codeunits).
    // al-runner-v3 never re-walks: every covering codeunit is a fresh entry there (PR-298 O1), so the
    // order across codeunits cannot change its verdict. R1173 (b)'s strictOrder lane must revisit this.
    if (
      verdict === "survived" &&
      rw.cur === undefined &&
      !args.safety.isUnsafe &&
      args.timeBudget?.exhausted !== true &&
      args.timeBudget?.signalled !== true &&
      isBcdev(args.backend.capabilities().kind)
    ) {
      // A re-walked mutant's cost figures (`spent`, `testCosts`, `test_results`) are the re-walk's
      // only; the unit timing spans both walks.
      const noLedger = orderCoveringTests(covering, m, newKillLedger(), args.memberCountsByTest);
      if (ledgerCrossedCodeunits(ordered, noLedger)) {
        // PR-599 (review 3): the first walk's calls, carried into the re-walk's `costMs`.
        rw.ask = {
          id: m.mutantId,
          order: noLedger,
          prior: {
            covering: spent,
            warmReplay: extraMs.warmReplay,
            reproduce: extraMs.reproduce,
            confirm: extraMs.confirm,
          },
        };
        continue;
      }
    }
    // PR-606: the prune's record of this mutant's FINAL walk (a R1174 re-walk replaced the first above). Nothing here
    // touches the verdict, and a failed write (review M2) is said, never thrown: the mutant is still recorded below.
    if (args.prune !== undefined && plan !== undefined) {
      const prune = args.prune;
      try {
        args.store.recordPruneShadow({
          runId: args.runId,
          mutantId: m.mutantId,
          siteKey: [
            m.file.replaceAll("\\", "/"),
            m.startLine,
            m.operatorName,
            m.startIndex,
            m.endIndex,
          ].join("|"),
          mode: prune.settings.mode,
          payload: pruneRowOf({
            mode: prune.settings.mode,
            mutant: shadowMutantOf(m, args.coverageAttribution.get(m.mutantId)),
            cold: (t) => prune.cold.get(t),
            reachLines: prune.reachLines,
            walk: rw.cur !== undefined ? 1 : 0,
            verdict,
            cause,
            killer: killingTestRef !== undefined ? pruneTestKey(killingTestRef) : undefined,
            doubleReplay: prune.settings.doubleReplay,
            methods: pruneMethods,
            plan,
            steps: pruneSteps,
            replay: pruneWarm,
          }),
        });
      } catch (err) {
        args.emit({
          type: "warning",
          code: "bc-reach-prune-record-failed",
          message: `[lethal] bc-reach-prune-record-failed: ${m.mutantId}'s prune record was not written (${messageOf(err)}); its verdict is recorded as usual, and the P1-warm scorer will not see it (PR-606)`,
        });
      }
    }
    if (rw.cur !== undefined && (verdict === "killed" || verdict === "timeout-killed")) {
      failureNote = appendNote(
        failureNote,
        `${LEDGER_ORDER_SURVIVED} survived in the kill ledger's order; killed in the no-ledger order (R1174)`,
      );
    }
    // PR-340: a survivor that would get the PR-327 (a) label is first walked in al-runner's sequential
    // lane, on the lane that scored it (`args.backend` IS that lane's view). v3 only; never with an
    // unsafe session or a spent or signalled budget; never in a re-walk. A failed walk never moves a verdict.
    let carry: CarryWalkResult | undefined;
    if (
      verdict === "survived" &&
      rw.cur === undefined &&
      args.carryWalk === true &&
      args.backend.carryWalk !== undefined &&
      isLocalRunner(args.backend.capabilities().kind) &&
      !args.safety.isUnsafe &&
      args.timeBudget?.exhausted !== true &&
      args.timeBudget?.signalled !== true
    ) {
      carry = await args.backend.carryWalk(m.mutantId, fullCovering, m);
      if (carry?.kind === "killed") {
        const cu = carry.codeunitId;
        const method = carry.method;
        verdict = "killed";
        killingTest = method;
        killingTestRef = fullCovering.find(
          (r) => r.codeunitId === cu && r.method.toLowerCase() === method.toLowerCase(),
        ) ?? {
          codeunitId: cu,
          codeunitName: fullCovering.find((r) => r.codeunitId === cu)?.codeunitName ?? String(cu),
          method,
        };
        // The failure under the mutant (request 1) and its reproduction (request 3). NO `recordKill`:
        // a walk kill never feeds the kill ledger (R1174's rule), which keeps it clear of PR-302.
        killingTestFailure = carry.failure;
        if (carry.reproduced !== undefined) reproduction = { reproducedFailure: carry.reproduced };
        failureNote = appendNote(
          failureNote,
          "[singleinstance-carry-killed] killed when the covering codeunits ran in one session, in order (al-runner's sequential lane, R1173)",
        );
      }
    }
    // R586 (I3): the backend's tagged note on a survivor (v3: a baseline refusal beside it).
    if (verdict === "survived") {
      // PR-303: over the FULL covering set; PR-327 (a): with the site, and appended (the survivor note first).
      let note = args.backend.survivorNote?.(fullCovering, m);
      if (carry?.kind === "walked" && note !== undefined) {
        // The walk answered the question the label raises: the label is replaced by its own note.
        note = note.replace(V3_SINGLEINSTANCE_NOTE, "").trim();
      }
      // PR-570 (R1285): BEFORE the survivor note: `appendNote` prepends, so `[v3-refused-test-nearby]` stays first
      // (confirm.ts reads it with startsWith).
      for (const r of readerNotes) failureNote = appendNote(failureNote, r);
      if (note !== undefined && note !== "") failureNote = appendNote(failureNote, note);
      if (carry?.kind === "walked")
        failureNote = appendNote(
          failureNote,
          "[singleinstance-carry-walked] survived with the covering codeunits run in one session, in order (R1173)",
        );
      else if (carry?.kind === "failed")
        failureNote = appendNote(
          failureNote,
          `[singleinstance-carry-walk-failed: ${carry.reason}]`,
        );
    }
    // GH-24: a manifest with no grain (written before GH-24) is never decided either.
    const reach =
      m.reachGrain !== "statement"
        ? undefined
        : reachedBy.length > 0
          ? { guardReached: true, reachedBy }
          : reachAnswered && !reachUnanswered
            ? { guardReached: false, reachedBy: [] }
            : undefined;
    // R926: a backend that attested no run (al-runner v3) is decided from the baseline's lines.
    // Not-reached is claimed only for a survivor: only a survivor ran every covering test (R198); on
    // any other verdict a step may have ended unanswered (timeout, refusal), so only a hit is kept.
    // FALLBACK 2 ("all-green") ran these tests BECAUSE coverage saw nothing of the object: that same
    // coverage cannot then say the site was not hit.
    const fromBaseline =
      reach !== undefined ||
      reachAnswered ||
      args.coverageAttribution.get(m.mutantId) === "all-green"
        ? undefined
        : reachFromBaseline(
            m,
            ranRefs,
            args.baselineReach,
            (cu) => args.backend.isolationOf?.(cu) ?? "test",
          );
    const reachFinal =
      reach !== undefined || reachAnswered
        ? reach
        : fromBaseline?.guardReached === true || verdict === "survived"
          ? fromBaseline
          : undefined;
    const commitRecord = (): void => {
      if (args.reachTrace !== undefined) {
        // PR-298: staged here, written by the `mutant-scored` event `record` emits next.
        const modeNow = (cu: number) => args.backend.isolationOf?.(cu) ?? "test";
        const overCovering = reachWhy(m, fullCovering, args.baselineReach, modeNow);
        const overRan = reachWhy(m, ranRefs, args.baselineReach, modeNow);
        // R926: an all-green mutant ran BECAUSE coverage saw nothing of its object, so that coverage
        // cannot claim "not hit": its covering reach is undecided whatever the lines say.
        const allGreen = args.coverageAttribution.get(m.mutantId) === "all-green";
        const nullCause: ReachNullCause | null = allGreen
          ? "all-green"
          : overCovering.reach !== undefined
            ? null
            : overCovering.cause;
        args.reachTrace.stage(m.mutantId, {
          file: m.file,
          startLine: m.startLine,
          operatorName: m.operatorName,
          startIndex: m.startIndex,
          endIndex: m.endIndex,
          verdict,
          reachGrain: m.reachGrain ?? null,
          reachLine: m.reachLine ?? null,
          killingTest: killingTestRef !== undefined ? qualifiedTestName(killingTestRef) : null,
          reachOverCovering: allGreen ? null : (overCovering.reach?.guardReached ?? null),
          reachOverRan: overRan.reach?.guardReached ?? null,
          killerBaselineHit:
            killingTestRef !== undefined
              ? baselineHitOf(m, killingTestRef, args.baselineReach, modeNow)
              : null,
          nullCause,
          reachFinal: reachFinal?.guardReached ?? null,
        });
      }
      const mutantRowId = record(
        args.store,
        args.runId,
        m,
        verdict,
        args.outcomes,
        args.batchIndex,
        args.emit,
        killingTest,
        failureNote,
        cause,
        spent,
        // `covering` is exactly what this loop just ran the mutant against, so a survivor's report
        // entry names the tests that failed to notice it — see `SessionOutcome.coveringTests`.
        fullCovering.map((ref) => qualifiedTestName(ref)),
        args.coverageAttribution.get(m.mutantId),
        guardObserved,
        undefined, // carried
        undefined, // strandedSkip
        undefined, // runner — every call site in this loop predates client-services routing
        runnerDisagreement,
        runnerDisagreementTest,
        undefined, // fromRunId — not a carried verdict
        permissionRefusedTest,
        killingTestFailure,
        undefined, // unplaceable
        killPosition,
        reachFinal,
        killingTestRef,
        reproduction,
        stopEvidence,
        undefined, // acrossRestart: a carried survivor's only
        costOf(spent),
      );
      // PR-538 (R1273): after the row it marks, so the fold attaches the mark to a row that exists.
      if (aloneRechecked.length > 0) {
        args.emit({
          type: "mutant-alone-rechecked",
          mutant: m,
          batchIndex: args.batchIndex,
          tests: [...aloneRechecked],
        });
      }
      const costWalls = new Set<string>(); // PR-247: per mutant, the calls already charged
      for (const t of testResultBuffer) {
        args.store.recordTestResult(
          args.runId,
          mutantRowId,
          t.mutantCode,
          t.ref,
          t.outcome,
          t.durationMs,
          t.failureMessage,
          t.opKind,
          t.sessionId,
          t.ownDurationMs,
        );
        // PR-247: the rows written against a mutant, counted where they are written. Only rows that
        // carry a mutant code: the unmutated confirmation rows are not mutation time under a mutant.
        // PR-466 (R1228): fed after the row and its `mutant-scored` exist, synchronously with them.
        feedTierSlowdown(args.slowdown, t, args.batchIndex, mutantRowId);
        if (t.mutantCode === null) continue;
        const test = qualifiedTestName(t.ref);
        const key = `${args.batchIndex}\0${test}`;
        const acc = args.testCosts.get(key) ?? {
          batchIndex: args.batchIndex,
          test,
          runs: 0,
          ownMs: 0,
          msUnderSurvivors: 0,
        };
        // R963: own time when present, else the call's wall once per call, else `durationMs`.
        const own = ownTimeCharge(
          {
            durationMs: t.durationMs,
            ...(t.ownDurationMs !== undefined ? { measuredDurationMs: t.ownDurationMs } : {}),
            ...(t.callId !== undefined ? { callId: t.callId } : {}),
          },
          costWalls,
        );
        acc.runs += 1;
        acc.ownMs += own;
        if (verdict === "survived") acc.msUnderSurvivors += own;
        args.testCosts.set(key, acc);
      }
    };
    // R688 (S10): a discovery confirm that did not pass stops the session, after the record above.
    // The error is built before the record so a parallel run's sink can apply its stop rule to it.
    const stopAfterRecord =
      abortAfterRecord !== undefined
        ? new Error(abortAfterRecord)
        : transportErrorRef !== undefined
          ? new Error(
              `backend transport error: two consecutive run() failures for mutant ${m.mutantId} ` +
                `(test ${transportErrorRef.method}) — aborting session per spec §11: ${failureNote ?? ""}`,
            )
          : undefined;
    // R1014, R955's rule in the mutant phase: a stop signal reaches the whole process group, so a
    // mutant whose calls ended while it arrived may hold a killed al-runner's answer, not a result.
    // It is never recorded: it and the rest are left out, as the baseline drops such a call. Not for
    // the memory guard's stop (it also sets `signalled`, R948): it kills nothing, and the group in
    // flight keeps its verdicts. PR-250's churn stop does not set `signalled`, so a real signal after it
    // still drops the mutant here.
    if (args.timeBudget?.signalled === true && args.timeBudget.memory === undefined) {
      if (args.sink === undefined) budgetSpent(at);
      else args.sink.memoryStop(m.mutantId, "a stop signal arrived while this mutant ran");
      break;
    }
    // M1: the warning goes out with the row, inside the commit. On a lane `finish` may drop the commit
    // (another lane's stop), and then there is neither a row nor a warning for this mutant.
    const commitAndWarn = (): void => {
      commitRecord();
      if (capK !== undefined) {
        args.emit({
          type: "warning",
          code: "held-walk-capped",
          message: `[lethal] held-walk-capped: mutant ${m.mutantId}'s walk stopped after ${WALK_HANG_CAP} timeouts (PR-108, R1057's cap); verdict ${verdict}; ${capK} covering test(s) after them were not run`,
        });
      }
    };
    if (args.sink === undefined) commitAndWarn();
    else args.sink.finish(m.mutantId, commitAndWarn, stopAfterRecord);
    if (stopAfterRecord !== undefined) throw stopAfterRecord;
    // Task 12 (spec §8/§12): the in-flight-unknown branch above just latched `safety` — stop
    // scheduling further mutants in THIS shard rather than letting the next iteration's
    // `activateOnce` discover the latch by throwing `SessionUnsafeError`. Checked here (after
    // this mutant's own record/flush completed) rather than relying on that throw so the shard
    // returns normally and `runSession` can still assemble a `quarantined` report instead of
    // rejecting.
    if (args.safety.isUnsafe) {
      args.sink?.unsafeBreak(m.mutantId);
      break;
    }
  }
  flushTiming();
  if (timings !== undefined)
    args.backend.noteUnitTimings?.({
      units: [...timings.units.values()],
      windows: timings.windows,
    });
}

/**
 * R914: each green test's own time. `durationMs` is the whole call (al-runner one-shot adds a compile
 * to it; serve reports the whole suite's), so summing it overstated the estimate about 13 times.
 */
export function measuredDurationOf(
  green: readonly { ref: TestMethodRef; verdict: TestVerdict }[],
): Map<string, number> {
  // R963: a row with no own time but a call id shares its call's wall with that call's other rows,
  // so they split it: the call is charged once, in total. No call id (a stub): its own wall.
  const perCall = new Map<string, number>();
  for (const b of green) {
    const { measuredDurationMs, callId } = b.verdict;
    if (measuredDurationMs === undefined && callId !== undefined)
      perCall.set(callId, (perCall.get(callId) ?? 0) + 1);
  }
  return new Map(
    green.map((b) => {
      const { measuredDurationMs, callId, durationMs } = b.verdict;
      const ms =
        measuredDurationMs ??
        (callId !== undefined ? durationMs / (perCall.get(callId) ?? 1) : durationMs);
      return [testKeyOf(b.ref), ms];
    }),
  );
}

/**
 * R963: what one covering row adds to a mutant's summed test time. Its own time if it has one; a
 * row with none and a call id is charged its call's wall once per call id (never once per row, never
 * 0 for the whole call); a row with neither (a backend that sets no call id) its own `durationMs`.
 */
export function ownTimeCharge(
  v: Pick<TestVerdict, "measuredDurationMs" | "callId" | "durationMs">,
  chargedCalls: Set<string>,
): number {
  if (v.measuredDurationMs !== undefined) return v.measuredDurationMs;
  if (v.callId === undefined) return v.durationMs;
  if (chargedCalls.has(v.callId)) return 0;
  chargedCalls.add(v.callId);
  return v.durationMs;
}

/** R912: what the window cut and the estimate read: baseline durations, and which codeunits run whole. */
function costModelOf(
  backend: ExecutionBackend,
  baselineDuration: ReadonlyMap<string, number>,
  fallbackMs: number,
): CostModel {
  return {
    baselineDuration,
    fallbackMs,
    wholeCodeunit: backend.wholeCodeunit?.bind(backend),
  };
}

/**
 * R912: the budget ran out with `left` covered mutants of this batch unscheduled, and batches from
 * `firstUnstartedBatch` on never started. Called only when something IS left out (the stop is
 * reported only then); the event goes out once, after the batch loop, with both counts.
 */
function reachBudget(budget: TimeBudget, left: number, firstUnstartedBatch: number): void {
  budget.reach(left, firstUnstartedBatch);
}

/** R635 §4: every covered mutant of the call, with its covering refs, in manifest order. */
function prefetchPlans(
  args: Pick<RunMutantsArgs, "mutants" | "perMutantTests">,
): { mutantId: string; refs: readonly TestMethodRef[] }[] {
  return args.mutants.flatMap((m) => {
    const refs = args.perMutantTests.get(m.mutantId);
    return refs === undefined || refs.length === 0 ? [] : [{ mutantId: m.mutantId, refs }];
  });
}

/**
 * PR-599 (R1300): one prefetch request's wall, shared over the mutants it served by their test-call count (a mutant
 * with 10 covering tests carries twice the share of one with 5), into `share`. A request that served none charges
 * nobody.
 */
export function chargePrefetch(
  share: Map<string, number>,
  plans: readonly { readonly mutantId: string; readonly refs: readonly unknown[] }[],
  wallMs: number,
): void {
  const calls = plans.reduce((n, p) => n + p.refs.length, 0);
  if (calls === 0) return;
  for (const p of plans)
    share.set(p.mutantId, (share.get(p.mutantId) ?? 0) + (wallMs * p.refs.length) / calls);
}

/**
 * R766 (b): the batch's mutants on N lanes (`--workers N`, al-runner v3 only). The owner prefetches the
 * whole batch once, with the N = 1 grouping; then a pull queue hands out procedure scopes (see
 * `parallel-queue.ts`), each scope's mutants in manifest order on one lane, through the ordinary loop
 * (`runMutantsOnBackend`) with a sink that applies the stop rule.
 */
async function runMutantsParallel(
  args: Omit<RunMutantsArgs, "backend" | "sink" | "skipPrefetch"> & {
    readonly owner: ExecutionBackend & {
      latched?: Latch;
      laneMayStart?: (k: number) => boolean;
      affordableLanes?: (n: number) => number;
      laneWarmupMs?: () => number;
      needsLiveCall?: (mutantId: string) => boolean;
      laneDaemonStarts?: () => number;
      noteLanes?: (message: string) => void;
      /** PR-151: test seam, called under the split with the size of each window `cutWindows` made. */
      noteWindows?: (sizes: readonly number[]) => void;
      /** PR-241: the pack cap in entries (`LETHAL_V3_PACK_ENTRIES`), or undefined = off. */
      packEntryCap?: () => number | undefined;
      /** PR-281: `costliest` (`LETHAL_V3_UNIT_ORDER=costliest`, opt-in) orders units costliest first under the split; absent or `manifest` keeps the manifest order. */
      unitOrder?: () => "costliest" | "manifest";
      /** PR-241: the entries a unit's plans would send. */
      prefetchEntryCount?: (
        plans: { mutantId: string; refs: readonly TestMethodRef[] }[],
      ) => number;
      /**
       * PR-99 (the split prefetch): the batch setup, once per batch. An owner with it splits the prefetch
       * across the lanes (each lane prefetches the unit it takes); one without keeps the owner's window prefetch.
       */
      prepareBatch?: (batchPlans: { mutantId: string; refs: readonly TestMethodRef[] }[]) => void;
      barrierPassed?: () => boolean;
      laneGateMeasured?: () => boolean;
      watchLaneGate?: (cb: () => void) => () => void;
      launchLane?: (k: number) => void;
      releaseLane?: (k: number) => void;
    };
    readonly lanes: readonly ExecutionBackend[];
    /** PR-281: a lane finished a mutant (the daemon-churn guard counts from there). */
    readonly onMutantFinished?: (mutantId: string) => void;
  },
): Promise<void> {
  const { owner, lanes, onMutantFinished, ...rest } = args;
  // PR-599 (R1300): one map for the call, filled by every lane's unit prefetch, read by each unit's covering loop.
  const prefetchShareMs = new Map<string, number>();
  const costNow = args.timeBudget?.now ?? monoNow;
  // PR-99: N > 1 splits the prefetch: no owner-wide window prefetch; each lane prefetches exactly the unit it
  // takes, on its own daemon, then scores it (the batch setup is the owner's, once, below).
  const { prepareBatch, barrierPassed, laneGateMeasured, watchLaneGate } = owner;
  const split =
    prepareBatch !== undefined &&
    barrierPassed !== undefined &&
    laneGateMeasured !== undefined &&
    watchLaneGate !== undefined;
  // R912: window by window: the owner prefetches one window, its lanes score it, then the next.
  // A stop of the queue (a latch, a thrown stop) ends the call from `runScopeQueue` as before. The
  // time budget is checked between windows only: a lane's mutant cannot be left out of an ordered commit.
  // PR-99 r6 (§13): under the split a window holds N lanes' work (`splitWindowCaps`), so it keeps about
  // 600 s of wall and holds enough units for every lane.
  const windows = cutWindows(
    args.mutants,
    args.perMutantTests,
    costModelOf(owner, args.measuredDuration, args.fallbackTimeoutMs),
    ...(split ? [splitWindowCaps(lanes.length)] : []),
  );
  if (split) prepareBatch.call(owner, prefetchPlans(args));
  else if (windows.length === 0) await owner.prefetchMutants?.([]);
  // The latch is shared by every lane: the owner's is the one to read.
  const probe: Latch = () => owner.latched?.();
  const asked = lanes.length;
  // PR-241: off under a time budget: R912 clamps each prefetch request's deadline to the time left, so a
  // stop must lose at most one window's request, never a packed one.
  const budgeted = args.timeBudget !== undefined && Number.isFinite(args.timeBudget.seconds);
  const packCap = split && !budgeted ? owner.packEntryCap?.() : undefined;
  const packOn = packCap !== undefined && owner.prefetchEntryCount !== undefined;
  // PR-395 (R1200): the pack notice is said HERE, where the decision is made. It used to be printed by the
  // backend whenever the cap was set, so a budgeted run said "pack-entries 64" while running unpacked.
  const askedCap = split ? owner.packEntryCap?.() : undefined;
  if (askedCap !== undefined) {
    if (packOn) {
      console.warn(`[lethal] al-runner-v3 pack-entries ${askedCap} (PR-241 A/B; experimental)`);
    } else if (budgeted) {
      console.warn(
        `[lethal] al-runner-v3 pack-entries ${askedCap}: off under --time-budget (PR-241: a budget clamps each prefetch deadline, so packed requests are not sent; run without --time-budget to pack)`,
      );
    }
  }
  const cap = owner.affordableLanes?.(asked) ?? asked;
  const { laneWarmupMs, needsLiveCall } = owner;
  // PR-99 (§10.7): under the split R785's pacing is off; the barrier callback is the only launcher.
  const paced = !split && laneWarmupMs !== undefined && needsLiveCall !== undefined;
  let widest: Awaited<ReturnType<typeof runScopeQueue>> | undefined;
  // PR-151: under the split ONE queue and ONE commit run the whole batch (no window barrier); each unit
  // carries the window of its first mutant for the look-ahead bound. Otherwise one group per window.
  // An empty batch has no window: keep `windows` (no group) so no "1 of N lanes started" notice prints.
  const groups = split && windows.length > 0 ? [windows.flat()] : windows;
  if (split) owner.noteWindows?.(windows.map((w) => w.length)); // test seam: the window cut
  const windowOfMutant = new Map<string, number>();
  for (const [wi, w] of windows.entries()) for (const m of w) windowOfMutant.set(m.mutantId, wi);
  for (const [wi, window] of groups.entries()) {
    if (args.safety.isUnsafe) break;
    const spent = (): boolean => {
      if (args.timeBudget?.exhausted !== true) return false;
      const left = groups
        .slice(wi)
        .flat()
        .filter((x) => args.perMutantTests.get(x.mutantId) !== undefined).length;
      if (left > 0) reachBudget(args.timeBudget, left, args.batchIndex + 1);
      return true;
    };
    if (spent()) break;
    const clock = args.timeBudget;
    const prefetchOpts = {
      ...(clock !== undefined && Number.isFinite(clock.seconds)
        ? { remainingMs: () => clock.remainingMs() }
        : {}),
    };
    if (!split) {
      const plans = prefetchPlans({ ...args, mutants: window });
      const t0 = costNow();
      await owner.prefetchMutants?.(plans, {
        ...prefetchOpts,
        ...(wi === 0 ? { batchPlans: prefetchPlans(args) } : {}),
      });
      chargePrefetch(prefetchShareMs, plans, costNow() - t0); // PR-599 (review 6)
      // The prefetch itself can use up the budget: no lane runs a live mutant after that.
      if (spent()) break;
    }
    const commit = new OrderedCommit(
      window.map((m) => m.mutantId),
      probe,
      lanes.length,
      onMutantFinished,
    );
    const units = new Map<string, MutantManifestEntry[]>();
    for (const m of window) {
      if (args.perMutantTests.get(m.mutantId) === undefined) {
        commit.markDone(m.mutantId); // uncovered, already recorded above
        continue;
      }
      const scope = procedureScopeOf(m);
      const unit = units.get(scope) ?? [];
      unit.push(m);
      units.set(scope, unit);
    }
    // PR-281: under the split, the costliest scope first inside each window (the idle tail of the last
    // scopes). Whole units only: no scope's internal order moves, so no verdict does. `manifest` keeps today's.
    let queued = [...units.values()];
    if (split && owner.unitOrder?.() === "costliest") {
      const model = costModelOf(owner, args.measuredDuration, args.fallbackTimeoutMs);
      const totals = codeunitTotals(model.baselineDuration);
      queued = orderUnitsCostliestFirst(
        queued,
        (u) => windowOfMutant.get(u[0]?.mutantId ?? "") ?? 0,
        (u) =>
          u.reduce((sum, m) => {
            const refs = args.perMutantTests.get(m.mutantId);
            return refs === undefined || refs.length === 0
              ? sum
              : sum + mutantCost(refs, model, totals).ms;
          }, 0),
      );
    }
    const ran = await runScopeQueue({
      units: queued,
      lanes: cap,
      // R785: `--workers N` is an upper bound; an owner that cannot say its warm-up starts all lanes.
      ...(paced
        ? {
            pace: {
              warmupMs: () => laneWarmupMs.call(owner),
              // A prefetched mutant (its answer is already held) is about 0 ms: not live work.
              weight: (unit: readonly MutantManifestEntry[]) =>
                unit.filter(
                  (m) =>
                    (args.perMutantTests.get(m.mutantId)?.length ?? 0) > 0 &&
                    needsLiveCall.call(owner, m.mutantId),
                ).length,
              now: () => performance.now(),
              ...(owner.laneDaemonStarts !== undefined
                ? { epoch: () => owner.laneDaemonStarts?.() ?? 0 }
                : {}),
            },
          }
        : {}),
      ...(split
        ? {
            split: {
              barrierPassed: () => barrierPassed.call(owner),
              measured: () => laneGateMeasured.call(owner),
              watch: (cb: () => void) => watchLaneGate.call(owner, cb),
              onLaunch: (k: number) => owner.launchLane?.(k),
              onEnd: (k: number) => owner.releaseLane?.(k),
            },
          }
        : {}),
      ...(split
        ? {
            lookAhead: {
              windowOf: (unit: readonly MutantManifestEntry[]) =>
                windowOfMutant.get(unit[0]?.mutantId ?? "") ?? 0,
              budgetSpent: () => args.timeBudget?.exhausted === true,
            },
          }
        : {}),
      // PR-241: off unless the owner has a cap; then a lane packs consecutive units up to that many entries.
      ...(packOn && packCap !== undefined
        ? {
            pack: {
              fits: (batch: readonly (readonly MutantManifestEntry[])[]) =>
                batch.length === 1 ||
                batch.reduce(
                  (n, u) =>
                    n + (owner.prefetchEntryCount?.(prefetchPlans({ ...args, mutants: u })) ?? 0),
                  0,
                ) <= packCap,
              prefetch: async (
                k: number,
                batch: readonly (readonly MutantManifestEntry[])[],
                sink: LaneSink,
              ) => {
                const backend = lanes[k];
                if (backend === undefined) throw new Error(`runMutantsParallel: no lane ${k}`);
                if (backend.prefetchMutants === undefined || sink.closed || args.safety.isUnsafe)
                  return;
                const per = batch.map((u) => prefetchPlans({ ...args, mutants: u }));
                try {
                  const t0 = costNow();
                  await backend.prefetchMutants(per.flat(), {
                    ...prefetchOpts,
                    unitSizes: per.map((p) => p.length),
                  });
                  chargePrefetch(prefetchShareMs, per.flat(), costNow() - t0); // PR-599
                } catch (err) {
                  commit.fail(batch[0]?.[0]?.mutantId, err);
                  throw err;
                }
              },
            },
          }
        : {}),
      mayStart: (k) => owner.laneMayStart?.(k) ?? true,
      commit,
      isUnsafe: () => args.safety.isUnsafe,
      runUnit: async (k, unit, sink) => {
        const backend = lanes[k];
        if (backend === undefined) throw new Error(`runMutantsParallel: no lane ${k}`);
        if (
          split &&
          !packOn &&
          backend.prefetchMutants !== undefined &&
          !sink.closed &&
          !args.safety.isUnsafe
        ) {
          // PR-99 (§2.1, §2.4): this lane prefetches exactly the covered mutants of the unit it took, on its
          // own daemon. A throw here is before the unit's first `begin`: blame the unit's first mutant
          // (`selfKept` false), not the lane's previous unit (`current()` would name that one).
          try {
            const plans = prefetchPlans({ ...args, mutants: unit });
            const t0 = costNow();
            await backend.prefetchMutants(plans, prefetchOpts);
            chargePrefetch(prefetchShareMs, plans, costNow() - t0); // PR-599
          } catch (err) {
            commit.fail(unit[0]?.mutantId, err);
            throw err;
          }
        }
        await runMutantsOnBackend({
          ...rest,
          backend,
          mutants: unit,
          sink,
          skipPrefetch: true,
          prefetchShareMs,
        });
      },
    });
    if (widest === undefined || ran.started > widest.started) widest = ran;
    if (commit.stoppedByGuard) {
      // R948: the memory guard refused a group in some lane: the session ends as a budget stop, with
      // this window's unrecorded covered mutants and every later window's counted as left out.
      const covered = (x: { readonly mutantId: string }) =>
        args.perMutantTests.get(x.mutantId) !== undefined;
      const left =
        commit.unrecorded(window.filter(covered).map((x) => x.mutantId)).length +
        groups
          .slice(wi + 1)
          .flat()
          .filter(covered).length;
      if (left > 0 && args.timeBudget !== undefined) {
        reachBudget(args.timeBudget, left, args.batchIndex + 1);
      }
      break;
    }
  }
  // One notice for the call: the window that started the most lanes speaks for it.
  if ((paced || split) && widest !== undefined)
    owner.noteLanes?.(lanesNotice(widest.started, asked, cap, widest.reason, widest.warmupMs));
}

/** R807: the build plus the run seed the v3 backend saw reported (structural; absent when none). */
function withRunSeed(
  build: { readonly version: string; readonly binarySha256: string },
  backend: ExecutionBackend,
): { readonly version: string; readonly binarySha256: string; readonly runSeed?: number } {
  const seed = (backend as { observedRunSeed?: () => number | undefined }).observedRunSeed?.();
  return seed !== undefined ? { ...build, runSeed: seed } : build;
}

/** R886: the backend's `resumeInputs()`; only the al-runner-v3 backend has one, so every other
 *  backend (bcdev) gets undefined, records nothing and is never refused for it. */
async function resumeInputsOf(backend: ExecutionBackend): Promise<ResumeInputs | undefined> {
  const b = backend as { resumeInputs?: () => Promise<ResumeInputs> };
  return typeof b.resumeInputs === "function" ? await b.resumeInputs() : undefined;
}

/** R886: why a run cannot be resumed under these inputs, or undefined. Only the names that differ. */
export function resumeInputsChange(
  row: { readonly resumeInputs: ResumeInputs | null },
  now: ResumeInputs | undefined,
): string | undefined {
  if (now === undefined) return undefined;
  const was = row.resumeInputs;
  if (was === null)
    return `it did not record its al-runner-v3 settings (dotnetSidecar, downloadDemoData); this session uses dotnetSidecar ${now.dotnetSidecar}, downloadDemoData ${now.downloadDemoData}`;
  const changed: string[] = [];
  if (was.dotnetSidecar !== now.dotnetSidecar)
    changed.push(`dotnetSidecar changed from ${was.dotnetSidecar} to ${now.dotnetSidecar}`);
  if (was.downloadDemoData !== now.downloadDemoData)
    changed.push(
      `downloadDemoData changed from ${was.downloadDemoData} to ${now.downloadDemoData}`,
    );
  return changed.length === 0 ? undefined : changed.join("; ");
}

function assertSameResumeInputs(
  row: { readonly resumeInputs: ResumeInputs | null },
  flag: string,
  now: ResumeInputs | undefined,
): void {
  const why = resumeInputsChange(row, now);
  if (why !== undefined)
    throw new Error(
      `${flag}: ${why}. A .NET sidecar or demo data can turn a refused test into a run, so the old verdicts would describe another setup (R886). Drop the resume flag to run from scratch.`,
    );
}

/**
 * The v3 session's `runner_build` lending key. ORDER MATTERS: `store.unfinishedRunUnderOtherEnvironment`
 * strips the end-anchored ` environment-X[ license-H][ companies-H][ refused-cut-tail][ stop-groups][ login-replay][ isolation-auto]`, and ` isolation-auto` must be
 * last (`runMayLend`). So the baseline-source tag goes BEFORE the environment tag.
 */
export function lendingRunnerBuild(
  backend: ExecutionBackend,
  v3Build: { readonly version: string; readonly binarySha256: string },
  /** PR-347: the tag as it would read with `refusedCutTail` set this way; absent: the backend's own state. */
  refusedCutTailAs?: boolean,
): string {
  const cutTail = refusedCutTailAs ?? backend.refusedCutTail === true;
  return `${v3Build.version} ${v3Build.binarySha256}${backend.isolatesTests === true ? " isolate-tests" : ""}${backend.noClient === true ? " no-client" : ""}${backend.skipAfterTimeoutSupported === true ? " skip-after-timeout" : ""}${backend.methodIsolation === true ? " isolation-method" : ""}${baselineSourceTag(backend)}${backend.environmentChoice?.value !== undefined ? ` environment-${backend.environmentChoice.value}` : ""}${backend.license !== undefined ? ` license-${backend.license.sha256.slice(0, 8)}` : ""}${backend.companies !== undefined ? ` companies-${createHash("sha256").update(backend.companies).digest("hex").slice(0, 8)}` : ""}${cutTail ? " refused-cut-tail" : ""}${backend.stopGroups === true ? " stop-groups" : ""}${backend.loginReplay === true ? " login-replay" : ""}${backend.isolationAuto === true ? ISOLATION_AUTO_BUILD_TAG : ""}`;
}

/**
 * R948: ` baseline-daemon` when the session's baseline comes from a serve daemon, else nothing. It is
 * in the lending key (`runner_build`), so a baseline snapshot or history recorded from a daemon
 * baseline is lent only to a daemon-baseline session, and a one-shot one only to a one-shot session.
 */
export function baselineSourceTag(backend: { readonly baselineDaemon?: boolean }): string {
  return backend.baselineDaemon === true ? " baseline-daemon" : "";
}

/**
 * R586: `<--version line> <binary sha256>` of an al-runner-v3 backend (structural, like
 * `observedBcBuild`), `undefined` on every other backend. A v3 backend that cannot say refuses the
 * session: its run row would lend under no build.
 */
async function runnerBuildOf(
  backend: ExecutionBackend,
  kind: BackendCapabilities["kind"],
): Promise<{ readonly version: string; readonly binarySha256: string } | undefined> {
  if (kind !== "al-runner-v3") return undefined;
  const b = backend as {
    runnerBuild?: () => Promise<{ readonly version: string; readonly binarySha256: string }>;
  };
  if (typeof b.runnerBuild !== "function") {
    throw new Error(
      "runSession: this al-runner-v3 backend cannot name its build (runnerBuild); refusing (R586)",
    );
  }
  const { version, binarySha256 } = await b.runnerBuild();
  if (version === "" || !/^[0-9a-f]{64}$/.test(binarySha256)) {
    throw new Error(
      `runSession: al-runner-v3 named no usable build ("${version}", "${binarySha256}"); refusing (R586)`,
    );
  }
  return { version, binarySha256 };
}

async function pathExists(p: string): Promise<boolean> {
  try {
    await access(p);
    return true;
  } catch {
    return false;
  }
}

/** A snapshot entry, or a loud bug: a snapshot always holds every file it is asked for. */
function snapshotBytes(source: ReadonlyMap<string, Buffer>, rel: string): Buffer {
  const bytes = source.get(rel);
  if (bytes === undefined) throw new Error(`${rel} is not in the source snapshot`);
  return bytes;
}

/**
 * Reads and parses the target project's `app.json`. Throws (aborting the
 * whole session, uncaught by the per-batch deploy try/catch) if it is
 * missing or malformed — there's no sane per-batch fallback for a
 * structurally uncompilable target.
 */
async function readProjectManifest(
  projectDir: string,
  batchIdx: number,
  source?: ReadonlyMap<string, Buffer>,
): Promise<Record<string, unknown>> {
  const appJsonPath = join(projectDir, "app.json");
  let raw: string;
  try {
    raw =
      source !== undefined
        ? snapshotBytes(source, "app.json").toString("utf8")
        : await readFile(appJsonPath, "utf8");
  } catch (err) {
    throw new Error(
      `cannot deploy batch ${batchIdx}: target project has no app.json at ${appJsonPath} ` +
        `(required for alc to compile the instrumented app) — ${messageOf(err)}`,
    );
  }
  try {
    return JSON.parse(raw) as Record<string, unknown>;
  } catch (err) {
    throw new Error(
      `cannot deploy batch ${batchIdx}: ${appJsonPath} is not valid JSON — ${messageOf(err)}`,
    );
  }
}

/**
 * Stamps the batch dir's `app.json` as the target manifest with `version` replaced. Shared by
 * `prepareBatchProject` (initial stamp with the reserved version) and the version-conflict
 * retry in `runSession` (re-stamp above the installed version BC named) so the two writes
 * can never drift in shape.
 */
async function writeStampedAppJson(
  batchDir: string,
  projectManifest: Readonly<Record<string, unknown>>,
  version: string,
  /** R-913: the project directory app.json's names are resolved against, for letter case. */
  projectDir: string,
): Promise<readonly AppJsonPathChange[]> {
  const { manifest: normalised, changes } = normaliseAppJsonPaths(
    projectManifest,
    diskCaseResolver(projectDir),
  );
  const manifest = { ...normalised, version };
  await writeFile(join(batchDir, "app.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return changes;
}

/** R-422: the once-per-session warning text for the changes `normaliseAppJsonPaths` made. */
export function appJsonPathWarning(changes: readonly AppJsonPathChange[]): string {
  const slashes = changes.filter((c) => c.kind === "backslash");
  const parts = slashes.map((c) => `${c.field} "${c.from}" -> "${c.to}"`).join("; ");
  const backslash =
    slashes.length === 0
      ? ""
      : [
          `app.json names a path with "\\": ${parts}. LethAL wrote "/" in the app.json it compiles `,
          'for each batch, because the Linux alc reads "\\" as part of the name and fails with ',
          'AL1001 or AL0863. Your project\'s own app.json was not changed; write "/" there to remove ',
          "this warning.",
        ].join("");
  // R-913: the letter-case rewrite shares the code and the once-per-session warning.
  return [backslash, caseChangeText(changes)].filter((s) => s !== "").join(" ");
}

/**
 * True for a NON-AL path under a tooling directory rather than app content — any SEGMENT starting
 * with `.`, so a nested one is caught too. In practice that is `.alpackages`, `.netpackages`,
 * `.vscode`, `.snapshots` and `.git`. Excluding `.alpackages` is not merely tidiness: it is
 * hundreds of megabytes of symbol packages that would otherwise be duplicated into every batch
 * dir.
 *
 * Applied ONLY to the resource copy, never to `.al`. A dot-directory can hold real source: the
 * Continia Document Output app keeps 137 genuine `.al` files under `.dependencies`, and `alc`
 * compiles them, so filtering them out would silently shrink the app. The `.al` sweep therefore
 * stays exactly as broad as it has always been.
 */
function isToolResourcePath(rel: string, resourceFolders: readonly string[] = []): boolean {
  const norm = rel.replaceAll("\\", "/");
  // A folder app.json's `resourceFolders` names is app content even when it is dot-named
  // (`.resources`): only the segments BELOW it can still mark a tool directory.
  const lower = norm.toLowerCase();
  const named = resourceFolders.find((f) => f !== "" && lower.startsWith(`${f}/`));
  const below = named === undefined ? norm : norm.slice(named.length + 1);
  return below.split("/").some((segment) => segment.startsWith("."));
}

/**
 * app.json's `resourceFolders` as project-relative, lowercase, "/"-separated folder names with no
 * leading `./` and no trailing "/". The project root (`.` or `./`) is "". A leading dot that names
 * a dot-folder (`.resources`) is kept.
 */
export function resourceFolderKeys(manifest: Readonly<Record<string, unknown>>): string[] {
  const raw = manifest.resourceFolders;
  return (Array.isArray(raw) ? raw : [])
    .filter((f): f is string => typeof f === "string")
    .map((f) => {
      const key = f
        .replaceAll("\\", "/")
        .replace(/^(\.\/)+/, "")
        .replace(/\/+$/, "")
        .toLowerCase();
      return key === "." ? "" : key;
    });
}

/**
 * A project file the batch copies as a RESOURCE: not `.al`, not an already-built `.app`, not an
 * `app.json`, not under a tool directory (`isToolResourcePath`). The run's own output files are
 * the caller's to exclude, by exact path. R505: the source-drift watch reads the same set, so the
 * guard and the batch agree on which files are build inputs.
 */
export function isProjectResource(rel: string, resourceFolders: readonly string[] = []): boolean {
  const lower = rel.toLowerCase();
  if (lower.endsWith(".al") || lower.endsWith(".app")) return false;
  if (basename(lower) === "app.json") return false;
  if (isLethalConfigName(rel)) return false;
  return !isToolResourcePath(rel, resourceFolders);
}

/**
 * R668: LethAL's own config (`lethal.config.json`, `lethal.config.<name>.json`, any case, any
 * depth). It holds the server login and its default place is the target folder, so it is never a
 * batch resource. A `--config` of any other name is caught by identity (`sameFileAs`).
 */
function isLethalConfigName(rel: string): boolean {
  return /^lethal\.config(\.[^/\\]+)?\.json$/i.test(basename(rel.replaceAll("\\", "/")));
}

/**
 * R668: a test for "is this the run's `--config` file", by device and inode, so another name, a
 * letter case, a symlinked parent directory or a hard link all match. The config is stat-ed once,
 * here; without a config (or with none on disk) nothing matches.
 */
export async function sameFileAs(
  configPath: string | undefined,
  statOf: StatOf = (p) => stat(p, { bigint: true }),
): Promise<(p: string) => Promise<boolean>> {
  const id = configPath === undefined ? undefined : await fileIdentity(configPath, statOf);
  if (configPath === undefined || id === undefined) return async () => false;
  // Some SMB and FAT mounts report ino 0 for every file, so identity says nothing: exact path only.
  if (id.ino === 0n) {
    const key = outputPathKey(configPath);
    return async (p) => outputPathKey(p) === key;
  }
  return async (p) => {
    const other = await fileIdentity(p, statOf);
    return other !== undefined && other.dev === id.dev && other.ino === id.ino;
  };
}

/** A seam for the ino-0 test; the default is `stat` with bigint fields. */
type StatOf = (p: string) => Promise<{ readonly dev: bigint; readonly ino: bigint }>;

async function fileIdentity(
  p: string,
  statOf: StatOf,
): Promise<{ readonly dev: bigint; readonly ino: bigint } | undefined> {
  try {
    const s = await statOf(p);
    return { dev: s.dev, ino: s.ino };
  } catch (err) {
    if ((err as { code?: unknown }).code === "ENOENT") return undefined;
    throw err;
  }
}

/**
 * R668: the project files LethAL leaves out as its config (by name or as the `--config` file) that
 * app.json's `resourceFolders` covers. The user's own build packs them into the .app; a batch does
 * not, so a test reading one fails at the baseline. Project-relative, sorted.
 */
export async function configFilesInResourceFolders(
  projectDir: string,
  projectManifest: Readonly<Record<string, unknown>>,
  configPath: string | undefined,
): Promise<readonly string[]> {
  const folders = resourceFolderKeys(projectManifest);
  if (folders.length === 0) return [];
  const isConfig = await sameFileAs(configPath);
  const out: string[] = [];
  for (const rel of (await walkFiles(projectDir, { links: "refuse" })).files) {
    const key = rel.replaceAll("\\", "/").toLowerCase();
    if (!folders.some((f) => f === "" || key.startsWith(`${f}/`))) continue;
    if (isLethalConfigName(rel) || (await isConfig(join(projectDir, rel)))) out.push(rel);
  }
  return out;
}

function configResourceWarning(rel: string): string {
  return `${rel}: LethAL left this config file out of the app it builds for each batch (R668). app.json's resourceFolders covers it, so a test that reads it as a resource fails at the baseline. Your own build still ships it inside the .app, with any login it holds: take it out of resourceFolders.`;
}

/**
 * R219: THE flat-name map of a batch, over the project's `.al` files as the batch copies them.
 * Every writer of one batch takes this one instance: `writeInstrumentedProject`'s `flatNames` and
 * `prepareBatchProject`'s last argument. Two maps over different file lists would name a duplicate
 * two ways, and alc would see one file twice (sol run 001, `compile-only.ts`).
 */
export async function batchFlatNames(
  projectDir: string,
  source?: ReadonlyMap<string, Buffer>,
): Promise<FlatNames> {
  return flatNamesFor(await batchAlFiles(projectDir, source));
}

/** The target's `.al` files a batch directory holds: the generation snapshot's when given (C02-06),
 *  else `targetAlFiles`. R219: also the list every flat name is decided over. */
async function batchAlFiles(
  projectDir: string,
  source: ReadonlyMap<string, Buffer> | undefined,
): Promise<readonly string[]> {
  return source !== undefined
    ? [...source.keys()].filter((rel) => rel.toLowerCase().endsWith(".al"))
    : await targetAlFiles(projectDir);
}

/**
 * Spec §5: the instrumented app must keep the target app's id, carry the
 * per-artifact version reserved via `reserveAppVersion` (app-version.ts —
 * clock-derived, monotonic across runs with no stored counter; the old
 * `1.0.<runId>.<batchIdx>` scheme died with its dependence on a persistent
 * results DB), and must contain every project source file so `alc` can
 * actually compile it — not just the files `writeInstrumentedProject` wrote
 * for this batch's mutants.
 *
 * "Every project source file" means resources too (R39). `app.json` names a `logo`, and a real
 * project also carries translations (`.xlf`), report layouts, control add-in bundles and
 * permission XML. Copying only `*.al` left `alc` to stop at
 * `app.json(13,3): error AL1001: Source file 'Images\Logo.png' could not be found` — BEFORE
 * compiling a line, so the failure was not even attributable to instrumentation. Every fixture in
 * this repo is resource-free, which is why the real Continia Document Output app was what found
 * it. Resources keep their relative path, since that is what `app.json` and every layout
 * reference names; only `.al` is flattened, because that is the shape
 * `writeInstrumentedProject` writes.
 *
 * Exported for direct testing: the layout it produces is what `alc` compiles, and a defect here
 * surfaces as a compile error attributed to the wrong thing entirely.
 */
export async function prepareBatchProject(
  projectDir: string,
  batchDir: string,
  projectManifest: Readonly<Record<string, unknown>>,
  appVersion: string,
  source?: ReadonlyMap<string, Buffer>,
  excludeOutputs: readonly string[] = [],
  /** R219: the map `writeInstrumentedProject` named its files by; built here when absent. */
  flatNamesIn?: FlatNames,
  /** R668: the run's `--config` file; a project file that is the same file is never copied. */
  configPath?: string,
  /** R739: where the rebase-collision warning goes as an event; absent, it prints to the console. */
  emit?: RunEmitter,
): Promise<readonly AppJsonPathChange[]> {
  const pathChanges = await writeStampedAppJson(batchDir, projectManifest, appVersion, projectDir);
  // R363: the run's own output files (the results database and its sidecars, `--out`,
  // `--progress-out`), named by the caller. Exact paths only: an old report this run did not name
  // is copied like any resource, and nothing is guessed from an extension.
  const excluded = new Set(excludeOutputs.map(outputPathKey));
  const isConfig = await sameFileAs(configPath);

  // R631: a link refuses here too, so a batch never copies a tree alc would compile differently.
  const entries = (await walkFiles(projectDir, { links: "refuse" })).files;

  // writeInstrumentedProject only wrote files with >=1 mutant spec in this
  // batch; copy every other project source file verbatim (files whose sites
  // landed in a different batch, or that have no mutable sites at all) so
  // the batch dir holds the FULL project alc needs to compile.
  //
  // The flattening is dictated by `writeInstrumentedProject`, which writes its emissions that way,
  // and the `pathExists` skip below is there to leave such an emission alone. R219: two same-named
  // files in different folders get distinct flat names (`flatNamesFor`, the one map both writers
  // use), so neither replaces the other; before, this refused the project (Continia Document
  // Capture: two `ScannerUI.al`). The map still refuses a name it cannot make unique.
  // C02-06: the `.al` set and bytes come from `source`, the snapshot generation hashed and parsed,
  // so every batch compiles exactly the recorded bytes whatever happens on disk meanwhile. Without
  // one, `targetAlFiles`, which `hashTargetSource` enumerates too.
  const alFiles = await batchAlFiles(projectDir, source);
  const flatNames = flatNamesIn ?? flatNamesFor(alFiles);
  for (const rel of alFiles) {
    const dest = join(batchDir, flatNames.flatOf(rel));
    if (await pathExists(dest)) continue;
    // R901: a controladdin's backslash resource names, rewritten in the batch copy only.
    const bytes =
      source !== undefined ? snapshotBytes(source, rel) : await readFile(join(projectDir, rel));
    const text = bytes.toString("utf8");
    const fixed = rewriteControlAddInPaths(text);
    await writeFile(dest, fixed === text ? bytes : fixed);
  }
  // R219 (sol run 001): `FLAT_NAMES_FILENAME` at the batch root is LethAL's, so a project resource
  // that would land there, copied as it is or rebased, is refused rather than overwriting it or
  // being overwritten. The record itself is written last, below.
  const reserved = FLAT_NAMES_FILENAME.toLowerCase();
  const refuseReserved = (rel: string): never => {
    throw new Error(
      `cannot build the batch project: the project resource "${rel}" would be written to the batch directory as "${FLAT_NAMES_FILENAME}", a name LethAL reserves for its record of renamed .al files (R219). Rename the resource.`,
    );
  };

  // Every directory that holds at least one `.al` file. A resource named relative to an AL file is
  // named relative to ITS directory, and the `.al` files above were just flattened onto the batch
  // root, so the resource has to appear at the batch root under the same relative tail. See the
  // second copy below.
  const alDirs = new Set(alFiles.map((rel) => dirname(rel)));

  // Resources: same set minus the `.al` files above, minus the stamped `app.json` and any
  // already-built `.app` package, copied with their directory structure intact.
  //
  // Then copied a SECOND time, rebased onto the batch root, when they sit below a directory that
  // holds AL files. Issue #8: a `controladdin` names its scripts and stylesheets relative to the
  // file that declares them and `alc` resolves those at compile time, so
  // `src/Studio/X.ControlAddIn.al` asking for `./EditorAddin/x.js` looks for
  // `<batch>/EditorAddin/x.js` once the declaration has been flattened to the root, while the
  // structure-preserving copy put it at `<batch>/src/Studio/EditorAddin/x.js`. Both copies are
  // needed and neither is redundant: the first serves an `app.json` `resourceFolders` entry, which
  // is named relative to the PROJECT root, and the second serves a path named relative to an AL
  // file.
  //
  // This is a workaround for a workaround, and the honest description is in
  // `docs/measurements/README.md` under "al-runner v2": the flattening itself only exists because
  // al-runner v2.11.0 will not compile a root-level `.al` together with one in a subdirectory of
  // the same bundle, measured with a three-file probe. `alc` compiles that tree fine. When the
  // upstream limitation goes, the flattening and this second copy go with it.
  const rebased = new Map<string, { readonly tail: string; readonly owners: string[] }>();
  const resourceFolders = resourceFolderKeys(projectManifest);
  for (const rel of entries) {
    const lower = rel.toLowerCase();
    if (!isProjectResource(rel, resourceFolders)) continue;
    if (excluded.has(outputPathKey(join(projectDir, rel)))) continue;
    if (await isConfig(join(projectDir, rel))) continue;
    if (lower.replaceAll("\\", "/") === reserved) refuseReserved(rel);
    const dest = join(batchDir, rel);
    await mkdir(dirname(dest), { recursive: true });
    await copyFile(join(projectDir, rel), dest);

    // The NEAREST enclosing AL directory, so one resource is rebased once rather than once per
    // ancestor. A resource already at the project root rebases onto itself and is skipped.
    const owner = nearestAlDir(alDirs, rel);
    if (owner === undefined || owner === ".") continue;
    const tail = relative(owner, rel);
    if (join(batchDir, tail) === dest) continue;
    const key = tail.toLowerCase();
    if (key.replaceAll("\\", "/") === reserved) refuseReserved(rel);
    const group = rebased.get(key) ?? { tail, owners: [] };
    group.owners.push(rel);
    rebased.set(key, group);
  }

  // Issue #20: two AL directories can own same-named resource trees, and flattening makes their
  // rebased copies collide. Such a tail gets NO rebased copy, for every owner, rather than letting
  // one silently win. That is not a refusal because a real project (Continia Document Output)
  // names these assets relative to the PROJECT root, which the structure-preserving copy above
  // already serves. If one really is named relative to its AL file, `alc` reports AL0327 naming
  // the file, which is still loud.
  for (const { tail, owners } of rebased.values()) {
    if (owners.length > 1) {
      const message = `batch project: ${owners.map((o) => `"${o}"`).join(", ")} all rebase onto "${tail}", so none is copied there. A controladdin naming "${tail}" relative to its own .al file will fail to compile (AL0327); name it relative to the project root instead.`;
      if (emit !== undefined) emit({ type: "warning", code: "resource-rebase-collision", message });
      else console.warn(message);
      continue;
    }
    const [only] = owners;
    if (only === undefined) continue;
    const rebasedDest = join(batchDir, tail);
    await mkdir(dirname(rebasedDest), { recursive: true });
    await copyFile(join(projectDir, only), rebasedDest);
  }
  const sidecar = flatNamesSidecar(flatNames.renamed);
  if (sidecar !== undefined) await writeFile(join(batchDir, FLAT_NAMES_FILENAME), sidecar);
  return pathChanges;
}

/** R363: one comparable form of a path. Windows paths compare case-insensitively. */
export function outputPathKey(p: string): string {
  const r = resolve(p);
  return process.platform === "win32" ? r.toLowerCase() : r;
}

/**
 * The deepest directory in `alDirs` that contains `rel`, or `undefined` when none does.
 *
 * Deepest rather than any, so a resource under `src/Studio/EditorAddin` owned by `src/Studio` is
 * rebased to `EditorAddin/...` and not also to `Studio/EditorAddin/...` by a shallower ancestor
 * that happens to hold AL files too.
 */
function nearestAlDir(alDirs: ReadonlySet<string>, rel: string): string | undefined {
  let best: string | undefined;
  for (const dir of alDirs) {
    const withSep = dir === "." ? "" : `${dir}${sep}`;
    if (withSep !== "" && !rel.startsWith(withSep)) continue;
    if (best === undefined || dir.length > best.length) best = dir;
  }
  return best;
}

/**
 * PR-81 (R1066): the closed whitelist N of error causes the covering walk HOLDS (goes on past)
 * instead of ending the mutant. Each is an error whose code's own notes say the server is clean
 * and the answer is not about the mutant. A cause not listed here is terminal. NOT
 * `runner-test-error` (it covers contract violations, a missing row, an echo mismatch and
 * R-435's untrusted timeout, which must never let the walk go on). `op-stopped`,
 * `stopped-after-completion` and `confirm-stopped` are terminal conservatively.
 */
const HELD_ERROR_CAUSES: ReadonlySet<MutantErrorCause> = new Set<MutantErrorCause>([
  "session-reused",
  "unstable",
  "warm-prefix-unstable",
  "warm-timeout-unconfirmed",
  "warm-confirmation-incomplete",
  "runner-refused",
]);

/**
 * One activation attempt. Retries ONLY a `pre-dispatch-rejected` failure (provably never reached
 * the server). An `in-flight-unknown` failure latches the session unsafe and rethrows — retrying
 * an activation that may still be executing is the death-spiral trigger (spec §12). A
 * `completed-effect-unknown` failure is NOT retried either — it is rethrown for the mutant loop to
 * record the affected mutant as an untrustworthy `error` (reconciliation-by-read is deferred to 5C).
 */
export async function activateOnce(
  backend: ExecutionBackend,
  safety: SessionSafety,
  mutantId: string | null,
): Promise<void> {
  safety.assertSafe(`activate(${mutantId ?? "null"})`);
  try {
    await backend.activate(mutantId);
  } catch (err) {
    if (err instanceof ActivationFailure) {
      if (isRetrySafe(err.outcome)) {
        // Layer 5C-B1 (design §6): the retry is a SECOND work-plane dispatch, and the latch can be
        // set ASYNCHRONOUSLY while the first attempt is in flight (the renew heartbeat fires on a
        // timer). The entry guard above cannot speak for it — re-check, exactly as `runOnce` does
        // at its own retry site.
        safety.assertSafe(`activate(${mutantId ?? "null"}) retry`);
        try {
          await backend.activate(mutantId); // one retry: nothing was dispatched the first time
          return;
        } catch (retryErr) {
          // The retry itself is a fresh dispatch — if IT resolves in-flight-unknown, the latch
          // invariant must still trip here, not just on the first attempt's outcome. Without
          // this, a retry-safe-then-ambiguous sequence would rethrow without ever latching
          // `safety`, leaving later work-plane calls (finally's ClearActive included) unguarded.
          if (retryErr instanceof ActivationFailure && requiresUnsafeLatch(retryErr.outcome)) {
            safety.latchUnsafe(`activation retry in-flight-unknown: ${retryErr.message}`);
          }
          throw retryErr;
        }
      }
      if (requiresUnsafeLatch(err.outcome)) {
        safety.latchUnsafe(`activation in-flight-unknown: ${err.message}`);
      }
    }
    throw err;
  }
}

/** R236b: a verdict read back after a lost reply is a real incident even though it scores. */
export function announceRecovered(v: TestVerdict, emit: RunEmitter | undefined): void {
  if (v.replyRecovered === undefined) return;
  emit?.({
    type: "warning",
    code: "lost-reply-recovered",
    message: `[lethal] ${v.ref.codeunitName}.${v.ref.method}: the HTTP reply was lost (${v.replyRecovered}); the verdict was read back from the answer the server committed as the action's last step, and the test was not dispatched again (R236b)`,
  });
}

/**
 * One test run. Retries ONLY a `pre-dispatch-rejected` run (the connect never dispatched a test).
 * An `in-flight-unknown` run is never retried — the first run may still be executing server-side.
 *
 * Latch-guarded since Layer 5C-B1 (design §6: "Guard every work-plane dispatch — `deploy`,
 * `activate`, AND `run` — with the latch (today `runOnce` doesn't check it)"). This is not
 * belt-and-braces: the renew heartbeat can latch the session between two dispatches inside a
 * single mutant (covering run → kill-confirmation rerun), where no loop-level `isUnsafe` check
 * stands between them.
 *
 * `resyncOpSeq` runs before the ONE retry a pre-dispatch-rejected run earns: that first attempt
 * consumed a client-side op-seq the server never saw, so without reconciliation the retry would
 * send a too-high `opSeq` and be refused as `lease-invalid` — a FALSE lease loss (see
 * `LeaseSession.resyncOpSeq`).
 */
export async function runOnce(
  backend: ExecutionBackend,
  safety: SessionSafety,
  ref: TestMethodRef,
  opts: { coverage: CoverageMode; timeoutMs: number; alone?: true },
  resyncOpSeq?: () => Promise<void>,
  emit?: RunEmitter,
): Promise<TestVerdict> {
  safety.assertSafe(`run(${ref.codeunitName}.${ref.method})`);
  let v = await backend.run(ref, opts);
  if (v.outcome === "error" && v.operation !== undefined && isRetrySafe(v.operation)) {
    safety.assertSafe(`run(${ref.codeunitName}.${ref.method}) retry`);
    if (resyncOpSeq !== undefined) await resyncOpSeq();
    v = await backend.run(ref, opts);
  }
  announceRecovered(v, emit);
  return v;
}

/**
 * Layer 5C-B1 (design §5/§6): a lease answer on a BASELINE run, which has no per-mutant verdict
 * to carry the diagnosis. Either way the session stops — a baseline that cannot produce a result
 * leaves nothing safe to schedule — but the two kinds stop for different reasons and must not be
 * conflated:
 *   - `lost`: latch `lease-lost` and scope this batch for invalidation. NO durable tier
 *     quarantine — a clean lease loss (epoch mismatch, no stranded op) leaves the container
 *     perfectly healthy (design §6's quarantine taxonomy).
 *   - `op-in-flight`: our OWN attempt is still executing. Poll it out (never re-dispatch, never
 *     `RecoverOp`), and only if it never clears is the tier durably quarantined.
 *
 * `op-in-flight` always latches unsafe below, even when `pollUntilOpClears()` reports the marker
 * cleared (t6, 5C-B2 review — checked whether `LeaseSession.reconcileLostAck`'s later
 * reconciliation, added for the fenced RunMutant lost-ack path, makes this unconditional latch
 * unnecessary here too). It does not: `reconcileLostAck` resolves `in-flight-unknown` — an
 * UNREADABLE answer, where the caller must first establish whose op the marker names and whether
 * it completed. This branch is reached from `classifyLeaseVerdict`'s `lease-lost` case instead — a
 * confirmed, LEGIBLE server refusal (`operation-outcome.ts`'s doc comment) that has already told
 * us the marker is our own and still active; there is nothing left to reconcile. And even a
 * cleared marker doesn't change the actual problem: the baseline RunMutant call for `ref` was
 * REFUSED, not executed, so this session has no pass/fail verdict for it — greenTests can never be
 * complete, and scheduling any mutant against an incomplete baseline is exactly the false-verdict
 * risk this layer exists to close. Recovering would require re-dispatching the baseline test as a
 * fresh attempt post-clear, which `runOnce`'s single `pre-dispatch-rejected` retry does not cover
 * and which is out of scope for this fix (see carried-minors.md t6).
 */
async function handleBaselineLeaseOutcome(args: {
  readonly kind: LeaseVerdictKind;
  readonly safety: SessionSafety;
  readonly leaseSession: LeaseSession | undefined;
  readonly ref: TestMethodRef;
  readonly verdict: TestVerdict;
}): Promise<void> {
  const detail = `baseline test ${args.ref.method}: ${args.verdict.failureMessage ?? "RunMutant lease-invalid"}`;
  if (args.kind === "lost" || args.kind === "op-stopped") {
    noteLeaseLostOrThrow(args.leaseSession, detail);
    return;
  }
  const cleared = (await args.leaseSession?.pollUntilOpClears()) ?? false;
  if (!cleared) {
    await args.leaseSession?.recordRecycle(
      `op-in-flight never cleared after ${detail} — the server-side operation may still be executing`,
    );
  }
  args.safety.latchUnsafe(
    `lease op-in-flight at baseline (${detail}) — polled instead of re-dispatched (design §5); the operation ${cleared ? "cleared, but its result was never returned" : "never cleared"}, so no baseline result exists`,
  );
}

// Layer 5C-A Task 8, Task 10 (design §G) / event-stream refactor (spec 2026-08-05 §A):
// `invalidateBatchVerdicts` — which used to rewrite every unprotected `SessionOutcome` for a given
// `batchIndex` to verdict `"error"` in the in-memory `outcomes[]` array `buildReport` read — is
// DELETED. `buildReport` no longer reads `outcomes[]` at all (it folds from `collectedEvents`), so
// that correction had become a second, unread implementation of the SAME rule `foldEvents`
// (report-fold.ts) already applies from the `batch-invalidated` event both call sites below still
// emit — a coordinator review (Fix round 1, Important 5) flagged the duplication as the one place a
// fix to the rule could land in the tested-looking copy and never reach the report. The two
// preserved-untouched cases (`cause !== undefined`; `verdict === "known-survivor"`) and the
// EARLIER-batches-stand behaviour are pinned by `report-fold.test.ts` now, the only implementation
// left. Both call sites below still write the store correction (`store.invalidateBatch`) and latch
// `safety` unsafe exactly as before — only the in-memory `outcomes[]` rewrite is gone, and it was
// already provably unread.

/**
 * Records a mutant's verdict and returns the `mutants.id` row id SQLite
 * assigned it. `mutant_code` (e.g. "M0007") is only unique WITHIN a batch —
 * `assignMutantIds` restarts numbering per batch — so `mutant_row_id` is the
 * only unambiguous way to tie a `test_results` row back to a specific mutant
 * across a whole run (see I5).
 *
 * `emit` is REQUIRED — placed right after the other required parameters, not literally last,
 * because TypeScript rejects a required parameter following an optional one (TS1016) and every
 * parameter from `killingTest` onward is optional/defaulted. Required-and-early achieves the same
 * invariant the design calls for ("no call site can write a store row without emitting") as
 * required-and-last would: every one of the ten call sites in this file must pass it, or the
 * build fails. `record` is the single choke point that writes both the store row and the
 * `outcomes[]` entry — store-durability/Task-3-contract bookkeeping only now; `buildReport` reads
 * `collectedEvents` instead, never `outcomes[]` (event-stream refactor, spec 2026-08-05 §A). This
 * still emits the SAME facts `outcomes[]` records, a second way, immediately after
 * `store.recordMutant` returns, so the two can never drift apart from a missed call site.
 *
 * Exported ONLY for `tests/events-orchestrator.test.ts`, which drives this choke point directly
 * (against a real in-memory `ResultsStore` — the same "construct `new ResultsStore(":memory:")`
 * and call its methods directly" pattern `resume.test.ts`/`runner-provenance.test.ts` already use)
 * to prove events agree with recorded outcomes without needing a full `runSession`. No other
 * caller outside this file may use it — `runSession` and `runMutantsOnBackend` are the only real
 * callers, and both live here.
 */
/**
 * The stem of the note every mutant gets when NOT ONE baseline test passed. Exported so a test can
 * pin the behaviour by name rather than by quoting a sentence that is allowed to improve.
 */
export const NO_GREEN_BASELINE = "no green baseline tests";

/**
 * How long a baseline failure message may be before the note truncates it.
 *
 * MEASURED, and the number is set from the measurement rather than chosen for tidiness:
 * al-runner's provisioning-gap message is 1370 bytes, and the part that tells the operator what to
 * DO — `al-runner provision` — is in its last quarter. A 1200-byte cap truncated it to `al-runn…`,
 * losing the one line the whole message exists to deliver. Any limit here must clear that message
 * with room to spare, because a truncation that keeps the diagnosis and drops the fix recreates
 * exactly the problem `noGreenBaselineNote` was written to solve.
 *
 * The cost is bounded and worth it: this note is written once per mutant, so a 16-mutant batch
 * carries ~16 copies. That is smaller than the per-mutant source text a report already holds.
 */
const BASELINE_NOTE_MESSAGE_LIMIT = 4000;

/**
 * R100. What every mutant's `failureNote` says when the whole baseline failed.
 *
 * It used to be the bare literal `"no green baseline tests"`, and the baseline verdicts' own
 * messages were dropped on the floor at that point. MEASURED 2026-08-07 against a real
 * symbols-only `.alpackages`, which is what every real AL project has: al-runner refuses with an
 * excellent message — it lists each missing Microsoft platform app by name and version and gives
 * `al-runner provision` as the one command that fixes it — and the operator saw NONE of it. All 16
 * mutants came back `error note=no green baseline tests`, which reads as "your test suite is
 * broken" when the truth is "run one command". The direction of that error is the bad one: it
 * blames the target's tests for a prerequisite of ours.
 *
 * Deliberately NOT a detector. There is no pattern-match on al-runner's prose here, because a
 * message-shape rule is an English-only rule that upstream can reword at any time (R66 measured
 * that class; R123 exists because al-runner rewords things within a single day). The rule is
 * structural instead — "every baseline test failed, and here is what they said" — so it works for
 * any backend and any cause, including ones nobody has met yet.
 */
export function noGreenBaselineNote(
  baseline: readonly { readonly verdict: { readonly failureMessage?: string } }[],
  /** R885: one line from the backend that says why (v3: demo data off); appended when given. */
  backendLine?: string,
): string {
  const base = noGreenBaselineNoteBase(baseline);
  return backendLine === undefined ? base : `${base} | ${backendLine}`;
}

function noGreenBaselineNoteBase(
  baseline: readonly { readonly verdict: { readonly failureMessage?: string } }[],
): string {
  const messages = baseline
    .map((b) => b.verdict.failureMessage)
    .filter((m): m is string => m !== undefined && m.trim() !== "");
  if (messages.length === 0) {
    return `${NO_GREEN_BASELINE} — and none of the ${baseline.length} baseline test(s) reported why`;
  }
  const distinct = [...new Set(messages)];
  const [first] = distinct;
  if (first === undefined) return NO_GREEN_BASELINE; // unreachable: distinct is non-empty here
  const shown =
    first.length > BASELINE_NOTE_MESSAGE_LIMIT
      ? `${first.slice(0, BASELINE_NOTE_MESSAGE_LIMIT)}…`
      : first;
  // One shared message is the common case AND the informative one — it means a single cause took
  // the whole suite down, which is what a missing prerequisite looks like. Several distinct ones
  // means something more diffuse, so say how many rather than implying the first explains the rest.
  return distinct.length === 1
    ? `${NO_GREEN_BASELINE} — all ${baseline.length} failed with the same message: ${shown}`
    : `${NO_GREEN_BASELINE} — ${baseline.length} failed with ${distinct.length} distinct messages; the first was: ${shown}`;
}

/** R577: `record()`'s `reproduction` argument for a carried verdict: its prior row's, unchanged. */
function carriedReproduction(
  c: CarriedVerdict,
): { readonly reproducedFailure?: string } | undefined {
  if (c.killReproduced !== true) return undefined;
  return c.reproducedFailure !== undefined ? { reproducedFailure: c.reproducedFailure } : {};
}

// PR-212: per store, the normalised object names a session's left-out company-writing tests name (§2c).
// `alsoSurvived`: coverage "none" runs every test against every mutant and records no `no-coverage`, so a
// `survived` mutant there is the same unmeasured case (a left-out test might have killed it).
const leftOutReach = new WeakMap<
  ResultsStore,
  { readonly names: ReadonlySet<string>; readonly alsoSurvived: boolean }
>();
// Exported ONLY for tests/pr212-company-writes.test.ts, which drives `record()` directly.
export function setLeftOutReach(
  store: ResultsStore,
  names: ReadonlySet<string>,
  alsoSurvived: boolean,
): void {
  if (names.size === 0) leftOutReach.delete(store);
  else leftOutReach.set(store, { names, alsoSurvived });
}

export function record(
  store: ResultsStore,
  runId: number,
  m: MutantManifestEntry,
  verdict: MutantVerdict,
  outcomes: SessionOutcome[],
  batchIndex: number,
  emit: RunEmitter,
  killingTest?: string,
  failureNote?: string,
  cause?: MutantErrorCause,
  durationMs = 0,
  // The tests this mutant was actually run against — see `SessionOutcome.coveringTests`. Defaults
  // to empty for the call sites that record without executing anything (`no-coverage`, known
  // survivors, batch-wide failures), where empty is the honest answer rather than a placeholder.
  coveringTests: readonly string[] = [],
  coverageAttribution?: CoverageAttribution,
  guardObserved?: boolean,
  // R54: this verdict was carried from a prior run by `--resume`, so its duration belongs to that
  // run's cost, not this one's. See `MutantOutcome.carried`.
  carried?: boolean,
  // R53: this "error" recording is a mutant a PRIOR run stranded the tier on, skipped rather than
  // re-executed — the one call site (`runSession` step 5b) that always passes `verdict: "error"`
  // alongside this flag. Emits `mutant-skipped-stranded` instead of `mutant-scored`: that event's
  // own type already implies "error" (see events.ts's doc comment), so `verdict` is not repeated
  // on it, only `mutant`/`batchIndex`/`note`.
  strandedSkip?: boolean,
  // R69 Phase 2 Task 5: which execution path produced this verdict — see `RunnerKind` (store.ts).
  // Every call site in THIS file predates client-services routing (Task 6 wires that) except the
  // `--resume` replay path, which passes `carried.runner` through unchanged so a verdict carried
  // from an interactive run keeps its tag instead of silently reading as fenced — the resume hole
  // this task closes. Absent elsewhere, which `buildReport` reads as `"fenced"`.
  runner?: RunnerKind,
  // The two fields below ride ONLY on `mutant-scored` (never on `mutant-carried`) — see
  // events.ts's doc comment on `mutant-scored.runnerDisagreement`/`runnerDisagreementTest`. Set
  // only by the kill-confirmation call site (runMutantsOnBackend), which observes them at the
  // exact instant it also decides `cause: "unstable"`.
  runnerDisagreement?: string,
  runnerDisagreementTest?: string,
  // The prior run a carried verdict came FROM — required when `carried === true` (see the throw
  // below), never used otherwise. This is NOT `runId` (the CURRENT run being recorded into): the
  // brief's own sketch used `runId` here, but that would report a carried verdict as carried from
  // itself. The correct value is the resume's resolved prior run id, known to the ONE call site
  // that ever passes `carried: true` (`runSession`'s step 5b, which has `resumeState.runId` in
  // scope) — flagged here for the task report since it corrects rather than follows the brief.
  fromRunId?: number,
  // R35, event-stream refactor: rides ONLY on `mutant-scored`, same rule as
  // `runnerDisagreementTest` above — the qualified name of the test the kill-confirmation call site
  // (runMutantsOnBackend) found refused on permissions, captured at the exact instant it also
  // decides `cause: "unstable"`. NOT in events.ts's original amended union — added because without
  // it `SessionReport.permissionsRefused` had no source at all for a refusal found at
  // kill-confirmation time (only a baseline-time refusal reached `baseline-batch-finished`'s
  // classification). Flagged in the task report for confirmation.
  permissionRefusedTest?: string,
  // R86: the failure text of the run that killed this mutant — see `MutantOutcome.killingTestFailure`
  // (report.ts). Passed by the two call sites that decide a kill (`runMutantsOnBackend`'s
  // confirmation branch and its timeout branch) and by the `--resume` replay, which carries a prior
  // run's text through unchanged. Every other call site records a verdict that is not a kill and
  // leaves it absent.
  killingTestFailure?: string,
  // R192: R175's flag for a `no-coverage` verdict — coverage saw the object execute a member it
  // could not name. Persisted with the covering tests and attribution so that `--resume` can
  // carry a whole batch without re-baselining it; passed only by the step-5 `no-coverage` site
  // and the resume replay, absent (NULL) everywhere else.
  unplaceable?: boolean,
  // R206 §2.4: the killer's 1-based position within the call that ran it — see
  // `MutantOutcome.killPosition`. Passed by the two call sites that decide a kill and by the two
  // resume replays; absent on every other verdict.
  killPosition?: number,
  // GH-24: a decided reach, `guardReached` with its `reachedBy` (see `MutantOutcome.guardReached`).
  // Passed only by the covering loop, and only for a `"statement"`-grain mutant it measured. The
  // grain itself rides on `m`. Rides on `mutant-scored` only; the store gets none of it.
  reach?: { readonly guardReached: boolean; readonly reachedBy: readonly string[] },
  // C02-06 decision 14: the killer's full ref, beside `killingTest`. Passed only by the covering
  // loop's three kill-deciding branches (confirmation, timeout, warm-confirmation), never by
  // `--resume`'s replays, which carry no ref. `SessionOutcome`-only: NOT written to the store and
  // NOT put on `mutant-scored`/`mutant-carried`, so no event or report field moves.
  killingTestRef?: TestMethodRef,
  // R577: present iff the kill REPRODUCED under the mutant (`MutantOutcome.killReproduced`), with
  // the reproduction's own text when it had one. Passed by the covering loop's kill sites when the
  // backend has the rule on, and by the two resume replays, which carry a prior row's unchanged.
  reproduction?: { readonly reproducedFailure?: string },
  // GitHub #49: a `timeout-killed`'s stop evidence (see `MutantOutcome.stopEvidence`). Passed by the
  // covering loop's timeout kill sites and by the resume replay, which carries a prior row's.
  stopEvidence?: StopEvidence,
  // PR-456: a carried survivor measured on a database the server has since lost (a resume across a
  // restart, or of a run that carried so). Rides ONLY on `mutant-carried`; the fold derives the
  // `resumed-across-restart` caveat from it, never from a warning code.
  acrossRestart?: boolean,
  // PR-599 (R1300): every call this mutant cost, by role (`MutantCostMs`). Passed by the covering loop only.
  costMs?: MutantCostMs,
): number {
  const key = identityKeyOf(m);
  // PR-212 §2c (i): no remaining test covers this mutant, and a left-out company-writing test names its object,
  // so it is not measured: `error` / `left-out-test-reach`, never `no-coverage` and never `survived`. Here, because
  // `no-coverage` is recorded from many places. A carried verdict keeps what its own run recorded.
  const leftOut = leftOutReach.get(store);
  if (
    leftOut !== undefined &&
    (verdict === "no-coverage" || (verdict === "survived" && leftOut.alsoSurvived)) &&
    carried !== true &&
    leftOut.names.has(normalizeAlName(key.codeunitName))
  ) {
    const why = `not measured: ${verdict === "survived" ? "no test that ran killed it" : "no test that ran covers it"}, and ${key.codeunitName} is named by a test method this run left out because it writes the Company table (--keep-company-tests runs them)`;
    // An existing note (R298's refused object, R69's TestPage-only) stays; this one is appended.
    // biome-ignore lint/style/noParameterAssign: one rewrite of three positional arguments; a wrapper would re-spell 28
    failureNote = failureNote === undefined ? why : `${failureNote}; ${why}`;
    // biome-ignore lint/style/noParameterAssign: see above
    verdict = "error";
    // biome-ignore lint/style/noParameterAssign: see above
    cause = "left-out-test-reach";
  }
  const reproduced =
    reproduction !== undefined
      ? {
          killReproduced: true as const,
          ...(reproduction.reproducedFailure !== undefined
            ? { reproducedFailure: reproduction.reproducedFailure }
            : {}),
        }
      : {};
  const mutantRowId = store.recordMutant(runId, {
    mutantCode: m.mutantId,
    astHash: key.astHash,
    codeunitName: key.codeunitName,
    procedureName: key.procedureName,
    operatorName: key.operatorName,
    operatorMajor: key.operatorMajor,
    identityOrdinal: key.ordinal,
    file: m.file,
    line: m.startLine,
    verdict,
    durationMs,
    batchIndex,
    ...(killingTest !== undefined ? { killingTest } : {}),
    ...(failureNote !== undefined ? { failureNote } : {}),
    ...(killingTestFailure !== undefined ? { killingTestFailure } : {}),
    ...(killPosition !== undefined ? { killPosition } : {}),
    ...(stopEvidence !== undefined ? { stopEvidence } : {}),
    ...reproduced,
    ...(runner !== undefined ? { runner } : {}),
    // R192: always written, `[]` included — an explicit empty list is "no test ran this", while
    // NULL (a pre-R192 row) is "unknown", and step 5b re-runs a survivor with either (R646).
    coveringTests,
    ...(coverageAttribution !== undefined ? { coverageAttribution } : {}),
    ...(unplaceable !== undefined ? { unplaceable } : {}),
    // C02-06: always written, so a NULL can only mean a row from before the column existed.
    carried: carried === true,
    // R474: from the manifest entry; an entry without one (before R474) writes NULL, never a guess.
    ...(m.memberHash !== undefined ? { memberHash: m.memberHash } : {}),
  });
  outcomes.push({
    mutant: m,
    verdict,
    batchIndex,
    durationMs,
    coveringTests,
    ...(coverageAttribution !== undefined ? { coverageAttribution } : {}),
    ...(guardObserved !== undefined ? { guardObserved } : {}),
    ...(reach !== undefined
      ? { guardReached: reach.guardReached, reachedBy: reach.reachedBy }
      : {}),
    ...(carried === true ? { carried: true } : {}),
    ...(killingTest !== undefined ? { killingTest } : {}),
    // C02-06 decision 14: `SessionOutcome` only, never store, never an event (see the parameter's
    // own doc comment).
    ...(killingTestRef !== undefined ? { killingTestRef } : {}),
    ...(failureNote !== undefined ? { failureNote } : {}),
    ...(killingTestFailure !== undefined ? { killingTestFailure } : {}),
    ...(killPosition !== undefined ? { killPosition } : {}),
    ...(stopEvidence !== undefined ? { stopEvidence } : {}),
    ...reproduced,
    ...(cause !== undefined ? { cause } : {}),
    ...(runner !== undefined ? { runner } : {}),
  });
  if (carried === true) {
    if (fromRunId === undefined) {
      throw new Error(
        "record(): carried=true requires fromRunId (the prior run this verdict was carried from) — caller-contract violation",
      );
    }
    emit({
      type: "mutant-carried",
      mutant: m,
      verdict,
      fromRunId,
      batchIndex,
      priorDurationMs: durationMs,
      ...(killingTest !== undefined ? { killingTest } : {}),
      ...(failureNote !== undefined ? { failureNote } : {}),
      ...(killingTestFailure !== undefined ? { killingTestFailure } : {}),
      ...(killPosition !== undefined ? { killPosition } : {}),
      ...(stopEvidence !== undefined ? { stopEvidence } : {}),
      ...reproduced,
      coveringTests,
      ...(coverageAttribution !== undefined ? { coverageAttribution } : {}),
      ...(runner !== undefined ? { runner } : {}),
      ...(acrossRestart === true ? { acrossRestart: true as const } : {}),
    });
  } else if (strandedSkip === true) {
    if (failureNote === undefined) {
      throw new Error(
        "record(): strandedSkip=true requires failureNote (used as mutant-skipped-stranded.note) — caller-contract violation",
      );
    }
    emit({ type: "mutant-skipped-stranded", mutant: m, batchIndex, note: failureNote });
  } else {
    emit({
      type: "mutant-scored",
      mutant: m,
      verdict,
      batchIndex,
      durationMs,
      ...(costMs !== undefined ? { costMs } : {}),
      ...(killingTest !== undefined ? { killingTest } : {}),
      ...(failureNote !== undefined ? { failureNote } : {}),
      ...(killingTestFailure !== undefined ? { killingTestFailure } : {}),
      ...(killPosition !== undefined ? { killPosition } : {}),
      ...(stopEvidence !== undefined ? { stopEvidence } : {}),
      ...reproduced,
      ...(cause !== undefined ? { cause } : {}),
      coveringTests,
      ...(coverageAttribution !== undefined ? { coverageAttribution } : {}),
      ...(guardObserved !== undefined ? { guardObserved } : {}),
      ...(reach !== undefined
        ? { guardReached: reach.guardReached, reachedBy: reach.reachedBy }
        : {}),
      ...(runner !== undefined ? { runner } : {}),
      ...(runnerDisagreement !== undefined ? { runnerDisagreement } : {}),
      ...(runnerDisagreementTest !== undefined ? { runnerDisagreementTest } : {}),
      ...(permissionRefusedTest !== undefined ? { permissionRefusedTest } : {}),
    });
  }
  return mutantRowId;
}
